import { describe, expect, it } from "vitest";

import type { RpcBlock, RpcReceipt } from "../../types";
import { fakeClient, makeEnv, NoopLogger, topic, uint } from "../../test/kit";
import type {
  IExplorerRepositories,
  RetentionWriteView,
  TableNumbers,
} from "../../database/repositories/explorer";
import { ZERO_TABLE_NUMBERS } from "../../database/repositories/explorer";
import { CoreIndexer } from "./CoreIndexer";
import { TRANSFER_TOPIC } from "./decode";
import { RelationshipAggregator } from "./RelationshipAggregator";

/**
 * Rows past retention are not written (Explorer Plan A PR-2, design §3.1,
 * amendment A9), while everything else a block feeds is applied exactly as
 * before, and the Nest Maps edges of the rows it did not store are applied in
 * the same transaction (§3.4). The real CoreIndexer persist path on SQLite,
 * whose own store keeps no floors: the writer view is injected, the way the
 * Postgres store would hand it over.
 */

const TOKEN = "0x3333333333333333333333333333333333333333";
const ALICE = "0x1111111111111111111111111111111111111111";
const BOB = "0x2222222222222222222222222222222222222222";
const CAROL = "0x5555555555555555555555555555555555555555";
const DAVE = "0x6666666666666666666666666666666666666666";

const nums = (logs: number, tt: number, nt: number, tx: number): TableNumbers => ({
  logs,
  token_transfers: tt,
  native_transfers: nt,
  transactions: tx,
});
const allTables = (n: number) => nums(n, n, n, n);

/**
 * Per block: an ERC-20 transfer ALICE→BOB (with its Transfer log), a native
 * transfer ALICE→CAROL, and a contract call BOB→DAVE (status 1, then 0 on
 * odd blocks) — every edge kind and every history table.
 */
function makeChain() {
  const blocks: Record<number, RpcBlock> = {};
  const receipts: Record<string, RpcReceipt> = {};
  const put = (n: number, ts: number): void => {
    const h = (i: number) => `0x${n.toString(16)}t${i}`;
    const base = { nonce: 0, gasLimit: 60_000n, gasPrice: 10n, maxFeePerGas: null, maxPriorityFeePerGas: null, type: 0 };
    const txs = [
      { ...base, hash: h(0), from: ALICE, to: TOKEN, value: 0n, data: "0xa9059cbb", index: 0 },
      { ...base, hash: h(1), from: ALICE, to: CAROL, value: 1_000n + BigInt(n % 97), data: "0x", index: 1 },
      { ...base, hash: h(2), from: BOB, to: DAVE, value: 0n, data: "0x12345678", index: 2 },
    ];
    blocks[n] = {
      number: n, hash: `0xb${n.toString(16)}`, parentHash: `0xb${(n - 1).toString(16)}`, timestamp: ts,
      miner: "0x9999999999999999999999999999999999999999", gasUsed: 21_000n, gasLimit: 30_000_000n,
      baseFeePerGas: 7n, transactions: txs,
    };
    txs.forEach((t, i) => {
      receipts[t.hash] = {
        hash: t.hash,
        status: i === 2 && n % 2 === 1 ? 0 : 1,
        gasUsed: 51_000n,
        effectiveGasPrice: 10n,
        contractAddress: null,
        logs: i === 0 ? [{ address: TOKEN, topics: [TRANSFER_TOPIC, topic(ALICE), topic(BOB)], data: uint(5n), index: 0 }] : [],
      };
    });
  };
  return { blocks, receipts, put };
}

/** The explorer seam with a fixed retention writer view, inside transactions too. */
function withWriteView(explorer: IExplorerRepositories, view: () => RetentionWriteView): IExplorerRepositories {
  const wrap = (r: IExplorerRepositories): IExplorerRepositories =>
    new Proxy(r, {
      get(target, prop, receiver) {
        if (prop === "retention") return { ...target.retention, readForWrite: async () => view() };
        if (prop === "transaction") {
          return <T>(fn: (tx: IExplorerRepositories) => Promise<T>) => target.transaction((tx) => fn(wrap(tx)));
        }
        return Reflect.get(target, prop, receiver) as unknown;
      },
    });
  return wrap(explorer);
}

interface Seam {
  running: boolean;
  prepareWindow(from: number, to: number, opts: { advanceLiveWatermark: boolean }): Promise<unknown>;
  commitWindow(prepared: unknown): Promise<{ novel: number[] }>;
}

function setup(opts: { floors?: TableNumbers; cutoffs?: TableNumbers; edges?: boolean } = {}) {
  const env = makeEnv();
  const chain = makeChain();
  const state = { floors: opts.floors ?? ZERO_TABLE_NUMBERS, cutoffs: opts.cutoffs ?? ZERO_TABLE_NUMBERS };
  const explorer = withWriteView(env.explorer, () => ({ floors: state.floors, cutoffs: state.cutoffs }));
  const client = fakeClient({ head: 100_000, blocks: chain.blocks, receipts: chain.receipts });
  const indexer = new CoreIndexer(
    client,
    explorer,
    env.repos.tokens,
    {
      chainId: 4663, confirmations: 2, pollIntervalMs: 1000, maxBlocksPerTick: 16, backfillBlocks: 10,
      historyBackfillBlocks: 0, receiptConcurrency: 2, blockConcurrency: 2, maxLagBlocks: 0,
      resolveBytecode: false, liveReceipts: true, relationshipEdges: opts.edges ?? true,
    },
    new NoopLogger(),
  );
  const seam = indexer as unknown as Seam;
  seam.running = true;
  const live = async (from: number, to: number) =>
    (await seam.commitWindow(await seam.prepareWindow(from, to, { advanceLiveWatermark: true }))).novel;
  const count = (table: string, block: number) =>
    (env.db.db.prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE block_number = ?`).get(block) as { c: number }).c;
  const rows = (block: number) => ({
    transactions: count("transactions", block),
    logs: count("logs", block),
    token_transfers: count("token_transfers", block),
    native_transfers: count("native_transfers", block),
  });
  const edges = () => env.db.db.prepare(`SELECT * FROM address_relationships ORDER BY src, dst`).all();
  const balances = () => env.db.db.prepare(`SELECT * FROM token_balances ORDER BY token, address`).all();
  const stats = () => env.db.db.prepare(`SELECT * FROM address_stats ORDER BY address`).all();
  const aggregator = new RelationshipAggregator(explorer, client, { intervalMs: 1, chunkBlocks: 1_000 }, new NoopLogger());
  return { env, chain, state, explorer, indexer, live, rows, edges, balances, stats, aggregator };
}

/**
 * The same blocks fully stored, with RelationshipAggregator over them: the
 * edges, balances and stats every floor setting must end in.
 */
async function control(put: (chain: ReturnType<typeof makeChain>) => void, from: number, to: number) {
  const c = setup();
  put(c.chain);
  await c.live(from, to);
  await c.aggregator.aggregateRange(from, to);
  return { edges: c.edges(), balances: c.balances(), stats: c.stats() };
}

const FULL = { transactions: 3, logs: 1, token_transfers: 1, native_transfers: 1 };
const NONE = { transactions: 0, logs: 0, token_transfers: 0, native_transfers: 0 };

describe("CoreIndexer.persistWindow: rows past retention are not written", () => {
  it("a new block below every floor stores no history row; blocks, stats, balances and its edges all land", async () => {
    const want = await control((ch) => ch.put(900, 9_000), 900, 900);
    const s = setup({ floors: allTables(1_000) });
    s.chain.put(900, 9_000);

    expect(await s.live(900, 900)).toEqual([900]);
    expect(s.rows(900)).toEqual(NONE);
    expect(await s.env.explorer.blocks.getByNumber(900)).toBeDefined();
    expect(s.balances()).toEqual(want.balances);
    expect(s.stats()).toEqual(want.stats);
    // Edges for ALICE→TOKEN, ALICE→CAROL, BOB→DAVE (transactions) and
    // ALICE→BOB (the transfer), exactly what aggregating the stored block gives.
    expect(s.edges()).toEqual(want.edges);
    expect(s.edges()).toHaveLength(4);
    // The heal and history hooks, the sweep and AddressBackfiller aggregate
    // stored rows only: nothing left for them, so nothing is counted twice.
    await s.aggregator.aggregateRange(900, 900);
    expect(s.edges()).toEqual(want.edges);
  });

  it("a new block within every floor is stored as before and gets no inline edge", async () => {
    const s = setup({ floors: allTables(800) });
    s.chain.put(900, 9_000);
    await s.live(900, 900);
    expect(s.rows(900)).toEqual(FULL);
    expect(s.edges()).toEqual([]); // the sweep's or a hook's to count
    expect(s.indexer.retentionWriteTotals()).toEqual({ transactions: 0, logs: 0, tokenTransfers: 0, nativeTransfers: 0, inlineEdges: 0 });
  });

  it("split floors: past the base window but inside the transactions window, only transactions are stored", async () => {
    const want = await control((ch) => ch.put(900, 9_000), 900, 900);
    const s = setup({ floors: nums(1_000, 1_000, 1_000, 500) });
    s.chain.put(900, 9_000);
    await s.live(900, 900);
    expect(s.rows(900)).toEqual({ transactions: 3, logs: 0, token_transfers: 0, native_transfers: 0 });
    // Only the transfer half is applied inline (ALICE→BOB)...
    expect(s.edges()).toMatchObject([{ src: ALICE, dst: BOB, tx_count: 0, token_transfer_count: 1 }]);
    // ...the transaction half is the hook's, from the stored rows.
    await s.aggregator.aggregateRange(900, 900);
    expect(s.edges()).toEqual(want.edges);
    expect(s.balances()).toEqual(want.balances);
  });

  it("each table follows its own floor, and the highest one (the storage floor's, when higher) wins", async () => {
    // The writer view already holds max(retention, storage) per table (writeViewOf).
    const s = setup({ floors: nums(950, 850, 1_000, 850) });
    s.chain.put(900, 9_000);
    await s.live(900, 900);
    expect(s.rows(900)).toEqual({ transactions: 3, logs: 0, token_transfers: 1, native_transfers: 0 });
  });

  it("A9: a block at or above its floor but older than the published cutoff stores nothing; one at the cutoff is stored", async () => {
    // An owed gap the cutoff moved into: the floor stopped at the healer's
    // frontier (800), the cutoff is ts 9_001.
    const want = await control((ch) => { ch.put(900, 9_000); ch.put(901, 9_001); }, 900, 901);
    const s = setup({ floors: allTables(800), cutoffs: allTables(9_001) });
    s.chain.put(900, 9_000);
    s.chain.put(901, 9_001);
    expect(await s.indexer.healRange(900, 901)).toBe(true);
    expect(s.rows(900)).toEqual(NONE);
    expect(s.rows(901)).toEqual(FULL);
    // 900's edges inline, 901's from the hook over its stored rows.
    await s.aggregator.aggregateRange(901, 901);
    expect(s.edges()).toEqual(want.edges);
    expect(s.balances()).toEqual(want.balances);
    expect(s.stats()).toEqual(want.stats);
  });

  it("a window mixing blocks on both sides of the floor stores only the ones above it", async () => {
    const s = setup({ floors: allTables(1_000) });
    for (let n = 998; n <= 1_001; n++) s.chain.put(n, 9_000 + n);
    expect(await s.live(998, 1_001)).toEqual([998, 999, 1_000, 1_001]);
    expect([998, 999, 1_000, 1_001].map((n) => s.rows(n).transactions)).toEqual([0, 0, 3, 3]);
    expect(s.indexer.retentionWriteTotals()).toEqual({ transactions: 6, logs: 2, tokenTransfers: 2, nativeTransfers: 2, inlineEdges: 4 });
  });

  it("an already-indexed block below the floor writes nothing and applies no edge, delta or stat again", async () => {
    const s = setup({ floors: allTables(1_000) });
    s.chain.put(900, 9_000);
    await s.live(900, 900);
    const before = { edges: s.edges(), balances: s.balances(), stats: s.stats() };
    expect(await s.indexer.ingestBlock(900)).toBe(false); // AddressBackfiller re-ingest
    expect(await s.indexer.healRange(900, 900)).toBe(true); // healer re-walk
    expect(s.rows(900)).toEqual(NONE);
    expect({ edges: s.edges(), balances: s.balances(), stats: s.stats() }).toEqual(before);
  });

  it("an already-indexed block within retention still repairs a missing row on re-ingest", async () => {
    const s = setup({ floors: allTables(800) });
    s.chain.put(900, 9_000);
    await s.live(900, 900);
    s.env.db.db.prepare(`DELETE FROM logs WHERE block_number = 900`).run();
    expect(await s.indexer.ingestBlock(900)).toBe(false);
    expect(s.rows(900)).toEqual(FULL);
  });

  it("applies no inline edge where no aggregator builds Nest Maps", async () => {
    const s = setup({ floors: allTables(1_000), edges: false });
    s.chain.put(900, 9_000);
    await s.live(900, 900);
    expect(s.edges()).toEqual([]);
    expect(s.rows(900)).toEqual(NONE);
  });

  it("with no floors (the SQLite store, or Postgres before the first publish) every row is stored", async () => {
    const env = makeEnv();
    expect(await env.explorer.retention.readForWrite()).toEqual({ floors: ZERO_TABLE_NUMBERS, cutoffs: ZERO_TABLE_NUMBERS });
    expect(await env.explorer.retention.readState()).toBeNull();
  });
});

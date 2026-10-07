import { describe, expect, it, vi } from "vitest";

import type { RpcBlock, RpcReceipt } from "../../types";
import { fakeClient, makeEnv, topic, uint } from "../../test/kit";
import {
  META_BALANCES_COVERED_FROM,
  META_EXPLORER_DELTA_FLOOR_BLOCK,
  type BalanceDelta,
} from "../../database/repositories/explorer";
import { CoreIndexer } from "./CoreIndexer";
import { TRANSFER_TOPIC } from "./decode";
import { ensureDeltaFloor } from "./deltaFloor";

/**
 * ERC-20 balance deltas follow BLOCK novelty (Explorer Plan A PR-0): a block's
 * deltas are applied in the transaction that first inserts its blocks row, at
 * or above the frozen delta floor D, and never again — whatever happened to
 * its transfer rows. These run the real CoreIndexer persist path on SQLite.
 *
 * The old key was token_transfers PK novelty gated on balances:covered_from.
 * The cases marked (was wrong) are the ones it got wrong: a late heal below
 * the coverage line lost its deltas, and a re-ingest after the pruner deleted
 * the rows, or of a reorg-replaced block, applied them a second time.
 */

const TOKEN = "0x3333333333333333333333333333333333333333";
const ALICE = "0x1111111111111111111111111111111111111111";
const BOB = "0x2222222222222222222222222222222222222222";
const CAROL = "0x5555555555555555555555555555555555555555";
const TOKEN_2 = "0x6666666666666666666666666666666666666666";

interface Xfer {
  from: string;
  to: string;
  amount: bigint;
  token?: string;
}

/**
 * A mutable fake chain: `put` (re)defines block n with one transaction per
 * transfer, each carrying one ERC-20 Transfer log. Re-putting a number with a
 * different `tag` models a reorg replacement (new transaction hashes).
 */
function makeChain() {
  const blocks: Record<number, RpcBlock> = {};
  const receipts: Record<string, RpcReceipt> = {};
  const put = (n: number, ts: number, xfers: Xfer[], tag = "a"): void => {
    const txs = xfers.map((x, i) => ({
      hash: `0x${tag}${n.toString(16)}t${i}`,
      from: x.from,
      to: x.token ?? TOKEN,
      value: 0n,
      nonce: i,
      gasLimit: 60_000n,
      gasPrice: 10n,
      maxFeePerGas: null,
      maxPriorityFeePerGas: null,
      type: 0,
      data: "0xa9059cbb",
      index: i,
    }));
    blocks[n] = {
      number: n,
      hash: `0x${tag}b${n.toString(16)}`,
      parentHash: `0xb${(n - 1).toString(16)}`,
      timestamp: ts,
      miner: "0x9999999999999999999999999999999999999999",
      gasUsed: 21_000n,
      gasLimit: 30_000_000n,
      baseFeePerGas: 7n,
      transactions: txs,
    };
    xfers.forEach((x, i) => {
      receipts[txs[i].hash] = {
        hash: txs[i].hash,
        status: 1,
        gasUsed: 51_000n,
        effectiveGasPrice: 10n,
        contractAddress: null,
        logs: [
          {
            address: x.token ?? TOKEN,
            topics: [TRANSFER_TOPIC, topic(x.from), topic(x.to)],
            data: uint(x.amount),
            index: i,
          },
        ],
      };
    });
  };
  return { blocks, receipts, put };
}

/** Private-method seam for the live window path (prepare → commit). */
interface WindowSeam {
  running: boolean;
  prepareWindow(from: number, to: number, opts: { advanceLiveWatermark: boolean }): Promise<unknown>;
  commitWindow(prepared: unknown, opts?: { backfillFloor?: number }): Promise<{ novel: number[] }>;
}

function setup() {
  const env = makeEnv();
  const chain = makeChain();
  const client = fakeClient({ head: 100_000_000, blocks: chain.blocks, receipts: chain.receipts });
  const indexer = new CoreIndexer(
    client,
    env.explorer,
    env.repos.tokens,
    {
      chainId: 4663,
      confirmations: 2,
      pollIntervalMs: 1000,
      maxBlocksPerTick: 4,
      backfillBlocks: 10,
      historyBackfillBlocks: 0,
      receiptConcurrency: 2,
      blockConcurrency: 2,
      maxLagBlocks: 0,
      resolveBytecode: false,
      // Real per-block receipts on the window paths, like the box's node mode.
      liveReceipts: true,
    },
    env.logger,
  );
  const seam = indexer as unknown as WindowSeam;
  seam.running = true;
  /** The live tail committing [from, to]. */
  const live = async (from: number, to: number): Promise<number[]> => {
    const prepared = await seam.prepareWindow(from, to, { advanceLiveWatermark: true });
    if (!prepared) throw new Error(`window ${from}-${to} could not be prepared`);
    return (await seam.commitWindow(prepared)).novel;
  };
  /** Raw stored balance (negative ones included), or undefined when no row. */
  const balance = (address: string, token = TOKEN): number | undefined =>
    (
      env.db.db.prepare(`SELECT balance FROM token_balances WHERE token = ? AND address = ?`).get(token, address) as
        | { balance: number }
        | undefined
    )?.balance;
  return { env, chain, indexer, seam, live, balance };
}

describe("ERC-20 balance deltas follow block novelty", () => {
  it("a novel block applies its deltas once; re-ingesting it by any path applies none", async () => {
    const { indexer, chain, live, balance } = setup();
    chain.put(1_000, 10_000, [{ from: ALICE, to: BOB, amount: 5n }]);

    expect(await live(1_000, 1_000)).toEqual([1_000]);
    expect(balance(BOB)).toBe(5);
    expect(balance(ALICE)).toBe(-5);

    // AddressBackfiller, the healer and a live replay all see a present block.
    expect(await indexer.ingestBlock(1_000)).toBe(false);
    expect(await indexer.healRange(1_000, 1_000)).toBe(true);
    expect(await live(1_000, 1_000)).toEqual([]);
    expect(balance(BOB)).toBe(5);
    expect(balance(ALICE)).toBe(-5);
  });

  it("(was wrong) a never-ingested block healed after its ts fell below covered_from keeps its deltas", async () => {
    // The 2026-10-07 case: the owed range ages past the pruner's line before
    // the healer reaches it. The old gate stored the rows and dropped the deltas.
    const { env, indexer, chain, live, balance } = setup();
    chain.put(76_600_150, 5_150, [{ from: ALICE, to: BOB, amount: 5n }]); // owed, never ingested
    chain.put(76_600_200, 5_200, [{ from: ALICE, to: CAROL, amount: 7n }]);
    await env.explorer.meta.set("explorer:delta_floor_block", "76600000"); // seeded at boot, below the owed block
    await live(76_600_200, 76_600_200);
    // The pruner completes a pass past the owed block's ts.
    await env.explorer.meta.setNumber(META_BALANCES_COVERED_FROM, 5_190);

    expect(await indexer.healRange(76_600_150, 76_600_150)).toBe(true);

    expect(balance(BOB)).toBe(5);
    expect(balance(ALICE)).toBe(-12);
    expect(await env.explorer.tokenTransfers.byTx(`0xa${(76_600_150).toString(16)}t0`, 76_600_150)).toHaveLength(1);
  });

  it("the boot seed puts D at the lowest owed block, so that late heal keeps its deltas end to end", async () => {
    const { env, indexer, chain, balance } = setup();
    chain.put(76_600_150, 5_150, [{ from: ALICE, to: BOB, amount: 5n }]); // owed, never ingested
    // The store as PR-0 finds it: an indexed block above the pruner's line,
    // the line itself, and a gap ledger that still owes 76,600,150 (the
    // SQLite adapter keeps no ledger, so one is stood in).
    await env.explorer.blocks.upsertMany([
      {
        number: 76_600_200, hash: "0xb200", parentHash: null, ts: 5_200, miner: null, gasUsed: "0",
        gasLimit: "0", baseFee: null, txCount: 0, nativeValue: "0", tokenTransferCount: 0,
        contractDeployments: 0, failedTxCount: 0, indexedAt: 1,
      },
    ]);
    await env.explorer.meta.setNumber(META_BALANCES_COVERED_FROM, 5_190);
    env.explorer.gaps.summary = async () => ({ ranges: 1, blocks: 1, oldestFrom: 76_600_150, newestTo: 76_600_150 });

    // What initExplorerStore runs before any window commits.
    expect(await ensureDeltaFloor(env.explorer)).toMatchObject({ block: 76_600_150, seeded: true });

    expect(await indexer.healRange(76_600_150, 76_600_150)).toBe(true);
    expect(balance(BOB)).toBe(5);
    expect(balance(ALICE)).toBe(-5);
  });

  it("(was wrong) a novel block below the delta floor applies none — the old rule below D", async () => {
    // An AddressBackfiller ingest of an ancient block: below D nothing is
    // applied, as the covered_from gate did for blocks below the line.
    const { env, indexer, chain, balance } = setup();
    await env.explorer.meta.set("explorer:delta_floor_block", "76600000");
    chain.put(60_000_000, 1_000, [{ from: ALICE, to: BOB, amount: 5n }]);

    expect(await indexer.ingestBlock(60_000_000)).toBe(true);
    expect(balance(BOB)).toBeUndefined();
    // The rows are stored exactly as before; only the delta is withheld.
    expect(await env.explorer.tokenTransfers.byTx(`0xa${(60_000_000).toString(16)}t0`, 60_000_000)).toHaveLength(1);
  });

  it("(was wrong) a window straddling D applies the blocks at or above it, whatever their ts", async () => {
    const { env, chain, live, balance } = setup();
    await env.explorer.meta.set("explorer:delta_floor_block", "76600000");
    await env.explorer.meta.setNumber(META_BALANCES_COVERED_FROM, 9_999_999); // both blocks below the line
    chain.put(76_599_999, 5_000, [{ from: ALICE, to: BOB, amount: 5n }]);
    chain.put(76_600_000, 5_000, [{ from: ALICE, to: CAROL, amount: 7n }]);

    expect(await live(76_599_999, 76_600_000)).toEqual([76_599_999, 76_600_000]);
    expect(balance(BOB)).toBeUndefined();
    expect(balance(CAROL)).toBe(7);
  });

  it("(was wrong) a block re-ingested while the pruner was mid-drain applies nothing", async () => {
    // The prune race: the pruner deleted the block's transfer rows but had not
    // yet advanced covered_from past them (the line only moves after a full
    // drain), so PK novelty saw them as new and applied their deltas again.
    const { env, indexer, chain, live, balance } = setup();
    chain.put(1_000, 10_000, [{ from: ALICE, to: BOB, amount: 5n }]);
    await live(1_000, 1_000);
    await env.explorer.meta.setNumber(META_BALANCES_COVERED_FROM, 5_000); // the previous pass
    expect(await env.explorer.tokenTransfers.pruneOlderThanChunk(20_000, 1_000)).toBe(1); // mid-drain

    expect(await indexer.ingestBlock(1_000)).toBe(false);

    expect(balance(BOB)).toBe(5);
    expect(balance(ALICE)).toBe(-5);
    // The re-ingest still repairs the deleted row, exactly as before.
    expect(await env.explorer.tokenTransfers.count()).toBe(1);
  });

  it("(was wrong) a reorg replacement at an indexed height applies nothing for the new content", async () => {
    const { env, indexer, chain, live, balance } = setup();
    chain.put(1_000, 10_000, [{ from: ALICE, to: BOB, amount: 5n }]);
    await live(1_000, 1_000);
    chain.put(1_000, 10_000, [{ from: ALICE, to: CAROL, amount: 7n }], "c"); // same height, new hashes

    expect(await indexer.healRange(1_000, 1_000)).toBe(true);

    // The height was counted once, by the content that first inserted it (the
    // address_stats rule). The replacement's rows are stored for display.
    expect(balance(BOB)).toBe(5);
    expect(balance(CAROL)).toBeUndefined();
    expect(await env.explorer.tokenTransfers.byTx(`0xc${(1_000).toString(16)}t0`, 1_000)).toHaveLength(1);
  });

  it("the healer and the live tail on the same block apply its deltas once, whichever commits first", async () => {
    const a = setup();
    a.chain.put(1_000, 10_000, [{ from: ALICE, to: BOB, amount: 5n }]);
    await a.live(1_000, 1_000);
    expect(await a.indexer.healRange(1_000, 1_000)).toBe(true);
    expect(a.balance(BOB)).toBe(5);

    const b = setup();
    b.chain.put(1_000, 10_000, [{ from: ALICE, to: BOB, amount: 5n }]);
    expect(await b.indexer.healRange(1_000, 1_000)).toBe(true);
    expect(await b.live(1_000, 1_000)).toEqual([]);
    expect(b.balance(BOB)).toBe(5);
  });

  it("a window that fails after its deltas commits nothing, and the retry applies them once", async () => {
    // Crash between statements: the blocks row, the transfer rows and the
    // deltas share one transaction, so a failure anywhere leaves the block
    // novel for the retry and nothing half-applied.
    const { env, chain, live, balance } = setup();
    chain.put(1_000, 10_000, [{ from: ALICE, to: BOB, amount: 5n }]);
    const touchMany = env.explorer.addresses.touchMany.bind(env.explorer.addresses);
    let failures = 1;
    env.explorer.addresses.touchMany = async (touches) => {
      if (failures-- > 0) throw new Error("disk full");
      return touchMany(touches);
    };

    await expect(live(1_000, 1_000)).rejects.toThrow("disk full");
    expect(balance(BOB)).toBeUndefined();
    expect(await env.explorer.blocks.count()).toBe(0);

    expect(await live(1_000, 1_000)).toEqual([1_000]);
    expect(balance(BOB)).toBe(5);
  });

  it("(was wrong) an ingest whose receipt set comes back incomplete commits nothing, so the complete heal applies every delta", async () => {
    // AddressBackfiller → ingestBlock of a never-ingested owed block while the
    // node fails one receipt. Committing the block from the other one used up
    // its novelty: the later complete heal stored the missing transfer's row
    // but never applied its delta (CAROL absent, ALICE at -5).
    const { env, indexer, chain, balance } = setup();
    chain.put(76_600_150, 5_150, [
      { from: ALICE, to: BOB, amount: 5n },
      { from: ALICE, to: CAROL, amount: 7n },
    ]);
    const t1 = `0xa${(76_600_150).toString(16)}t1`;
    const receipt = chain.receipts[t1];
    delete chain.receipts[t1]; // getBlockReceipts is absent and this per-tx fetch returns null

    await expect(indexer.ingestBlock(76_600_150)).rejects.toThrow(/1 of 2 receipts unavailable/);
    expect(await env.explorer.blocks.count()).toBe(0);
    expect(await env.explorer.tokenTransfers.count()).toBe(0);
    expect(balance(BOB)).toBeUndefined();

    chain.receipts[t1] = receipt;
    expect(await indexer.healRange(76_600_150, 76_600_150)).toBe(true);
    expect(balance(BOB)).toBe(5);
    expect(balance(CAROL)).toBe(7);
    expect(balance(ALICE)).toBe(-12);
  });

  it.each<[string, number]>([
    ["the first", 1],
    ["the second", 2],
  ])(
    "(was wrong) on SQLite, two windows woken by one head poll each commit or roll back alone when %s fails",
    async (_which, failingCall) => {
      // The live loop and the history walk both await HttpChainClient's one
      // coalesced getBlockNumber promise, so they resume in one microtask
      // drain and reach transaction() back to back. The second used to join
      // the first one's open transaction: the first failing rolled back the
      // second's blocks row but not its deltas, which the next ingest applied
      // again (CAROL 14); the second failing left its blocks row to the
      // first one's COMMIT without its deltas (CAROL lost).
      const { env, indexer, chain, seam, balance } = setup();
      chain.put(5_000, 50_000, [{ from: ALICE, to: BOB, amount: 5n }]); // the live tail's window
      chain.put(4_000, 40_000, [{ from: ALICE, to: CAROL, amount: 7n }]); // the history walk's window
      const liveWindow = await seam.prepareWindow(5_000, 5_000, { advanceLiveWatermark: true });
      const historyWindow = await seam.prepareWindow(4_000, 4_000, { advanceLiveWatermark: false });
      const insertLogs = env.explorer.logs.insertMany.bind(env.explorer.logs);
      let calls = 0;
      env.explorer.logs.insertMany = async (rows) => {
        if (++calls === failingCall) throw new Error("SQLITE_BUSY");
        return insertLogs(rows);
      };

      let resolveHead!: (head: number) => void;
      const head = new Promise<number>((resolve) => {
        resolveHead = resolve;
      });
      const liveLoop = (async () => {
        await head;
        return seam.commitWindow(liveWindow);
      })();
      const historyWalk = (async () => {
        await head;
        const prepared = await Promise.resolve(historyWindow); // its prefetch, already settled
        return seam.commitWindow(prepared, { backfillFloor: 4_000 });
      })();
      resolveHead(100_000_000);
      const settled = await Promise.allSettled([liveLoop, historyWalk]);
      expect(settled.map((s) => s.status)).toEqual(
        failingCall === 1 ? ["rejected", "fulfilled"] : ["fulfilled", "rejected"],
      );

      // Whichever window failed is ingested again later (its retry, a re-walk, AddressBackfiller).
      env.explorer.logs.insertMany = insertLogs;
      await indexer.ingestBlock(5_000);
      await indexer.ingestBlock(4_000);
      expect(balance(BOB)).toBe(5);
      expect(balance(CAROL)).toBe(7);
      expect(balance(ALICE)).toBe(-12);
    },
  );

  it("counts a repeated (tx_hash, log_index) inside one window once, as the primary key did", async () => {
    const { chain, live, balance } = setup();
    chain.put(1_000, 10_000, [{ from: ALICE, to: BOB, amount: 5n }]);
    const receipt = Object.values(chain.receipts)[0];
    receipt.logs.push({ ...receipt.logs[0] }); // the same log twice in one receipt

    await live(1_000, 1_000);
    expect(balance(BOB)).toBe(5);
  });

  it("hands the writer one merged entry per (token, address), sorted by that key", async () => {
    const { env, chain, live } = setup();
    const seen: BalanceDelta[][] = [];
    const apply = env.explorer.tokenTransfers.applyBalanceDeltas.bind(env.explorer.tokenTransfers);
    env.explorer.tokenTransfers.applyBalanceDeltas = vi.fn(async (deltas: readonly BalanceDelta[]) => {
      seen.push([...deltas]);
      return apply(deltas);
    });
    // Decode order puts TOKEN_2 and CAROL first; BOB receives twice.
    chain.put(1_000, 10_000, [
      { from: ALICE, to: CAROL, amount: 1n, token: TOKEN_2 },
      { from: ALICE, to: BOB, amount: 2n },
      { from: CAROL, to: BOB, amount: 3n },
    ]);

    await live(1_000, 1_000);

    expect(seen).toHaveLength(1);
    expect(seen[0].map((d) => [d.token, d.address, d.delta])).toEqual([
      [TOKEN, ALICE, -2n],
      [TOKEN, BOB, 5n],
      [TOKEN, CAROL, -3n],
      [TOKEN_2, ALICE, -1n],
      [TOKEN_2, CAROL, 1n],
    ]);
  });

  it("issues no balance write and no floor read for a window with nothing novel", async () => {
    const { env, chain, live } = setup();
    chain.put(1_000, 10_000, [{ from: ALICE, to: BOB, amount: 5n }]);
    await live(1_000, 1_000);
    const apply = vi.spyOn(env.explorer.tokenTransfers, "applyBalanceDeltas");
    const metaGet = vi.spyOn(env.explorer.meta, "get");

    await live(1_000, 1_000);

    expect(apply).not.toHaveBeenCalled();
    expect(metaGet.mock.calls.filter(([k]) => k === META_EXPLORER_DELTA_FLOOR_BLOCK)).toHaveLength(0);
  });

  it("a store that never booted seeds the floor at its first window: 0 when nothing was pruned", async () => {
    const { env, chain, live, balance } = setup();
    chain.put(1_000, 10_000, [{ from: ALICE, to: BOB, amount: 5n }]);
    await live(1_000, 1_000);
    expect(await env.explorer.meta.get(META_EXPLORER_DELTA_FLOOR_BLOCK)).toBe("0");
    expect(balance(BOB)).toBe(5);
  });

  it("a store that never booted seeds the formula's value when covered_from is present, frozen from then on", async () => {
    const { env, chain, live, balance } = setup();
    await env.explorer.meta.setNumber(META_BALANCES_COVERED_FROM, 5_000);
    chain.put(76_600_000, 5_100, [{ from: ALICE, to: BOB, amount: 5n }]);
    await live(76_600_000, 76_600_000);
    // first block at/after covered_from is the window's own: D = 76,600,000.
    expect(await env.explorer.meta.get(META_EXPLORER_DELTA_FLOOR_BLOCK)).toBe("76600000");
    expect(balance(BOB)).toBe(5);

    // The pruner moves on; D does not.
    await env.explorer.meta.setNumber(META_BALANCES_COVERED_FROM, 9_000);
    chain.put(76_600_001, 5_101, [{ from: ALICE, to: BOB, amount: 2n }]);
    await live(76_600_001, 76_600_001);
    expect(await env.explorer.meta.get(META_EXPLORER_DELTA_FLOOR_BLOCK)).toBe("76600000");
    expect(balance(BOB)).toBe(7);
  });

  it("stops the window instead of guessing when the stored floor is unreadable", async () => {
    const { env, chain, live, balance } = setup();
    await env.explorer.meta.set(META_EXPLORER_DELTA_FLOOR_BLOCK, "garbage");
    chain.put(1_000, 10_000, [{ from: ALICE, to: BOB, amount: 5n }]);

    await expect(live(1_000, 1_000)).rejects.toThrow(/not a block number/);
    expect(balance(BOB)).toBeUndefined();
    expect(await env.explorer.blocks.count()).toBe(0);
  });
});

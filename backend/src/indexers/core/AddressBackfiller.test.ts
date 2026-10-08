import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { RpcBlock, RpcReceipt } from "../../types";
import { fakeClient, makeEnv } from "../../test/kit";
import type { BlockscoutTxRow } from "../../services/BlockscoutClient";
import { AddressBackfiller, META_ADDR_BACKFILL_QUEUE, type AddressBackfillerConfig } from "./AddressBackfiller";
import { CoreIndexer, META_EXPLORER_LAST_BLOCK } from "./CoreIndexer";
import { META_REL_BLOCK, RelationshipAggregator } from "./RelationshipAggregator";

const WALLET_A = "0x1111111111111111111111111111111111111111";
const WALLET_B = "0x2222222222222222222222222222222222222222";

/**
 * Regression suite for the additive-rollup double-count (2026-08-13 audit item
 * 3): re-running an address backfill over already-indexed blocks must leave
 * address_stats and address_relationships exactly where one pass put them, and
 * a sparse discovered-block list must be aggregated as exact runs — never as
 * one min..max span that re-sweeps the already-aggregated blocks in the holes.
 */

/** One block with a single native transfer A -> B (unique tx hash per block). */
function chainBlock(n: number): { block: RpcBlock; receipt: RpcReceipt } {
  const hash = `0xt${n}`;
  return {
    block: {
      number: n,
      hash: `0xb${n}`,
      parentHash: `0xb${n - 1}`,
      timestamp: 1_700_000_000 + n,
      miner: "0x9999999999999999999999999999999999999999",
      gasUsed: 21_000n,
      gasLimit: 30_000_000n,
      baseFeePerGas: 7n,
      transactions: [
        {
          hash,
          from: WALLET_A,
          to: WALLET_B,
          value: 1n,
          nonce: n,
          gasLimit: 21_000n,
          gasPrice: 10n,
          maxFeePerGas: null,
          maxPriorityFeePerGas: null,
          type: 0,
          data: "0x",
          index: 0,
        },
      ],
    },
    receipt: {
      hash,
      status: 1,
      gasUsed: 21_000n,
      effectiveGasPrice: 10n,
      contractAddress: null,
      logs: [],
    },
  };
}

/** Private seams: the worker loop drives runOne; Blockscout is an HTTP client. */
interface BackfillerSeam {
  runOne(address: string): Promise<void>;
  blockscout: {
    available: boolean;
    discoverTransactionBlocks(address: string, maxTxs: number): Promise<BlockscoutTxRow[]>;
  };
}

const BACKFILL_CONFIG: AddressBackfillerConfig = {
  enabled: true,
  explorerApiUrl: "http://blockscout.test",
  explorerApiKey: undefined,
  maxTxs: 100,
  maxBlocks: 50,
  concurrency: 2,
  pollIntervalMs: 1000,
};

function makeFixture(blockNumbers: number[], discovered: number[]) {
  const env = makeEnv();
  const blocks: Record<number, RpcBlock> = {};
  const receipts: Record<string, RpcReceipt> = {};
  for (const n of blockNumbers) {
    const { block, receipt } = chainBlock(n);
    blocks[n] = block;
    receipts[receipt.hash] = receipt;
  }
  const client = fakeClient({ head: 1_000, blocks, receipts });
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
    },
    env.logger,
  );
  // The lag gate reads head from the aggregator's own client; keep it near the
  // explorer watermark these tests set (100-150) so the gate stays open — this
  // file exercises exactly-once aggregation, not the gate. The main client's
  // head of 1,000 would read as ~900 behind and pause every sweep.
  const aggregator = new RelationshipAggregator(
    env.explorer,
    fakeClient({ head: 150 }),
    { intervalMs: 1000, chunkBlocks: 500 },
    env.logger,
  );
  const backfiller = new AddressBackfiller(indexer, aggregator, env.explorer.meta, client, BACKFILL_CONFIG, env.logger);
  const seam = backfiller as unknown as BackfillerSeam;
  seam.blockscout = {
    available: true,
    discoverTransactionBlocks: async () =>
      discovered.map((n) => ({ hash: `0xt${n}`, blockNumber: n })),
  };
  return { env, indexer, aggregator, backfiller, seam, client };
}

async function txCountAtoB(env: ReturnType<typeof makeEnv>): Promise<number> {
  const outbound = await env.explorer.relationships.outbound(WALLET_A, 10);
  return outbound.find((r) => r.dst === WALLET_B)?.txCount ?? 0;
}

describe("AddressBackfiller exactly-once aggregation", () => {
  it("aggregates sparse novel runs, skips the already-aggregated hole, and re-runs change nothing", async () => {
    // Block 101 was live-indexed and swept by the watermark loop; the backfill
    // then discovers blocks 100 and 102 around it.
    const { env, indexer, aggregator, seam } = makeFixture([100, 101, 102], [100, 102]);
    await indexer.ingestBlock(101);
    await env.explorer.meta.setNumber(META_EXPLORER_LAST_BLOCK, 150);
    await aggregator.runOnce(); // aggregates 101, advances META_REL_BLOCK to 150
    expect(await txCountAtoB(env)).toBe(1);

    await seam.runOne(WALLET_A);

    // 1 (block 101, swept) + 1 each for the novel blocks 100 and 102. The old
    // span aggregation (100..102) re-counted 101 and reported 4.
    expect(await txCountAtoB(env)).toBe(3);
    expect((await env.explorer.addresses.get(WALLET_A))?.sentCount).toBe(3);
    expect((await env.explorer.addresses.get(WALLET_B))?.recvCount).toBe(3);

    // Re-running the same job re-ingests the same blocks: nothing is novel, so
    // neither additive table may move.
    await seam.runOne(WALLET_A);
    expect(await txCountAtoB(env)).toBe(3);
    expect((await env.explorer.addresses.get(WALLET_A))?.sentCount).toBe(3);
    expect((await env.explorer.addresses.get(WALLET_B))?.recvCount).toBe(3);
  });

  it("leaves blocks above the aggregator watermark to the sweep (counted once, by the sweep)", async () => {
    const { env, aggregator, seam } = makeFixture([100], [100]);
    await env.explorer.meta.setNumber(META_REL_BLOCK, 50);

    await seam.runOne(WALLET_A);

    // Ingested (stats counted once) but NOT aggregated — the sweep owns >50.
    expect((await env.explorer.addresses.get(WALLET_A))?.sentCount).toBe(1);
    expect(await txCountAtoB(env)).toBe(0);

    // The sweep arrives and counts it exactly once...
    await env.explorer.meta.setNumber(META_EXPLORER_LAST_BLOCK, 100);
    await aggregator.runOnce();
    expect(await txCountAtoB(env)).toBe(1);

    // ...and a later re-run of the job still changes nothing.
    await seam.runOne(WALLET_A);
    expect(await txCountAtoB(env)).toBe(1);
    expect((await env.explorer.addresses.get(WALLET_A))?.sentCount).toBe(1);
  });

  it("repairs a block the sweep passed while that block's fetch was still pending, exactly once", async () => {
    // The race a job-wide watermark read lost: the sweep advanced over the
    // block between the job's start and the block's commit, so the block was
    // neither swept nor repaired.
    const { env, indexer, aggregator, seam, client } = makeFixture([100, 120], [100]);
    await indexer.ingestBlock(120); // data ahead of the backfilled block
    await env.explorer.meta.setNumber(META_REL_BLOCK, 50);
    await env.explorer.meta.setNumber(META_EXPLORER_LAST_BLOCK, 150);

    let fetching!: () => void, release!: () => void;
    const started = new Promise<void>((resolve) => { fetching = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const fetchBlock = client.getBlockWithTransactions.bind(client);
    vi.spyOn(client, "getBlockWithTransactions").mockImplementation(async (n: number) => {
      if (n === 100) {
        fetching();
        await gate;
      }
      return fetchBlock(n);
    });
    const job = seam.runOne(WALLET_A);
    await started;

    // The sweep passes block 100 while it is still absent: [51, 119] is an
    // empty gap, so the pass jumps to 120 and covers [120, 150].
    expect(await aggregator.runOnce()).toBe(31);
    expect(await env.explorer.meta.getNumber(META_REL_BLOCK)).toBe(150);
    expect(await txCountAtoB(env)).toBe(1);

    release();
    await job;
    // Block 100 committed behind the watermark its own commit read (150), so
    // the job repaired it, once.
    expect(await txCountAtoB(env)).toBe(2);
    expect((await env.explorer.addresses.get(WALLET_A))?.sentCount).toBe(2);

    // Nothing counts it again: a re-run finds it indexed, and the sweep has passed it.
    await seam.runOne(WALLET_A);
    expect(await aggregator.runOnce()).toBe(0);
    expect(await txCountAtoB(env)).toBe(2);
  });

  it("counts every block a job committed when another block fails, and the failed one once on the re-run", async () => {
    // The sweep passed all three blocks while they were absent, so each is the
    // job's to repair. Block 110's receipt cannot be served yet. The job used
    // to fail straight away at that block, skipping the aggregation, and the
    // other worker went on committing blocks in the background; none of the
    // committed blocks was ever novel again, so nothing ever counted them.
    const { env, aggregator, backfiller, seam, client } = makeFixture([100, 110, 120], [100, 110, 120]);
    await env.explorer.meta.setNumber(META_REL_BLOCK, 150);
    await env.explorer.meta.setNumber(META_EXPLORER_LAST_BLOCK, 150);
    let receiptUnavailable = true;
    const fetchReceipt = client.getTransactionReceipt.bind(client);
    vi.spyOn(client, "getTransactionReceipt").mockImplementation(async (hash: string) =>
      receiptUnavailable && hash === "0xt110" ? null : fetchReceipt(hash),
    );

    await seam.runOne(WALLET_A);
    // Blocks 100 and 120 landed and were counted before the job reported 110.
    expect(await txCountAtoB(env)).toBe(2);
    expect((await env.explorer.addresses.get(WALLET_A))?.sentCount).toBe(2);
    const failed = await backfiller.getStatus(WALLET_A);
    expect(failed.status).toBe("failed");
    expect(failed.error).toContain("Block 110");

    // The RPC recovers and the address is opened again: only block 110 is new.
    receiptUnavailable = false;
    await seam.runOne(WALLET_A);
    expect(await txCountAtoB(env)).toBe(3);
    expect((await env.explorer.addresses.get(WALLET_A))?.sentCount).toBe(3);
    expect((await backfiller.getStatus(WALLET_A)).status).toBe("complete");
    expect(await aggregator.runOnce()).toBe(0);
    expect(await txCountAtoB(env)).toBe(3);
  });

  it("stops taking new blocks once it has seen a failure per worker, as in an RPC outage", async () => {
    const { env, backfiller, seam, client } = makeFixture([100, 110, 120, 130], [100, 110, 120, 130]);
    const requested: number[] = [];
    vi.spyOn(client, "getBlockWithTransactions").mockImplementation(async (n: number) => {
      requested.push(n);
      throw new Error("RPC unavailable");
    });

    await seam.runOne(WALLET_A);
    // Two workers: the first two blocks fail, and at most one more starts
    // before the job sees both failures; the last block is never requested.
    expect(requested).not.toContain(130);
    expect((await backfiller.getStatus(WALLET_A)).status).toBe("failed");
    expect(await env.explorer.blocks.count()).toBe(0);
  });
});

describe("AddressBackfiller — shutdown", () => {
  beforeEach(() => {
    // Only the timers: the worker's 1.5 s first sleep is skipped by hand.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("stop() takes no new blocks, counts the committed ones and re-queues the address before it resolves", async () => {
    // Before, the job ran on into the closing pools and its status stayed
    // "running" until the address page was opened again an hour later.
    const { env, indexer, aggregator, backfiller, seam, client } = makeFixture(
      [100, 110, 120, 130],
      [100, 110, 120, 130],
    );
    await env.explorer.meta.setNumber(META_REL_BLOCK, 150); // the sweep passed all four while they were absent
    await env.explorer.meta.setNumber(META_EXPLORER_LAST_BLOCK, 150);
    const requested: number[] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let bothHeld!: () => void;
    const inFlight = new Promise<void>((resolve) => (bothHeld = resolve));
    const fetchBlock = client.getBlockWithTransactions.bind(client);
    vi.spyOn(client, "getBlockWithTransactions").mockImplementation(async (n: number) => {
      requested.push(n);
      if (requested.length === 2) bothHeld(); // one block per worker in flight
      await held;
      return fetchBlock(n);
    });

    await backfiller.enqueue(WALLET_A);
    await backfiller.start();
    await vi.advanceTimersByTimeAsync(1_500);
    await inFlight;

    let stopped = false;
    const stopping = backfiller.stop().then(() => (stopped = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(false); // waits for the blocks in flight
    release();
    await stopping;

    expect([...requested].sort((x, y) => x - y)).toEqual([100, 110]); // 120 and 130 never started
    expect(await env.explorer.blocks.count()).toBe(2);
    expect(await txCountAtoB(env)).toBe(2); // the committed blocks are counted now: never novel again
    expect(await backfiller.getStatus(WALLET_A)).toMatchObject({ status: "pending", blocksDone: 2, blocksTotal: 4 });
    expect(JSON.parse((await env.explorer.meta.get(META_ADDR_BACKFILL_QUEUE)) ?? "[]")).toEqual([WALLET_A]);

    // The next boot finishes the job; every block's edges are counted once.
    vi.useRealTimers();
    const next = new AddressBackfiller(indexer, aggregator, env.explorer.meta, client, BACKFILL_CONFIG, env.logger);
    (next as unknown as BackfillerSeam).blockscout = seam.blockscout;
    await (next as unknown as BackfillerSeam).runOne(WALLET_A);
    expect(await env.explorer.blocks.count()).toBe(4);
    expect(await txCountAtoB(env)).toBe(4);
    expect((await next.getStatus(WALLET_A)).status).toBe("complete");
  });
});

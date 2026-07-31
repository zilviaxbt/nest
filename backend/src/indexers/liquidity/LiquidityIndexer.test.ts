import { describe, expect, it } from "vitest";

import type { DecodedEvent, Pair } from "../../types";
import { LiquidityIndexer } from "./LiquidityIndexer";

/**
 * Regression cover for the coalesced Sync flush.
 *
 * The per-event path issued one UPDATE per Sync, dispatched at concurrency 16 in
 * COMPLETION order. The repository guard (`block >= last_block`) admits ties, so
 * two Syncs from the same block could commit in either order and leave a hot
 * pair's persisted reserves at a MID-BLOCK state. These cases pin the fix: the
 * buffer keeps the chain-latest state per pair by (block, logIndex) regardless
 * of arrival order, and flush issues exactly one UPDATE per touched pair.
 */

const PAIR_A = "0xaaaa000000000000000000000000000000000000";
const PAIR_B = "0xbbbb000000000000000000000000000000000000";

interface ReserveWrite {
  address: string;
  reserve0: string;
  reserve1: string;
  block: number;
  ts: number;
}

function pairFor(address: string): Pair {
  return {
    address,
    token0: "0x1111000000000000000000000000000000000000",
    token1: "0x2222000000000000000000000000000000000000",
    factory: "0xfac0000000000000000000000000000000000000",
    createdBlock: 1,
    reserve0: "0",
    reserve1: "0",
    version: "v2",
    sqrtPriceX96: null,
    feeTier: 3000,
    lastBlock: 1,
    lastTs: 1_700_000_000,
  };
}

/** An indexer over fakes, capturing every reserve UPDATE the repo would run. */
function harness(opts?: { knownPairs?: Set<string> }) {
  const writes: ReserveWrite[] = [];
  const noop = () => {};
  const indexer = new LiquidityIndexer(
    {
      ensure: async (address: string) =>
        opts?.knownPairs && !opts.knownPairs.has(address) ? undefined : pairFor(address),
    } as never,
    {
      updateReserves: async (
        address: string,
        reserve0: string,
        reserve1: string,
        block: number,
        ts: number,
      ) => {
        writes.push({ address, reserve0, reserve1, block, ts });
      },
    } as never,
    { child: () => ({ info: noop, warn: noop, error: noop, debug: noop }) } as never,
  );
  return { writes, indexer };
}

function sync(contract: string, block: number, logIndex: number, r0: string, r1: string): DecodedEvent {
  return {
    abi: "UniswapV2Pair",
    event: "Sync",
    contract,
    block,
    ts: 1_700_000_000 + block,
    txHash: "0xtx",
    logIndex,
    args: { reserve0: r0, reserve1: r1 },
  } as unknown as DecodedEvent;
}

describe("LiquidityIndexer coalesced Sync flush", () => {
  it("folds N same-pair Syncs into one UPDATE carrying the chain-latest state", async () => {
    const { writes, indexer } = harness();
    // Completion order: chain-last first, a same-block logIndex tie-break in the
    // middle, chain-first last — the exact scramble concurrency-16 produces.
    await indexer.handleEvent(sync(PAIR_A, 102, 7, "700", "70"));
    await indexer.handleEvent(sync(PAIR_A, 102, 0, "900", "90"));
    await indexer.handleEvent(sync(PAIR_A, 101, 3, "300", "30"));
    await indexer.flush();

    expect(writes).toHaveLength(1);
    // Block 102 logIndex 7 — chain-latest, even though it ARRIVED first.
    expect(writes[0]).toEqual({
      address: PAIR_A,
      reserve0: "700",
      reserve1: "70",
      block: 102,
      ts: 1_700_000_000 + 102,
    });
  });

  it("writes each touched pair once, with its own latest state", async () => {
    const { writes, indexer } = harness();
    await indexer.handleEvent(sync(PAIR_B, 100, 0, "5", "50"));
    await indexer.handleEvent(sync(PAIR_A, 101, 2, "2", "20"));
    await indexer.handleEvent(sync(PAIR_B, 101, 4, "6", "60"));
    await indexer.flush();

    expect(writes).toHaveLength(2);
    const byPair = new Map(writes.map((w) => [w.address, w]));
    expect(byPair.get(PAIR_A)?.reserve0).toBe("2");
    expect(byPair.get(PAIR_B)?.reserve0).toBe("6");
    expect(byPair.get(PAIR_B)?.block).toBe(101);
  });

  it("clears the buffer on flush so a later empty flush writes nothing", async () => {
    const { writes, indexer } = harness();
    await indexer.handleEvent(sync(PAIR_A, 100, 0, "1", "10"));
    await indexer.flush();
    await indexer.flush();
    expect(writes).toHaveLength(1);
  });

  it("keeps Mint/Burn as discovery-only — no reserve write", async () => {
    const { writes, indexer } = harness();
    await indexer.handleEvent({ ...sync(PAIR_A, 100, 0, "1", "10"), event: "Mint", args: {} });
    await indexer.handleEvent({ ...sync(PAIR_A, 100, 1, "1", "10"), event: "Burn", args: {} });
    await indexer.flush();
    expect(writes).toHaveLength(0);
  });

  it("buffers nothing for contracts that do not resolve to a pair", async () => {
    const { writes, indexer } = harness({ knownPairs: new Set([PAIR_B]) });
    await indexer.handleEvent(sync(PAIR_A, 100, 0, "1", "10"));
    await indexer.flush();
    expect(writes).toHaveLength(0);
  });

  it("flushes on stop so shutdown never drops buffered state", async () => {
    const { writes, indexer } = harness();
    await indexer.handleEvent(sync(PAIR_A, 100, 0, "1", "10"));
    await indexer.stop();
    expect(writes).toHaveLength(1);
  });
});

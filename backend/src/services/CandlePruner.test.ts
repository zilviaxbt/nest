import { describe, expect, it, vi } from "vitest";

import { FINE_CANDLE_INTERVALS } from "../database/repositories/CandleRepository";
import type { ICandleRepository } from "../interfaces";
import { NoopLogger } from "../test/kit";
import { CandlePruner } from "./CandlePruner";

/**
 * The prune must drain in bounded chunks (the one-shot DELETE held a single
 * unbounded transaction over a full-table scan) and must only ever touch the
 * fine intervals — coarse candles are the permanent chart history.
 */

/** Access the private prune/running without starting the real timers. */
function runnable(pruner: CandlePruner) {
  return pruner as unknown as { running: boolean; prune(): Promise<void> };
}

describe("CandlePruner", () => {
  it("drains the backlog in bounded chunks restricted to fine intervals", async () => {
    const calls: Array<{ limit: number; intervals?: readonly number[] }> = [];
    const results = [20_000, 20_000, 5];
    const candles = {
      pruneOlderThanChunk: async (_cutoff: number, limit: number, intervals?: readonly number[]) => {
        calls.push({ limit, intervals });
        return results.shift() ?? 0;
      },
    } as unknown as ICandleRepository;

    const pruner = new CandlePruner(candles, 7, new NoopLogger());
    runnable(pruner).running = true;
    await runnable(pruner).prune();

    // Loops until a short chunk signals the backlog is drained.
    expect(calls).toHaveLength(3);
    expect(calls.every((c) => c.limit === 20_000)).toBe(true);
    // Coarse intervals (1h/4h/1d) are never pruned — retention is fine-only.
    expect(calls.every((c) => c.intervals === FINE_CANDLE_INTERVALS)).toBe(true);
  });

  it("does nothing when fine retention is disabled", async () => {
    const chunk = vi.fn(async () => 0);
    const candles = { pruneOlderThanChunk: chunk } as unknown as ICandleRepository;

    const pruner = new CandlePruner(candles, 0, new NoopLogger());
    await pruner.start(); // disabled — never flips `running`
    await runnable(pruner).prune();

    expect(chunk).not.toHaveBeenCalled();
  });
});

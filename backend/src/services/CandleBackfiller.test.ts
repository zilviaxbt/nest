import { describe, expect, it } from "vitest";

import { PERSISTED_CANDLE_INTERVALS } from "../database/repositories/CandleRepository";
import { NoopLogger } from "../test/kit";
import { CandleBackfiller } from "./CandleBackfiller";

/**
 * The backfill walk is checkpointed (CURSOR_KEY) so a process restart resumes
 * after the last completed pair instead of re-walking from pair zero — on a
 * 200k-pair set the restart-from-zero behavior made the completion flag
 * unreachable in practice, which kept the swap pruner deferred forever.
 */

const META_KEY = "candlesBackfilledFromSwapsV2";
const CURSOR_KEY = "candleBackfillCursorV2";

function bucketRow(time = 0) {
  return {
    time,
    open: 1,
    high: 1,
    low: 1,
    close: 1,
    volume: 1,
    openBlock: 1,
    openLogIndex: 0,
    closeBlock: 1,
    closeLogIndex: 0,
  };
}

function harness(pairs: string[], preset: Record<string, string> = {}) {
  const meta = new Map<string, string>(Object.entries(preset));
  const walked: string[] = [];
  const swaps = {
    swapTimeBounds: async () => ({ minTs: 0, maxTs: 100 }),
    distinctPairs: async () => [...pairs],
    candles: async (pair: string) => {
      if (!walked.includes(pair)) walked.push(pair);
      return [bucketRow()];
    },
  } as never;
  const candles = { upsertMany: async () => undefined } as never;
  const metaRepo = {
    get: async (key: string) => meta.get(key),
    set: async (key: string, value: string) => {
      meta.set(key, value);
    },
  } as never;
  const backfiller = new CandleBackfiller(swaps, candles, metaRepo, new NoopLogger());
  return { backfiller, meta, walked };
}

async function settle(meta: Map<string, string>): Promise<void> {
  // start() fires run() without awaiting; the fakes resolve immediately, so a
  // few macrotask turns are enough for the pass to finish.
  for (let i = 0; i < 200 && meta.get(META_KEY) !== "1"; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

describe("CandleBackfiller live-lag gate", () => {
  it("holds the walk while lag is high and walks only after it recovers", async () => {
    // Deterministic: the fake chain head reports high lag for the first two
    // gate checks, then recovers. The event log proves ordering — no wall-
    // clock assertions (they flake under a loaded suite).
    const events: string[] = [];
    let headCalls = 0;
    const meta = new Map<string, string>([["lastProcessedBlock", "1000"]]);
    const swaps = {
      swapTimeBounds: async () => ({ minTs: 0, maxTs: 100 }),
      distinctPairs: async () => ["a", "b"],
      candles: async (pair: string) => {
        // one call per persisted interval — log each pair once
        if (events[events.length - 1] !== `walk:${pair}`) events.push(`walk:${pair}`);
        return [bucketRow()];
      },
    } as never;
    const metaRepo = {
      get: async (key: string) => meta.get(key),
      set: async (key: string, value: string) => {
        meta.set(key, value);
      },
      getNumber: async (key: string) => {
        const v = meta.get(key);
        return v === undefined ? undefined : Number(v);
      },
    } as never;
    const client = {
      getBlockNumber: async () => {
        headCalls += 1;
        const high = headCalls <= 2;
        events.push(high ? "gate:high" : "gate:low");
        return high ? 2000 : 1100; // lag 1000 → then 100
      },
    } as never;
    const backfiller = new CandleBackfiller(
      swaps,
      { upsertMany: async () => undefined } as never,
      metaRepo,
      new NoopLogger(),
      undefined,
      client,
      1, // gate re-check sleep — irrelevant to the ordering assertions
    );
    await backfiller.start();
    for (let i = 0; i < 2000 && meta.get(META_KEY) !== "1"; i++) {
      await new Promise((resolve) => setTimeout(resolve, 2));
    }

    // Both high-lag checks strictly precede any walking; walking begins only
    // after the gate sees recovered lag.
    expect(events.slice(0, 3)).toEqual(["gate:high", "gate:high", "gate:low"]);
    expect(events.filter((e) => e.startsWith("walk:"))).toEqual(["walk:a", "walk:b"]);
    expect(meta.get(META_KEY)).toBe("1");
  });
});

describe("CandleBackfiller checkpointing", () => {
  it("walks every pair in sorted order and lands both flags", async () => {
    const { backfiller, meta, walked } = harness(["b", "c", "a"]);
    await backfiller.start();
    await settle(meta);

    expect(walked).toEqual(["a", "b", "c"]);
    expect(meta.get(META_KEY)).toBe("1");
    // Cleared on completion so a forced rebuild (operator deletes META_KEY)
    // re-walks from zero instead of silently no-oping off a stale checkpoint.
    expect(meta.get(CURSOR_KEY)).toBe("");
  });

  it("resumes strictly after the checkpoint instead of re-walking from zero", async () => {
    const { backfiller, meta, walked } = harness(["b", "c", "a"], { [CURSOR_KEY]: "a" });
    await backfiller.start();
    await settle(meta);

    expect(walked).toEqual(["b", "c"]);
    expect(meta.get(META_KEY)).toBe("1");
  });

  it("a checkpoint at (or past) the last pair completes without walking anything", async () => {
    const { backfiller, meta, walked } = harness(["a", "b"], { [CURSOR_KEY]: "b" });
    await backfiller.start();
    await settle(meta);

    expect(walked).toEqual([]);
    expect(meta.get(META_KEY)).toBe("1");
  });

  it("skips the whole pass when the completion flag is already set", async () => {
    const { backfiller, walked } = harness(["a"], { [META_KEY]: "1" });
    await backfiller.start();
    await new Promise((resolve) => setImmediate(resolve));

    expect(walked).toEqual([]);
  });
});

describe("CandleBackfiller complete-bucket filter", () => {
  it("upserts only complete buckets — the bucket straddling maxTs never reaches the repo", async () => {
    // The bucket containing bounds.maxTs still belongs to the LIVE rollup: on
    // a multi-hour walk it has folded in swaps newer than this run's snapshot,
    // and the authoritative replace would erase them permanently. maxTs is
    // deliberately mid-bucket for every persisted interval, so the fake serves
    // one complete and one straddling bucket per interval and the filter has
    // something real to reject at every tier.
    const MAX_TS = 172_900; // past two days, so even the 1d interval has a complete bucket
    const meta = new Map<string, string>();
    const upserted: Array<{ pair: string; intervalSec: number; time: number }> = [];
    const straddleTime = (intervalSec: number) => Math.floor(MAX_TS / intervalSec) * intervalSec;
    const swaps = {
      swapTimeBounds: async () => ({ minTs: 0, maxTs: MAX_TS }),
      distinctPairs: async () => ["a"],
      candles: async (_pair: string, intervalSec: number) => [
        bucketRow(straddleTime(intervalSec) - intervalSec),
        bucketRow(straddleTime(intervalSec)),
      ],
    } as never;
    const candles = {
      upsertMany: async (rows: Array<{ pair: string; intervalSec: number; time: number }>) => {
        upserted.push(...rows);
      },
    } as never;
    const metaRepo = {
      get: async (key: string) => meta.get(key),
      set: async (key: string, value: string) => {
        meta.set(key, value);
      },
    } as never;
    const backfiller = new CandleBackfiller(swaps, candles, metaRepo, new NoopLogger());
    await backfiller.start();
    await settle(meta);

    expect(meta.get(META_KEY)).toBe("1");
    // Exactly one write per interval: the complete bucket, never the straddler.
    expect(upserted).toHaveLength(PERSISTED_CANDLE_INTERVALS.length);
    for (const intervalSec of PERSISTED_CANDLE_INTERVALS) {
      const written = upserted.filter((r) => r.intervalSec === intervalSec).map((r) => r.time);
      expect(written).toEqual([straddleTime(intervalSec) - intervalSec]);
    }
    // The upsert spread stamps the pair onto every written row.
    expect(upserted.every((r) => r.pair === "a")).toBe(true);
  });
});

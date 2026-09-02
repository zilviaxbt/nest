import { describe, expect, it } from "vitest";

import type { IngestGap } from "../interfaces";
import { META_DEX_LAST_BLOCK } from "../indexer/dexLivePriority";
import type { AppConfig } from "../types";
import { GapReplayer, MAX_CHUNK_ATTEMPTS } from "./GapReplayer";

/**
 * GapReplayer is what makes LogPoller's skip-ahead lossless: it drains the
 * recorded ranges through the shared ingestion pipeline. These pin the
 * mechanics that make that safe and cheap — chunking at the configured log
 * chunk size, per-chunk (not per-block) lag gating, per-chunk persisted
 * progress with delete-on-completion, and chunk retry that never advances the
 * ledger past work that did not happen.
 */

const CHUNK = 100;

/** In-memory stand-in honoring the repository's (from_block, to_block) keying. */
function gapStore(initial: IngestGap[]) {
  type Row = IngestGap & { status: "pending" | "parked" };
  const rows: Row[] = initial.map((g) => ({ ...g, status: "pending" }));
  const advances: Array<[number, number, number]> = [];
  const deletes: Array<[number, number]> = [];
  const parks: Array<[number, number]> = [];
  return {
    rows,
    advances,
    deletes,
    parks,
    repo: {
      record: async (gap: IngestGap) => {
        if (!rows.some((r) => r.fromBlock === gap.fromBlock && r.toBlock === gap.toBlock)) {
          rows.push({ ...gap, status: "pending" });
        }
      },
      // Parked rows drop out of list() — the repository contract the drain
      // loop relies on to move past a poisoned range.
      list: async () =>
        rows
          .filter((r) => r.status === "pending")
          .map((r): IngestGap => ({ fromBlock: r.fromBlock, toBlock: r.toBlock, createdTs: r.createdTs }))
          .sort((a, b) => a.fromBlock - b.fromBlock || a.toBlock - b.toBlock),
      advance: async (from: number, to: number, newFrom: number) => {
        advances.push([from, to, newFrom]);
        const row = rows.find((r) => r.fromBlock === from && r.toBlock === to);
        if (row) row.fromBlock = newFrom;
      },
      delete: async (from: number, to: number) => {
        deletes.push([from, to]);
        const i = rows.findIndex((r) => r.fromBlock === from && r.toBlock === to);
        if (i >= 0) rows.splice(i, 1);
      },
      park: async (from: number, to: number) => {
        parks.push([from, to]);
        const row = rows.find((r) => r.fromBlock === from && r.toBlock === to);
        if (row) row.status = "parked";
      },
      count: async () => rows.length,
      summary: async () => {
        const pending = rows.filter((r) => r.status === "pending");
        return {
          pending: pending.length,
          parked: rows.length - pending.length,
          pendingBlocks: pending.reduce((a, r) => a + (r.toBlock - r.fromBlock + 1), 0),
          oldestPendingFrom: pending.length
            ? Math.min(...pending.map((r) => r.fromBlock))
            : null,
        };
      },
    },
  };
}

function harness(opts: {
  gaps: IngestGap[];
  /** Chunk start blocks whose FIRST attempt should throw. */
  failOnce?: Set<number>;
  /** Chunk start block → how many attempts should throw before succeeding. */
  failTimes?: Map<number, number>;
  /** Chunk start blocks that throw on EVERY attempt (the poison-range case). */
  failAlways?: Set<number>;
  /** Live lag reported to the gate; drops to 0 after `lagClearsAfter` polls. */
  lag?: number;
  lagClearsAfter?: number;
  /**
   * Scripted explorer-gate verdicts, consumed one per chunk (absent field =
   * no gate wired; exhausted array = allow). A false verdict stops the
   * replayer before returning — mirroring the real gate, which returns false
   * ONLY when isRunning() went false mid-wait.
   */
  explorerAllows?: boolean[];
}) {
  const store = gapStore(opts.gaps);
  const ranges: Array<[number, number]> = [];
  const failed = new Set<number>();
  const attemptsByFrom = new Map<number, number>();
  let headCalls = 0;
  let explorerGateCalls = 0;

  const replayer = new GapReplayer(
    store.repo,
    {
      ingestRange: async (from: number, to: number) => {
        const attempt = (attemptsByFrom.get(from) ?? 0) + 1;
        attemptsByFrom.set(from, attempt);
        if (opts.failAlways?.has(from)) throw new Error("node cannot serve this range");
        if (opts.failTimes && attempt <= (opts.failTimes.get(from) ?? 0)) {
          throw new Error("getLogs blew up");
        }
        if (opts.failOnce?.has(from) && !failed.has(from)) {
          failed.add(from);
          throw new Error("getLogs blew up");
        }
        ranges.push([from, to]);
      },
    },
    {
      getBlockNumber: async () => {
        headCalls++;
        const lagged =
          opts.lagClearsAfter !== undefined && headCalls > opts.lagClearsAfter ? 0 : (opts.lag ?? 0);
        return 1_000 + lagged;
      },
    } as never,
    { getNumber: (key: string) => (key === META_DEX_LAST_BLOCK ? 1_000 : undefined) } as never,
    { indexer: { logChunkSize: CHUNK * 8, gapReplayChunkSize: CHUNK, pollIntervalMs: 5 } } as AppConfig,
    { child: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }) } as never,
    undefined,
    opts.explorerAllows === undefined
      ? undefined
      : {
          waitWhileBehind: async () => {
            explorerGateCalls++;
            const allow =
              opts.explorerAllows!.length === 0 ? true : opts.explorerAllows!.shift()!;
            if (!allow) await replayer.stop();
            return allow;
          },
        },
  );

  return {
    store,
    ranges,
    attemptsByFrom,
    get headCalls() {
      return headCalls;
    },
    get explorerGateCalls() {
      return explorerGateCalls;
    },
    run: () => replayer.runOnce(),
  };
}

const gap = (fromBlock: number, toBlock: number): IngestGap => ({
  fromBlock,
  toBlock,
  createdTs: 1_700_000_000,
});

describe("GapReplayer", () => {
  it("drains a gap through the ingestion path in log-chunk windows and deletes it", async () => {
    const h = harness({ gaps: [gap(1_000, 1_349)] });
    await h.run();

    expect(h.ranges).toEqual([
      [1_000, 1_099],
      [1_100, 1_199],
      [1_200, 1_299],
      [1_300, 1_349],
    ]);
    // Progress persisted after every non-final chunk (row re-keyed each time),
    // then delete-on-completion — restarts owe nothing for a drained range.
    expect(h.store.advances).toEqual([
      [1_000, 1_349, 1_100],
      [1_100, 1_349, 1_200],
      [1_200, 1_349, 1_300],
    ]);
    expect(h.store.deletes).toEqual([[1_300, 1_349]]);
    expect(h.store.rows).toEqual([]);
  });

  it("consults the live-lag gate once per chunk, not once per block", async () => {
    // The gate calls getBlockNumber(); a per-block check would spend an RPC
    // round trip asking permission for every block of a 350-block replay.
    const h = harness({ gaps: [gap(1_000, 1_349)] });
    await h.run();

    expect(h.ranges).toHaveLength(4);
    expect(h.headCalls).toBe(4);
  });

  it("consults the explorer-lag gate once per chunk, alongside the DEX gate", async () => {
    // The cross-pipeline gate (2026-08-31): replay writes starved the EXPLORER
    // process's catch-up on the shared disk. Same cadence rule as the DEX
    // gate — per chunk, not per block; the gate's own 15s cache keeps the
    // repeated consultations nearly free.
    const h = harness({ gaps: [gap(1_000, 1_349)], explorerAllows: [] });
    await h.run();

    expect(h.ranges).toHaveLength(4);
    expect(h.explorerGateCalls).toBe(4);
  });

  it("stops draining when the explorer gate reports a stop, leaving the range owed", async () => {
    const h = harness({ gaps: [gap(1_000, 1_349)], explorerAllows: [true, false] });
    await h.run();

    // Chunk 1 ingested; the stop landed before chunk 2. The row's advanced
    // lower bound keeps the remainder owed for the next process.
    expect(h.ranges).toEqual([[1_000, 1_099]]);
    expect(h.store.advances).toEqual([[1_000, 1_349, 1_100]]);
    expect(h.store.rows).toHaveLength(1);
  });

  it("still yields inside a gap SMALLER than the live log chunk", async () => {
    // The 2026-08-24 stall. drain() used logChunkSize, so a gap shorter than
    // one live chunk took min(chunk, gapSize) = the WHOLE gap: one gate check,
    // then a single ingestRange with no yield point anywhere inside it. That
    // call ran 35 minutes at 101% CPU and, Node being single-threaded, the
    // poller never ran — the DEX tail served 0 blocks/min for 31 minutes and
    // fell 9,070 behind. The skip-ahead valve could not save it; that valve
    // lives inside the loop that was not executing.
    //
    // 350 blocks is far under the harness's logChunkSize (CHUNK * 8 = 800) and
    // is the shape of 25 of the 41 gaps pending on the box. It must split.
    const h = harness({ gaps: [gap(1_000, 1_349)] });
    await h.run();

    expect(h.ranges.length).toBeGreaterThan(1);
    // One gate check per chunk — several chances for the live tail to breathe.
    expect(h.headCalls).toBe(h.ranges.length);
    // And no single call may swallow the whole range.
    for (const [from, to] of h.ranges) {
      expect(to - from + 1).toBeLessThan(1_349 - 1_000 + 1);
    }
  });

  it("waits for live lag to clear before ingesting a chunk", async () => {
    // Two polls above the yield threshold, then clear: the replay must survive
    // the pause and still drain everything.
    const h = harness({ gaps: [gap(1_000, 1_049)] });
    const hLagged = harness({ gaps: [gap(1_000, 1_049)], lag: 900, lagClearsAfter: 2 });
    await h.run();
    await hLagged.run();

    expect(hLagged.ranges).toEqual([[1_000, 1_049]]);
    // Extra polls happened only while gated.
    expect(hLagged.headCalls).toBeGreaterThan(h.headCalls);
    expect(hLagged.store.rows).toEqual([]);
  });

  it("resumes a partially-drained gap from its advanced lower bound", async () => {
    // As after a mid-gap restart: the row's from_block was already advanced.
    const h = harness({ gaps: [gap(1_200, 1_349)] });
    await h.run();

    expect(h.ranges).toEqual([
      [1_200, 1_299],
      [1_300, 1_349],
    ]);
  });

  it("retries a failed chunk without advancing the ledger past it", async () => {
    const h = harness({ gaps: [gap(1_000, 1_199)], failOnce: new Set([1_100]) });
    await h.run();

    // The failed chunk was re-ingested, not skipped; no advance recorded for
    // the attempt that threw.
    expect(h.ranges).toEqual([
      [1_000, 1_099],
      [1_100, 1_199],
    ]);
    expect(h.store.advances).toEqual([[1_000, 1_199, 1_100]]);
    expect(h.store.rows).toEqual([]);
  });

  it("drains multiple gaps lowest range first", async () => {
    const h = harness({ gaps: [gap(2_000, 2_049), gap(500, 549)] });
    await h.run();

    expect(h.ranges).toEqual([
      [500, 549],
      [2_000, 2_049],
    ]);
    expect(h.store.rows).toEqual([]);
  });

  it("does nothing when no gaps are pending", async () => {
    const h = harness({ gaps: [] });
    await h.run();

    expect(h.ranges).toEqual([]);
    expect(h.headCalls).toBe(0);
  });

  it("parks a poison gap after the attempt cap and still drains the gap behind it", async () => {
    // A range the node can never serve must not wedge the drain loop forever —
    // before the cap, runOnce retried the same chunk until process death and
    // every gap behind it silently stopped replaying.
    const h = harness({
      gaps: [gap(1_000, 1_099), gap(2_000, 2_049)],
      failAlways: new Set([1_000]),
    });
    await h.run();

    expect(h.attemptsByFrom.get(1_000)).toBe(MAX_CHUNK_ATTEMPTS);
    expect(h.store.parks).toEqual([[1_000, 1_099]]);
    // The row survives (the range is still owed — parking is a sideline, not a
    // delete) but drops out of the pending drain.
    expect(h.store.rows).toEqual([
      { fromBlock: 1_000, toBlock: 1_099, createdTs: 1_700_000_000, status: "parked" },
    ]);
    // The next gap drained normally.
    expect(h.ranges).toEqual([[2_000, 2_049]]);
    expect(h.store.deletes).toEqual([[2_000, 2_049]]);
  });

  it("parks a mid-gap poison chunk under the row's ADVANCED key", async () => {
    // advance() re-keys the row as chunks complete; parking must address the
    // moved key or it updates nothing and the gap keeps draining forever.
    const h = harness({ gaps: [gap(1_000, 1_199)], failAlways: new Set([1_100]) });
    await h.run();

    expect(h.ranges).toEqual([[1_000, 1_099]]);
    expect(h.store.advances).toEqual([[1_000, 1_199, 1_100]]);
    expect(h.store.parks).toEqual([[1_100, 1_199]]);
    expect(h.store.rows).toEqual([
      { fromBlock: 1_100, toBlock: 1_199, createdTs: 1_700_000_000, status: "parked" },
    ]);
  });

  it("does not park a chunk that recovers just under the cap", async () => {
    const h = harness({
      gaps: [gap(1_000, 1_049)],
      failTimes: new Map([[1_000, MAX_CHUNK_ATTEMPTS - 1]]),
    });
    await h.run();

    expect(h.store.parks).toEqual([]);
    expect(h.ranges).toEqual([[1_000, 1_049]]);
    expect(h.store.rows).toEqual([]);
  });
});

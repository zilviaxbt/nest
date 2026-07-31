import { describe, expect, it } from "vitest";

import type { IngestGap } from "../interfaces";
import { META_DEX_LAST_BLOCK } from "../indexer/dexLivePriority";
import type { AppConfig } from "../types";
import { GapReplayer } from "./GapReplayer";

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
  const rows: IngestGap[] = initial.map((g) => ({ ...g }));
  const advances: Array<[number, number, number]> = [];
  const deletes: Array<[number, number]> = [];
  return {
    rows,
    advances,
    deletes,
    repo: {
      record: async (gap: IngestGap) => {
        if (!rows.some((r) => r.fromBlock === gap.fromBlock && r.toBlock === gap.toBlock)) {
          rows.push({ ...gap });
        }
      },
      list: async () =>
        [...rows].sort((a, b) => a.fromBlock - b.fromBlock || a.toBlock - b.toBlock),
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
      count: async () => rows.length,
    },
  };
}

function harness(opts: {
  gaps: IngestGap[];
  /** Chunk start blocks whose FIRST attempt should throw. */
  failOnce?: Set<number>;
  /** Live lag reported to the gate; drops to 0 after `lagClearsAfter` polls. */
  lag?: number;
  lagClearsAfter?: number;
}) {
  const store = gapStore(opts.gaps);
  const ranges: Array<[number, number]> = [];
  const failed = new Set<number>();
  let headCalls = 0;

  const replayer = new GapReplayer(
    store.repo,
    {
      ingestRange: async (from: number, to: number) => {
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
    { indexer: { logChunkSize: CHUNK, pollIntervalMs: 5 } } as AppConfig,
    { child: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }) } as never,
  );

  return {
    store,
    ranges,
    get headCalls() {
      return headCalls;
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
});

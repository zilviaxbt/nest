import { beforeEach, describe, expect, it } from "vitest";

import type { BackfillUpdate, IBackfillTracker, ILogger, IngestGap } from "../interfaces";
import { META_DEX_LAST_BLOCK, resetLiveLagGateForTests } from "../indexer/dexLivePriority";
import type { ExplorerLagGateStatus } from "../indexer/explorerLagGate";
import type { ReplayStatusMetrics } from "../monitoring/types";
import { BeyondHeadError } from "../rpc/FailoverChainClient";
import { RecordingLogger } from "../test/kit";
import type { AppConfig } from "../types";
import { GapReplayer, MAX_CHUNK_ATTEMPTS, newestGap } from "./GapReplayer";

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
      listAll: async () => rows.map((r) => ({ ...r })),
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
        const parked = rows.filter((r) => r.status === "parked");
        const blocks = (rs: Row[]) => rs.reduce((a, r) => a + (r.toBlock - r.fromBlock + 1), 0);
        return {
          pending: pending.length,
          parked: parked.length,
          pendingBlocks: blocks(pending),
          parkedBlocks: blocks(parked),
          oldestPendingFrom: pending.length ? Math.min(...pending.map((r) => r.fromBlock)) : null,
          newestPendingTo: pending.length ? Math.max(...pending.map((r) => r.toBlock)) : null,
          drainableBlocks: blocks(pending),
          blockedBlocks: 0,
        };
      },
    },
  };
}

/** Tracker fake keeping the last update per task id. */
function trackerFake() {
  const updates = new Map<string, BackfillUpdate>();
  const completed = new Map<string, string | undefined>();
  const tracker: IBackfillTracker = {
    update: (id, update) => {
      updates.set(id, update);
    },
    start: () => {},
    complete: (id, detail) => {
      completed.set(id, detail);
    },
    skip: () => {},
    fail: () => {},
    markComplete: () => {},
    snapshot: () => [],
  };
  return { tracker, updates, completed };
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
  /** status() the explorer gate stub reports (absent = stub has no status()). */
  explorerStatus?: ExplorerLagGateStatus;
  tracker?: IBackfillTracker;
  /** Called at the top of every ingestRange (before any scripted failure). */
  onIngest?: (from: number, to: number) => void;
  /** Called on every head read the DEX gate makes. */
  onHead?: (call: number) => void;
  /** Error message thrown by failAlways chunks. */
  failMessage?: string;
  /** The DEX watermark, and the chain head before `lag` (default 1,000; setHead() moves the head alone). */
  head?: number;
  /**
   * Refuse a chunk reaching past the chain head with BeyondHeadError, as
   * FailoverChainClient does for any block the endpoint in use has not reached.
   */
  beyondHead?: boolean;
  /** Receives the replayer's log lines (silent when absent). */
  logger?: ILogger;
}) {
  const store = gapStore(opts.gaps);
  const head = opts.head ?? 1_000;
  let chainHead = head;
  const ranges: Array<[number, number]> = [];
  const failed = new Set<number>();
  const attemptsByFrom = new Map<number, number>();
  let headCalls = 0;
  let explorerGateCalls = 0;
  let ingestCalls = 0;
  let clock = 1_790_000_000_000;

  const replayer: GapReplayer = new GapReplayer(
    store.repo,
    {
      ingestRange: async (from: number, to: number) => {
        // A replayer that re-picks a refused range at once never yields to the
        // timers, so the test would hang instead of failing.
        if (++ingestCalls > 10_000) throw new Error("runaway replay loop");
        opts.onIngest?.(from, to);
        const attempt = (attemptsByFrom.get(from) ?? 0) + 1;
        attemptsByFrom.set(from, attempt);
        if (opts.beyondHead && to > chainHead) throw new BeyondHeadError("primary", to, chainHead);
        if (opts.failAlways?.has(from)) throw new Error(opts.failMessage ?? "node cannot serve this range");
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
        opts.onHead?.(headCalls);
        const lagged =
          opts.lagClearsAfter !== undefined && headCalls > opts.lagClearsAfter ? 0 : (opts.lag ?? 0);
        return chainHead + lagged;
      },
    } as never,
    { getNumber: (key: string) => (key === META_DEX_LAST_BLOCK ? head : undefined) } as never,
    { indexer: { logChunkSize: CHUNK * 8, gapReplayChunkSize: CHUNK, pollIntervalMs: 5 } } as AppConfig,
    opts.logger ?? ({ child: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }) } as never),
    opts.tracker,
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
          ...(opts.explorerStatus ? { status: () => opts.explorerStatus! } : {}),
        },
    () => clock,
  );

  return {
    store,
    ranges,
    attemptsByFrom,
    replayer,
    get headCalls() {
      return headCalls;
    },
    get explorerGateCalls() {
      return explorerGateCalls;
    },
    tick: (ms: number) => {
      clock += ms;
    },
    /** Move the chain head the client reports, leaving the DEX watermark where it is. */
    setHead: (block: number) => {
      chainHead = block;
    },
    get now() {
      return clock;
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

  it("drains multiple gaps newest range first (owner ruling 2026-10-07)", async () => {
    const h = harness({ gaps: [gap(500, 549), gap(2_000, 2_049), gap(1_000, 1_049)] });
    await h.run();

    expect(h.ranges).toEqual([
      [2_000, 2_049],
      [1_000, 1_049],
      [500, 549],
    ]);
    expect(h.store.rows).toEqual([]);
  });

  it("a newer gap recorded mid-pass is replayed before the older ranges still owed", async () => {
    // The live tail skips ahead (e.g. during a node crawl) while the replayer
    // is busy with an older range: once that range is done, the new one jumps
    // the queue ahead of everything older.
    let recorded = false;
    const h = harness({
      gaps: [gap(500, 549), gap(2_000, 2_049)],
      onIngest: (from) => {
        if (from === 2_000 && !recorded) {
          recorded = true;
          void h.store.repo.record(gap(9_000, 9_049));
        }
      },
    });
    await h.run();

    expect(h.ranges).toEqual([
      [2_000, 2_049],
      [9_000, 9_049],
      [500, 549],
    ]);
    expect(h.store.rows).toEqual([]);
  });

  it("sets a long range aside for a newer one recorded while it drains, then finishes it", async () => {
    // A skip-ahead lands while a long range is in hand (the pending
    // 71,826,487-76,866,217 range is about eight days of replay). The new range
    // used to wait for the whole of it, and the DeFi list's reserve gate counts
    // a skip still owed after two hours. Now the newer range goes first within
    // five chunks, and the long range resumes from its advanced key.
    let recorded = false;
    const h = harness({
      gaps: [gap(1_000, 1_999)],
      head: 10_000,
      onIngest: (from) => {
        if (from === 1_000 && !recorded) {
          recorded = true;
          void h.store.repo.record(gap(9_000, 9_049));
        }
      },
    });
    await h.run();

    expect(h.ranges).toEqual([
      [1_000, 1_099],
      [1_100, 1_199],
      [1_200, 1_299],
      [1_300, 1_399],
      [1_400, 1_499],
      [9_000, 9_049],
      [1_500, 1_599],
      [1_600, 1_699],
      [1_700, 1_799],
      [1_800, 1_899],
      [1_900, 1_999],
    ]);
    expect(h.store.advances).toContainEqual([1_400, 1_999, 1_500]);
    expect(h.store.deletes).toEqual([
      [9_000, 9_049],
      [1_900, 1_999],
    ]);
    expect(h.store.rows).toEqual([]);
  });

  it("keeps the range in hand when the newer one lies past the chain head, and leaves that one owed", async () => {
    // A lagging node the breaker went back to cannot serve the newer range yet
    // and refuses it, as the real client does. Once the range in hand is done
    // the newer one is refused at its first chunk and waits for the head.
    let recorded = false;
    const h = harness({
      gaps: [gap(1_000, 1_999)],
      head: 9_000,
      beyondHead: true,
      onIngest: (from) => {
        if (from === 1_000 && !recorded) {
          recorded = true;
          void h.store.repo.record(gap(9_000, 9_049));
        }
      },
    });
    await h.run();

    expect(h.ranges).toEqual(Array.from({ length: 10 }, (_, i) => [1_000 + i * 100, 1_099 + i * 100]));
    expect(h.store.parks).toEqual([]);
    expect(h.store.rows).toEqual([{ ...gap(9_000, 9_049), status: "pending" }]);

    // The next pass, with the head past it, replays it.
    h.setHead(9_100);
    await h.run();
    expect(h.ranges.at(-1)).toEqual([9_000, 9_049]);
    expect(h.store.rows).toEqual([]);
  });

  it("never parks a range past the chain head, and drains the older ranges meanwhile", async () => {
    // The breaker went back to a node at 9,000 while the fallback was failing.
    // The live tail had skipped ahead on the fallback, so the newest range ends
    // past that node's head, and so does the watermark (9,400), which the
    // live-lag gate reads as no lag at all. The newest range is picked first and
    // refused at its first chunk. Counted as a failure, ten refusals parked it,
    // and the DeFi list's reserve gate counts a parked range at once and until
    // an operator re-queues it.
    const h = harness({ gaps: [gap(1_000, 1_199), gap(9_000, 9_049)], head: 9_400, beyondHead: true });
    h.setHead(9_000);
    await h.run();

    expect(h.store.parks).toEqual([]);
    expect(h.attemptsByFrom.get(9_000)).toBe(1);
    expect(h.ranges).toEqual([
      [1_000, 1_099],
      [1_100, 1_199],
    ]);
    expect(h.store.rows).toEqual([{ ...gap(9_000, 9_049), status: "pending" }]);

    h.setHead(9_450);
    await h.run();
    expect(h.ranges.at(-1)).toEqual([9_000, 9_049]);
    expect(h.store.rows).toEqual([]);
  });

  it("sets a range aside when the head falls behind it mid-drain, and parks none of it", async () => {
    // Reachable when it was picked, then the breaker goes back to a node short
    // of the rest. Counted as failures, the refused chunk was carved out and
    // parked, and then the range's tail.
    let fell = false;
    const h = harness({
      gaps: [gap(1_000, 1_299)],
      head: 2_000,
      beyondHead: true,
      onIngest: (from) => {
        if (from === 1_100 && !fell) {
          fell = true;
          h.setHead(1_050);
        }
      },
    });
    await h.run();

    expect(h.ranges).toEqual([[1_000, 1_099]]);
    expect(h.store.parks).toEqual([]);
    expect(h.store.rows).toEqual([{ ...gap(1_100, 1_299), status: "pending" }]);

    h.setHead(2_000);
    await h.run();
    expect(h.ranges).toEqual([
      [1_000, 1_099],
      [1_100, 1_199],
      [1_200, 1_299],
    ]);
    expect(h.store.rows).toEqual([]);
  });

  it("goes back to a range set aside this pass as soon as the head reaches it", async () => {
    // The newest range is refused, so the long one drains; once the head passes
    // the newer one, the five-chunk check hands it the turn within the pass.
    const h = harness({
      gaps: [gap(1_000, 1_999), gap(9_000, 9_049)],
      head: 9_400,
      beyondHead: true,
      onIngest: (from) => {
        if (from === 1_200) h.setHead(9_450);
      },
    });
    h.setHead(9_000);
    await h.run();

    expect(h.ranges).toEqual([
      [1_000, 1_099],
      [1_100, 1_199],
      [1_200, 1_299],
      [1_300, 1_399],
      [1_400, 1_499],
      [9_000, 9_049],
      [1_500, 1_599],
      [1_600, 1_699],
      [1_700, 1_799],
      [1_800, 1_899],
      [1_900, 1_999],
    ]);
    expect(h.store.parks).toEqual([]);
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

describe("GapReplayer gap-backlog task", () => {
  it("publishes no progress fraction and no session baseline (the ledger owns rate and ETA)", async () => {
    // 2026-09-30: a per-process baseline showed 0.06% and a 29-day ETA thirty
    // minutes after a deploy — both artefacts of when the process booted.
    const t = trackerFake();
    let seen: BackfillUpdate | undefined;
    const h = harness({
      gaps: [gap(1_000, 1_349)],
      tracker: t.tracker,
      onIngest: () => {
        seen ??= t.updates.get("gap-backlog");
      },
    });
    await h.run();
    expect(seen).toEqual({
      status: "running",
      progressPercent: null,
      current: null,
      total: null,
      detail: "1 ranges · 350 blocks owed",
    });
    // Drained: the task completes as before.
    expect(t.completed.get("gap-backlog")).toBe("backlog clear");
  });
});

describe("GapReplayer.status()", () => {
  beforeEach(() => {
    resetLiveLagGateForTests();
  });

  it("starts empty, with the gate thresholds attached", () => {
    const h = harness({ gaps: [] });
    const s = h.replayer.status();
    expect(s).toEqual<ReplayStatusMetrics>({
      startedAt: h.now,
      activeRange: null,
      chunkFrom: null,
      chunkSize: CHUNK,
      lastChunkAt: null,
      chunksPerMin: 0,
      gate: {
        dex: "pass",
        dexLag: null,
        dexYield: 500,
        dexResume: 350,
        explorer: null,
        explorerLag: null,
        explorerYield: 2_000,
        explorerResume: 500,
        waitingOn: null,
        waitingSince: null,
        at: null,
      },
      lastParkAt: null,
      lastParkReason: null,
      backlog: null,
    });
  });

  it("is safe to hand over unbound as a thunk", () => {
    const h = harness({ gaps: [] });
    const thunk = h.replayer.status;
    expect(thunk().chunkSize).toBe(CHUNK);
  });

  it("shows the range and chunk in hand while ingesting, re-keyed as the row advances", async () => {
    const seen: Array<Pick<ReplayStatusMetrics, "activeRange" | "chunkFrom">> = [];
    const h = harness({
      gaps: [gap(1_000, 1_249)],
      onIngest: () => {
        const s = h.replayer.status();
        seen.push({ activeRange: s.activeRange, chunkFrom: s.chunkFrom });
      },
    });
    await h.run();
    expect(seen).toEqual([
      { activeRange: { from: 1_000, to: 1_249 }, chunkFrom: 1_000 },
      { activeRange: { from: 1_100, to: 1_249 }, chunkFrom: 1_100 },
      { activeRange: { from: 1_200, to: 1_249 }, chunkFrom: 1_200 },
    ]);
    // Drained: nothing in hand any more.
    const after = h.replayer.status();
    expect(after.activeRange).toBeNull();
    expect(after.chunkFrom).toBeNull();
  });

  it("stamps chunk commits and measures chunks/min over a 5-minute window", async () => {
    const h = harness({ gaps: [gap(1_000, 1_349)] });
    await h.run();
    let s = h.replayer.status();
    expect(s.lastChunkAt).toBe(h.now);
    expect(s.chunksPerMin).toBeCloseTo(4 / 5, 10);

    // Five quiet minutes later the cadence reads zero; the last stamp stays.
    const committedAt = h.now;
    h.tick(5 * 60_000 + 1);
    s = h.replayer.status();
    expect(s.chunksPerMin).toBe(0);
    expect(s.lastChunkAt).toBe(committedAt);
  });

  it("does not stamp a chunk that failed", async () => {
    const h = harness({
      gaps: [gap(1_000, 1_099)],
      failAlways: new Set([1_000]),
    });
    await h.run();
    expect(h.replayer.status().lastChunkAt).toBeNull();
  });

  it("reports the DEX gate holding the replayer, with the lag that set the hold", async () => {
    let held: ReplayStatusMetrics | undefined;
    const h = harness({
      gaps: [gap(1_000, 1_049)],
      lag: 900,
      lagClearsAfter: 3,
      onHead: (call) => {
        // Second poll inside the gate: the first already set the sticky hold.
        if (call === 2) held = h.replayer.status();
      },
    });
    await h.run();
    expect(held?.gate).toMatchObject({ dex: "hold", dexLag: 900, waitingOn: "dex" });
    expect(held?.gate.waitingSince).toBe(h.now);
    // Released and drained: no longer waiting, gate passes.
    const after = h.replayer.status();
    expect(after.gate).toMatchObject({ dex: "pass", dexLag: 0, waitingOn: null, waitingSince: null });
    expect(after.gate.at).not.toBeNull();
  });

  it("reads the explorer gate's own status: hold, stood-down and pass", () => {
    const cases: Array<[ExplorerLagGateStatus, ReplayStatusMetrics["gate"]["explorer"]]> = [
      [{ suppressed: true, lag: 5_124, cachedAt: 1, frozen: false }, "hold"],
      // Frozen wins over a stale sticky flag: the gate passes everything then.
      [{ suppressed: true, lag: null, cachedAt: 1, frozen: true }, "stood-down"],
      [{ suppressed: false, lag: 120, cachedAt: 1, frozen: false }, "pass"],
    ];
    for (const [status, expected] of cases) {
      const h = harness({ gaps: [], explorerAllows: [], explorerStatus: status });
      const g = h.replayer.status().gate;
      expect(g.explorer).toBe(expected);
      expect(g.explorerLag).toBe(status.lag);
    }
  });

  it("falls back to 'is the replayer inside the explorer gate' when the gate has no status()", async () => {
    let inside: ReplayStatusMetrics["gate"] | undefined;
    const h = harness({
      gaps: [gap(1_000, 1_049)],
      explorerAllows: [],
      onIngest: () => {
        inside = h.replayer.status().gate;
      },
    });
    await h.run();
    // Past the gate (ingesting) it reads pass.
    expect(inside?.explorer).toBe("pass");
    expect(inside?.waitingOn).toBeNull();
  });

  it("records a park with its time and (bounded) reason", async () => {
    const long = "eth_getLogs failed: " + "x".repeat(1_000);
    const h = harness({
      gaps: [gap(1_000, 1_099)],
      failAlways: new Set([1_000]),
      failMessage: long,
    });
    await h.run();
    const s = h.replayer.status();
    expect(s.lastParkAt).toBe(h.now);
    expect(s.lastParkReason).toBe(long.slice(0, 300));
    expect(s.activeRange).toBeNull();
  });

  it("keeps the backlog picture it reported to the tracker", async () => {
    const t = trackerFake();
    const seen: Array<ReplayStatusMetrics["backlog"]> = [];
    const h = harness({
      gaps: [gap(1_000, 1_049), gap(5_000, 5_009)],
      tracker: t.tracker,
      onIngest: () => {
        seen.push(h.replayer.status().backlog);
      },
    });
    await h.run();
    expect(seen[0]).toEqual({ pendingRanges: 2, pendingBlocks: 60, parkedRanges: 0, at: h.now });
    expect(h.replayer.status().backlog).toMatchObject({ pendingRanges: 0, pendingBlocks: 0 });
  });
});

describe("GapReplayer — a poison chunk in the middle of a range parks alone", () => {
  it("carves the failing chunk out as its own parked row and drains the rest of the range", async () => {
    // 2026-10-06: seven blocks the restored node cannot serve sat inside a
    // 5M-block range; parking the row's remainder would have sidelined ~346k
    // healthy blocks behind them. Only the chunk is parked now.
    const h = harness({
      gaps: [gap(1_000, 1_000 + 3 * CHUNK - 1)],
      failAlways: new Set([1_000 + CHUNK]),
    });
    await h.run();

    expect(h.attemptsByFrom.get(1_000 + CHUNK)).toBe(MAX_CHUNK_ATTEMPTS);
    // The chunks around the poison one replayed.
    expect(h.ranges).toEqual([
      [1_000, 1_000 + CHUNK - 1],
      [1_000 + 2 * CHUNK, 1_000 + 3 * CHUNK - 1],
    ]);
    // The row moved past the chunk twice: once for the healed chunk, once to
    // skip the poison one; the poison chunk got its own row and was parked
    // under its own key.
    expect(h.store.advances).toEqual([
      [1_000, 1_000 + 3 * CHUNK - 1, 1_000 + CHUNK],
      [1_000 + CHUNK, 1_000 + 3 * CHUNK - 1, 1_000 + 2 * CHUNK],
    ]);
    expect(h.store.parks).toEqual([[1_000 + CHUNK, 1_000 + 2 * CHUNK - 1]]);
    // The remainder drained to completion and left the book; only the chunk remains, parked.
    expect(h.store.deletes).toEqual([[1_000 + 2 * CHUNK, 1_000 + 3 * CHUNK - 1]]);
    expect(h.store.rows).toEqual([
      { fromBlock: 1_000 + CHUNK, toBlock: 1_000 + 2 * CHUNK - 1, createdTs: 1_700_000_000, status: "parked" },
    ]);
  });

  it("a poison tail chunk still parks the row itself, as before", async () => {
    const h = harness({
      gaps: [gap(1_000, 1_000 + 2 * CHUNK - 1), gap(5_000, 5_000 + CHUNK - 1)],
      failAlways: new Set([1_000 + CHUNK]),
    });
    await h.run();

    // Newest first: the healthy newer range drains before the one with the poison tail.
    expect(h.ranges).toEqual([
      [5_000, 5_000 + CHUNK - 1],
      [1_000, 1_000 + CHUNK - 1],
    ]);
    expect(h.store.parks).toEqual([[1_000 + CHUNK, 1_000 + 2 * CHUNK - 1]]);
    expect(h.store.rows).toEqual([
      { fromBlock: 1_000 + CHUNK, toBlock: 1_000 + 2 * CHUNK - 1, createdTs: 1_700_000_000, status: "parked" },
    ]);
    expect(h.store.deletes).toEqual([[5_000, 5_000 + CHUNK - 1]]);
  });

  it("the attempt counter restarts for the chunk after a parked one", async () => {
    // Fails the first chunk forever and the next chunk twice: the second must
    // get its own full allowance, not inherit the parked chunk's exhausted one.
    const h = harness({
      gaps: [gap(1_000, 1_000 + 3 * CHUNK - 1)],
      failAlways: new Set([1_000]),
      failTimes: new Map([[1_000 + CHUNK, MAX_CHUNK_ATTEMPTS - 1]]),
    });
    await h.run();

    expect(h.store.parks).toEqual([[1_000, 1_000 + CHUNK - 1]]);
    expect(h.attemptsByFrom.get(1_000 + CHUNK)).toBe(MAX_CHUNK_ATTEMPTS);
    expect(h.ranges).toEqual([
      [1_000 + CHUNK, 1_000 + 2 * CHUNK - 1],
      [1_000 + 2 * CHUNK, 1_000 + 3 * CHUNK - 1],
    ]);
    expect(h.store.rows).toEqual([
      { fromBlock: 1_000, toBlock: 1_000 + CHUNK - 1, createdTs: 1_700_000_000, status: "parked" },
    ]);
  });
});

describe("GapReplayer — shutdown", () => {
  it("a chunk that stop() cuts off on its last allowed attempt is neither parked nor counted", async () => {
    // A restart is no verdict on the range. The row stays pending, so the next
    // boot replays the chunk; parking it would wait on an operator's un-park.
    const logger = new RecordingLogger();
    let attempts = 0;
    const h = harness({
      gaps: [gap(1_000, 1_099)],
      failAlways: new Set([1_000]),
      onIngest: () => {
        attempts += 1;
        // The signal lands during the attempt that would have parked the row.
        if (attempts === MAX_CHUNK_ATTEMPTS) void h.replayer.stop();
      },
      logger,
    });
    await h.run();

    expect(h.attemptsByFrom.get(1_000)).toBe(MAX_CHUNK_ATTEMPTS);
    expect(h.store.parks).toEqual([]);
    expect(h.store.rows).toEqual([{ fromBlock: 1_000, toBlock: 1_099, createdTs: 1_700_000_000, status: "pending" }]);
    expect(logger.at("error")).toEqual([]);
    expect(logger.at("info").filter((l) => l.meta?.stopping === true).map((l) => l.message)).toEqual([
      "Gap replay chunk interrupted by shutdown",
    ]);
  });

  it("a stop that lands during the lag gate's probe starts no new chunk", async () => {
    // The probe is a dex_meta read plus a head read, over WireGuard on the
    // node VM. A stop() landing in it met a passing lag, and the drain went on
    // to replay one more chunk while the process was stopping.
    const h = harness({
      gaps: [gap(1_000, 1_299)],
      onHead: (call) => {
        // The head read of the gate in front of the second chunk.
        if (call === 2) void h.replayer.stop();
      },
    });
    await h.run();

    expect(h.ranges).toEqual([[1_000, 1_099]]);
    // The rest stays owed, from the row's advanced lower bound.
    expect(h.store.rows).toEqual([{ fromBlock: 1_100, toBlock: 1_299, createdTs: 1_700_000_000, status: "pending" }]);
  });
});

describe("newestGap — replay order (owner ruling 2026-10-07: newest first)", () => {
  const g = (fromBlock: number, toBlock: number): IngestGap => ({ fromBlock, toBlock, createdTs: 1 });

  it("picks the range with the highest to_block, whatever the list order", () => {
    expect(newestGap([g(10, 19), g(80, 89), g(40, 49)])).toEqual(g(80, 89));
    expect(newestGap([g(80, 89), g(10, 19)])).toEqual(g(80, 89));
  });

  it("breaks a to_block tie by the higher from_block (the shorter, more recent tail)", () => {
    expect(newestGap([g(10, 89), g(50, 89)])).toEqual(g(50, 89));
  });

  it("returns undefined when nothing is owed", () => {
    expect(newestGap([])).toBeUndefined();
  });
});

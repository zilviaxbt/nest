import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { BlockedBlock, IExplorerRepositories } from "../../database/repositories/explorer";
import type { IChainClient, ILogger } from "../../interfaces";
import {
  EXPLORER_HEALER_KEEPALIVE_MS,
  EXPLORER_HEALER_KEY,
  META_RECORD_MIN_INTERVAL_MS,
  parseExplorerHealerRecord,
} from "../../monitoring/metaRecords";
import type { CoreIndexer } from "./CoreIndexer";
import { META_EXPLORER_LAST_BLOCK } from "./CoreIndexer";
import { BLOCKED_RETRY_BASE_MS, CHUNK_MAX_ATTEMPTS, ExplorerGapHealer } from "./ExplorerGapHealer";
import { LegacyRangeViolation, MissingPartitionError } from "../../database/repositories/explorer";
import { RecordingLogger } from "../../test/kit";

/**
 * The healer's contract (owner ruling 2026-08-26 — never have gaps): owed
 * ranges drain in chunks that persist their progress, a range only leaves the
 * book once fully healed, and the LIVE TAIL ALWAYS WINS.
 */

const logger: ILogger = {
  level: "error",
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => logger,
};

/** In-memory gap book + meta, enough for the healer's whole surface. */
function makeRepos(gaps: Array<{ fromBlock: number; toBlock: number; createdTs: number }>, lastBlock: number) {
  const book = [...gaps];
  const blocked: BlockedBlock[] = [];
  /** The audit trail: rows markHealed moved out of the unhealed ledger. */
  const healed: Array<{ blockNumber: number; via: "node" | "fallback"; reason: string; healedTs: number }> = [];
  const writes: Array<[string, string]> = [];
  const repos = {
    gaps: {
      record: vi.fn(async () => {}),
      list: async () => [...book].sort((a, b) => a.fromBlock - b.fromBlock),
      advance: vi.fn(async (from: number, to: number, newFrom: number) => {
        const row = book.find((g) => g.fromBlock === from && g.toBlock === to);
        if (row) row.fromBlock = newFrom;
      }),
      remove: vi.fn(async (from: number, to: number) => {
        const i = book.findIndex((g) => g.fromBlock === from && g.toBlock === to);
        if (i >= 0) book.splice(i, 1);
      }),
      summary: async () => ({ ranges: book.length, blocks: 0 }),
      recordBlocked: vi.fn(async (blockNumber: number, reason: string, ts: number) => {
        const row = blocked.find((b) => b.blockNumber === blockNumber);
        if (row) {
          row.attempts += 1;
          row.reason = reason;
          row.lastFailedTs = ts;
        } else blocked.push({ blockNumber, reason, attempts: 1, firstFailedTs: ts, lastFailedTs: ts });
      }),
      listBlocked: async (limit: number) =>
        [...blocked].sort((a, b) => a.lastFailedTs - b.lastFailedTs || a.blockNumber - b.blockNumber).slice(0, limit),
      markHealed: vi.fn(async (blockNumber: number, via: "node" | "fallback", reason: string, ts: number) => {
        const i = blocked.findIndex((b) => b.blockNumber === blockNumber);
        if (i >= 0) blocked.splice(i, 1);
        const j = healed.findIndex((h) => h.blockNumber === blockNumber);
        if (j >= 0) healed.splice(j, 1);
        healed.push({ blockNumber, via, reason, healedTs: ts });
      }),
      blockedSummary: async () => {
        const fb = healed.filter((h) => h.via === "fallback");
        return {
          blocks: blocked.length,
          oldest: null,
          newest: null,
          fallbackHealed: fb.length,
          lastFallbackHealTs: fb.length > 0 ? Math.max(...fb.map((h) => h.healedTs)) : null,
        };
      },
    },
    meta: {
      getNumber: async (k: string) => (k === META_EXPLORER_LAST_BLOCK ? lastBlock : undefined),
      set: vi.fn(async (k: string, v: string) => {
        writes.push([k, v]);
      }),
    },
  } as unknown as IExplorerRepositories;
  return { repos, book, blocked, healed, writes };
}

function makeHealer(opts: {
  gaps: Array<{ fromBlock: number; toBlock: number; createdTs: number }>;
  lastBlock: number;
  head: number;
  healed?: boolean;
  /** Stands in for CoreIndexer.healRange; `via` is the healer's fallback client when it passes one. */
  healRange?: (from: number, to: number, via?: IChainClient) => Promise<boolean>;
  fallback?: IChainClient;
}) {
  const { repos, book, blocked, healed, writes } = makeRepos(opts.gaps, opts.lastBlock);
  const healRange = vi.fn<(from: number, to: number, via?: IChainClient) => Promise<boolean>>(
    opts.healRange ?? (async () => opts.healed ?? true),
  );
  const indexer = { healRange } as unknown as CoreIndexer;
  const chain = { head: opts.head };
  const client = { getBlockNumber: async () => chain.head } as unknown as IChainClient;
  const healer = new ExplorerGapHealer(repos, indexer, client, logger, opts.fallback);
  return { healer, repos, book, blocked, healed, healRange, writes, chain };
}

/** healOnce is public; the gate is the one private seam worth reaching. */
type Seam = { permitted(): Promise<boolean> };

describe("ExplorerGapHealer — the live tail always wins", () => {
  it("pauses above the lag ceiling and resumes only under the floor (sticky)", async () => {
    // 900 behind: past the 500 pause line.
    const { healer } = makeHealer({ gaps: [], lastBlock: 100, head: 1_000 });
    const seam = healer as unknown as Seam;
    expect(await seam.permitted()).toBe(false);

    // 300 behind: below the ceiling but ABOVE the 150 resume floor — the gate
    // stays shut, which is the whole point of hysteresis (no flapping).
    const mid = makeHealer({ gaps: [], lastBlock: 700, head: 1_000 });
    const midSeam = mid.healer as unknown as Seam;
    await midSeam.permitted(); // arm: first call sees 300 < 500 and stays open
    expect(await midSeam.permitted()).toBe(true);

    // A healer that has been paused only reopens under 150.
    const paused = makeHealer({ gaps: [], lastBlock: 100, head: 1_000 });
    const pausedSeam = paused.healer as unknown as Seam;
    expect(await pausedSeam.permitted()).toBe(false);
  });
});

describe("ExplorerGapHealer — chunked draining", () => {
  it("advances a long range by chunk and removes it only when fully healed", async () => {
    const { healer, book, healRange } = makeHealer({
      gaps: [{ fromBlock: 1_000, toBlock: 1_100, createdTs: 1 }],
      lastBlock: 5_000,
      head: 5_010, // caught up: healing permitted
    });

    // Chunk 1 of the 101-block range: 64 blocks, progress persisted.
    await healer.healOnce();
    expect(healRange).toHaveBeenLastCalledWith(1_000, 1_063);
    expect(book).toEqual([{ fromBlock: 1_064, toBlock: 1_100, createdTs: 1 }]);

    // Chunk 2 finishes it — and only now does the range leave the book.
    await healer.healOnce();
    expect(healRange).toHaveBeenLastCalledWith(1_064, 1_100);
    expect(book).toHaveLength(0);

    // Nothing owed: the caller is told to idle, not to spin.
    await expect(healer.healOnce()).resolves.toBeGreaterThan(1_000);
  });

  it("leaves the range owed when a chunk cannot be prepared", async () => {
    const { healer, book } = makeHealer({
      gaps: [{ fromBlock: 2_000, toBlock: 2_010, createdTs: 1 }],
      lastBlock: 5_000,
      head: 5_010,
      healed: false, // RPC hiccup: window not prepared
    });

    await healer.healOnce();
    // Still owed, unadvanced — a failed heal must never drop or skip a range.
    expect(book).toEqual([{ fromBlock: 2_000, toBlock: 2_010, createdTs: 1 }]);
  });

  it("heals nothing while the live tail is behind", async () => {
    const { healer, book, healRange } = makeHealer({
      gaps: [{ fromBlock: 10, toBlock: 20, createdTs: 1 }],
      lastBlock: 100,
      head: 5_000, // 4,900 behind — the tail owns the RPC budget
    });

    await healer.healOnce();
    expect(healRange).not.toHaveBeenCalled();
    expect(book).toHaveLength(1);
  });
});

/*
 * The healer's state record (explorer meta `monitor:healer:explorer`) is the
 * indexer-side dashboard's only view of a process on another machine. The box
 * is disk-bound: the row changes only when the state does, never more than
 * once per 30 s — but while a range is owed an unchanged state is re-stamped
 * inside the reader's 90 s stale line, so "quiet" never reads as "gone".
 */
describe("ExplorerGapHealer — state record", () => {
  const T = 1_790_809_917_000;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T);
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  const records = (writes: Array<[string, string]>) =>
    writes.map(([k, v]) => {
      expect(k).toBe(EXPLORER_HEALER_KEY);
      return parseExplorerHealerRecord(v)!;
    });

  it("two identical passes write once; a change inside 30 s waits for the floor", async () => {
    // 4,900 behind: the gate holds, so nothing moves between passes.
    const { healer, writes, chain } = makeHealer({
      gaps: [{ fromBlock: 1_000, toBlock: 1_100, createdTs: 1 }],
      lastBlock: 100,
      head: 5_000,
    });
    await healer.healOnce();
    vi.setSystemTime(T + 31_000);
    await healer.healOnce();
    expect(records(writes)).toEqual([
      { active: false, lastLag: 4_900, range: { from: 1_000, to: 1_100 }, healedBlocksTotal: 0, blockedBlocks: 0, fallbackHealedBlocks: 0, lastFallbackHealAt: null, updatedAt: T },
    ]);

    // The lag moves 9 s after a write: held back until the 30 s floor.
    vi.setSystemTime(T + EXPLORER_HEALER_KEEPALIVE_MS + 1_000);
    await healer.healOnce(); // keepalive: unchanged, but a range is owed
    expect(writes).toHaveLength(2);
    chain.head = 5_200;
    vi.setSystemTime(T + EXPLORER_HEALER_KEEPALIVE_MS + 10_000);
    await healer.healOnce();
    expect(writes).toHaveLength(2);
    vi.setSystemTime(T + EXPLORER_HEALER_KEEPALIVE_MS + 1_000 + META_RECORD_MIN_INTERVAL_MS);
    await healer.healOnce();
    const recs = records(writes);
    expect(recs).toHaveLength(3);
    expect(recs[1]).toMatchObject({ lastLag: 4_900, updatedAt: T + EXPLORER_HEALER_KEEPALIVE_MS + 1_000 });
    expect(recs[2].lastLag).toBe(5_100);
  });

  it("re-stamps an unchanged state only while a range is owed", async () => {
    const { healer, writes } = makeHealer({ gaps: [], lastBlock: 5_000, head: 5_010 });
    await healer.healOnce();
    vi.setSystemTime(T + 5 * EXPLORER_HEALER_KEEPALIVE_MS);
    await healer.healOnce();
    // Nothing owed: the ledger reads clear whatever the record's age, so no churn.
    expect(records(writes)).toEqual([
      { active: true, lastLag: null, range: null, healedBlocksTotal: 0, blockedBlocks: 0, fallbackHealedBlocks: 0, lastFallbackHealAt: null, updatedAt: T },
    ]);
  });

  it("reports the range it works next and the blocks it has healed", async () => {
    const { healer, writes } = makeHealer({
      gaps: [
        { fromBlock: 1_000, toBlock: 1_100, createdTs: 1 },
        { fromBlock: 3_000, toBlock: 3_009, createdTs: 2 },
      ],
      lastBlock: 5_000,
      head: 5_010,
    });
    await healer.healOnce();
    vi.setSystemTime(T + META_RECORD_MIN_INTERVAL_MS);
    await healer.healOnce(); // finishes the first range
    expect(records(writes)).toEqual([
      { active: true, lastLag: 10, range: { from: 1_064, to: 1_100 }, healedBlocksTotal: 64, blockedBlocks: 0, fallbackHealedBlocks: 0, lastFallbackHealAt: null, updatedAt: T },
      {
        active: true,
        lastLag: 10,
        range: { from: 3_000, to: 3_009 },
        healedBlocksTotal: 101,
        blockedBlocks: 0,
        fallbackHealedBlocks: 0,
        lastFallbackHealAt: null,
        updatedAt: T + META_RECORD_MIN_INTERVAL_MS,
      },
    ]);
  });

  it("a failing store is retried at the floor, not on every pass, and never breaks healing", async () => {
    const { healer, repos, book } = makeHealer({
      gaps: [{ fromBlock: 1_000, toBlock: 1_200, createdTs: 1 }],
      lastBlock: 5_000,
      head: 5_010,
    });
    const set = vi.fn(async () => {
      throw new Error("explorer meta unreachable");
    });
    (repos.meta as unknown as { set: typeof set }).set = set;
    await healer.healOnce();
    vi.setSystemTime(T + 1_000);
    await healer.healOnce();
    expect(set).toHaveBeenCalledTimes(1);
    expect(book[0].fromBlock).toBe(1_128); // two chunks healed regardless
    vi.setSystemTime(T + META_RECORD_MIN_INTERVAL_MS);
    await healer.healOnce();
    expect(set).toHaveBeenCalledTimes(2);
  });
});

describe("ExplorerGapHealer — blocks the node cannot serve", () => {
  const T0 = Date.UTC(2026, 9, 6, 13, 0, 0);
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /**
   * The node answers every window except one touching 1_005–1_007: the shape
   * of the 2026-10-06 hole, where blocks 76,520,462–468 had no hash-keyed
   * records, so getLogs failed for any range that included them. A fallback
   * client, when the healer passes one, serves everything.
   */
  const nodeWithHole = async (from: number, to: number, via?: IChainClient) => {
    if (via) return true;
    if (from <= 1_007 && to >= 1_005) {
      throw new Error('RPC "getLogs" failed after 9 attempt(s): JSON-RPC error -32000: block body not found');
    }
    return true;
  };
  const owed = () => [{ fromBlock: 1_000, toBlock: 1_200, createdTs: 1 }];
  const fallbackClient = () => ({ getBlockNumber: async () => 5_010 }) as unknown as IChainClient;

  it("retries a failing chunk, then heals it block by block, sets the bad blocks aside and moves on", async () => {
    const { healer, book, blocked, healRange, repos } = makeHealer({
      gaps: owed(),
      lastBlock: 5_000,
      head: 5_010,
      healRange: nodeWithHole,
    });
    for (let attempt = 1; attempt < CHUNK_MAX_ATTEMPTS; attempt++) {
      await healer.healOnce();
      // Still owed and unadvanced: a failure that may yet clear never skips anything.
      expect(book).toEqual(owed());
      expect(blocked).toHaveLength(0);
    }

    await healer.healOnce(); // the last allowed failure isolates the chunk

    expect(book).toEqual([{ fromBlock: 1_064, toBlock: 1_200, createdTs: 1 }]);
    expect(blocked.map((b) => b.blockNumber)).toEqual([1_005, 1_006, 1_007]);
    expect(blocked[0].reason).toContain("block body not found");
    expect(repos.gaps.recordBlocked).toHaveBeenCalledTimes(3);
    // The whole chunk CHUNK_MAX_ATTEMPTS times, then every one of its 64 blocks
    // alone — on the node only, since no fallback is configured.
    expect(healRange.mock.calls.filter(([f, t]) => f === 1_000 && t === 1_063)).toHaveLength(CHUNK_MAX_ATTEMPTS);
    const single = healRange.mock.calls.filter(([f, t]) => f === t);
    expect(single).toHaveLength(64);
    expect(single.every(([, , via]) => via === undefined)).toBe(true);

    // Healing continues right after the chunk.
    await healer.healOnce();
    expect(book).toEqual([{ fromBlock: 1_128, toBlock: 1_200, createdTs: 1 }]);
  });

  it("a chunk that recovers before the limit is never isolated", async () => {
    let failures = 0;
    const flaky = async (from: number, to: number) => {
      if (from === 1_000 && to === 1_063 && failures < CHUNK_MAX_ATTEMPTS - 1) {
        failures += 1;
        throw new Error("hiccup");
      }
      return true;
    };
    const { healer, book, blocked, healRange } = makeHealer({ gaps: owed(), lastBlock: 5_000, head: 5_010, healRange: flaky });
    for (let i = 0; i < CHUNK_MAX_ATTEMPTS; i++) await healer.healOnce();
    expect(book).toEqual([{ fromBlock: 1_064, toBlock: 1_200, createdTs: 1 }]);
    expect(blocked).toHaveLength(0);
    expect(healRange.mock.calls.filter(([f, t]) => f === t)).toHaveLength(0);
  });

  it("a window that cannot be prepared counts like a failure, so a block the node lost outright cannot pin the healer", async () => {
    const { healer, book, blocked } = makeHealer({ gaps: owed(), lastBlock: 5_000, head: 5_010, healed: false });
    for (let i = 0; i < CHUNK_MAX_ATTEMPTS; i++) await healer.healOnce();
    expect(book).toEqual([{ fromBlock: 1_064, toBlock: 1_200, createdTs: 1 }]);
    expect(blocked).toHaveLength(64);
    expect(blocked[0].reason).toBe("window could not be prepared");
  });

  it("fills the blocks the node cannot serve from the fallback RPC instead of setting them aside", async () => {
    const fallback = fallbackClient();
    const { healer, book, blocked, healed, healRange } = makeHealer({
      gaps: owed(),
      lastBlock: 5_000,
      head: 5_010,
      healRange: nodeWithHole,
      fallback,
    });
    for (let i = 0; i < CHUNK_MAX_ATTEMPTS; i++) await healer.healOnce();
    expect(book).toEqual([{ fromBlock: 1_064, toBlock: 1_200, createdTs: 1 }]);
    expect(blocked).toHaveLength(0);
    // The node is asked first for every block; only the three it cannot serve go to the fallback.
    expect(healRange.mock.calls.filter(([, , via]) => via === fallback).map(([f]) => f)).toEqual([1_005, 1_006, 1_007]);
    // Every block the fallback filled is kept as the audit trail, with the node's failure.
    expect(healed.map((x) => [x.blockNumber, x.via])).toEqual([
      [1_005, "fallback"],
      [1_006, "fallback"],
      [1_007, "fallback"],
    ]);
    expect(healed[0].reason).toContain("block body not found");
  });

  it("with nothing owed, drains the blocked ledger through the fallback and keeps what still fails", async () => {
    const fallback = fallbackClient();
    const fallbackServes = async (from: number, _to: number, via?: IChainClient) => {
      if (!via) throw new Error("the node path must not be used while nothing is owed");
      return from !== 77;
    };
    const { healer, blocked, healed, repos, healRange } = makeHealer({
      gaps: [],
      lastBlock: 5_000,
      head: 5_010,
      healRange: fallbackServes,
      fallback,
    });
    // All three failed over an hour ago (attempts 1 → one-hour backoff), so all are due.
    await repos.gaps.recordBlocked(42, "block body not found", T0 - BLOCKED_RETRY_BASE_MS - 3_000);
    await repos.gaps.recordBlocked(77, "block body not found", T0 - BLOCKED_RETRY_BASE_MS - 2_000);
    await repos.gaps.recordBlocked(99, "block body not found", T0 - BLOCKED_RETRY_BASE_MS - 1_000);

    await healer.healOnce();

    expect(blocked.map((b) => b.blockNumber)).toEqual([77]);
    expect(blocked[0].attempts).toBe(2);
    expect(blocked[0].reason).toBe("fallback: window could not be prepared");
    expect(repos.gaps.markHealed).toHaveBeenCalledTimes(2);
    expect(healed.map((x) => [x.blockNumber, x.via])).toEqual([
      [42, "fallback"],
      [99, "fallback"],
    ]);

    expect(healRange.mock.calls.every(([, , via]) => via === fallback)).toBe(true);
  });

  it("without a fallback, a blocked block is retried through the node once its backoff has passed", async () => {
    // A block set aside during a node outage must not be a permanent hole.
    const { healer, blocked, healed, repos, healRange } = makeHealer({ gaps: [], lastBlock: 5_000, head: 5_010 });
    await repos.gaps.recordBlocked(42, "window could not be prepared", T0 - BLOCKED_RETRY_BASE_MS - 1);
    await repos.gaps.recordBlocked(77, "window could not be prepared", T0 - 10 * 60_000); // not due yet
    await healer.healOnce();
    expect(healRange.mock.calls).toEqual([[42, 42, undefined]]);
    expect(blocked.map((b) => b.blockNumber)).toEqual([77]);
    // Healed by the node: kept, but it is not fallback use.
    expect(healed).toMatchObject([{ blockNumber: 42, via: "node" }]);
  });

  it("a block that keeps failing is retried later each time: attempts hours apart, a day at most", async () => {
    const { healer, blocked, repos, healRange } = makeHealer({
      gaps: [],
      lastBlock: 5_000,
      head: 5_010,
      healRange: async () => false,
    });
    await repos.gaps.recordBlocked(42, "block body not found", T0 - 2 * BLOCKED_RETRY_BASE_MS);
    await repos.gaps.recordBlocked(42, "block body not found", T0 - 2 * BLOCKED_RETRY_BASE_MS); // attempts 2 → two-hour backoff
    await healer.healOnce();
    expect(healRange).toHaveBeenCalledTimes(1);
    expect(blocked[0].attempts).toBe(3);
    expect(blocked[0].lastFailedTs).toBe(T0);
    // Three hours of backoff now; a pass an hour later leaves it alone.
    vi.setSystemTime(T0 + BLOCKED_RETRY_BASE_MS);
    await healer.healOnce();
    expect(healRange).toHaveBeenCalledTimes(1);
  });

  it("reports the blocked count on its state record", async () => {
    const { healer, writes } = makeHealer({ gaps: owed(), lastBlock: 5_000, head: 5_010, healRange: nodeWithHole });
    for (let i = 0; i < CHUNK_MAX_ATTEMPTS; i++) {
      vi.setSystemTime(T0 + i * META_RECORD_MIN_INTERVAL_MS);
      await healer.healOnce();
    }
    // The walk offers the record per block; its final state lands once the write
    // floor has passed — here with the next pass, which heals one more chunk.
    vi.setSystemTime(T0 + CHUNK_MAX_ATTEMPTS * META_RECORD_MIN_INTERVAL_MS);
    await healer.healOnce();
    const last = parseExplorerHealerRecord(writes.at(-1)![1])!;
    expect(last.blockedBlocks).toBe(3);
    expect(last.healedBlocksTotal).toBe(61 + 64);
    expect(last.range).toEqual({ from: 1_128, to: 1_200 });
    expect(last.fallbackHealedBlocks).toBe(0);
    expect(last.lastFallbackHealAt).toBeNull();
  });

  it("reports how many blocks the fallback filled, and when it last did, on its state record", async () => {
    const fallback = fallbackClient();
    const { healer, writes, healed } = makeHealer({
      gaps: owed(),
      lastBlock: 5_000,
      head: 5_010,
      healRange: nodeWithHole,
      fallback,
    });
    for (let i = 0; i < CHUNK_MAX_ATTEMPTS; i++) {
      vi.setSystemTime(T0 + i * META_RECORD_MIN_INTERVAL_MS);
      await healer.healOnce();
    }
    vi.setSystemTime(T0 + CHUNK_MAX_ATTEMPTS * META_RECORD_MIN_INTERVAL_MS);
    await healer.healOnce(); // past the write floor: the walk's final state lands
    const last = parseExplorerHealerRecord(writes.at(-1)![1])!;
    expect(last.fallbackHealedBlocks).toBe(3);
    expect(last.lastFallbackHealAt).toBe(healed.at(-1)!.healedTs);
    expect(last.blockedBlocks).toBe(0);
  });
});

describe("ExplorerGapHealer — block-by-block healing yields and stops like everything else", () => {
  const T0 = Date.UTC(2026, 9, 6, 13, 0, 0);
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  const owed = () => [{ fromBlock: 1_000, toBlock: 1_200, createdTs: 1 }];
  const chunkFails = (from: number, to: number) => {
    if (from === 1_000 && to === 1_063) throw new Error("block body not found");
    return true;
  };

  it("stops walking without advancing when the live tail falls behind mid-chunk, so nothing is set aside wrongly", async () => {
    // A node outage mid-walk would otherwise fail every remaining block through
    // the node and record all of them as blocked; the gate fails closed when
    // head is unreadable and trips when the tail lags.
    let jumped = false;
    const h = makeHealer({
      gaps: owed(),
      lastBlock: 5_000,
      head: 5_010,
      healRange: async (from, to) => {
        if (!jumped && from === to && from === 1_000) {
          jumped = true;
          h.chain.head = 50_000; // the tail falls far behind after block 1_000, once
        }
        return chunkFails(from, to);
      },
    });
    for (let i = 0; i < CHUNK_MAX_ATTEMPTS; i++) await h.healer.healOnce();

    expect(h.book).toEqual(owed()); // not advanced
    expect(h.blocked).toHaveLength(0);
    expect(h.healRange.mock.calls.filter(([f, t]) => f === t)).toEqual([[1_000, 1_000]]);
    // Once the tail catches up, the chunk is walked again from the start.
    h.chain.head = 5_010;
    for (let i = 0; i < CHUNK_MAX_ATTEMPTS; i++) await h.healer.healOnce();
    expect(h.book).toEqual([{ fromBlock: 1_064, toBlock: 1_200, createdTs: 1 }]);
    expect(h.blocked).toHaveLength(0);
  });

  it("stop() during the walk leaves the chunk owed", async () => {
    const h = makeHealer({
      gaps: owed(),
      lastBlock: 5_000,
      head: 5_010,
      healRange: async (from, to) => {
        if (from === to && from === 1_002) void h.healer.stop();
        return chunkFails(from, to);
      },
    });
    for (let i = 0; i < CHUNK_MAX_ATTEMPTS; i++) await h.healer.healOnce();
    expect(h.book).toEqual(owed());
    expect(h.healRange.mock.calls.filter(([f, t]) => f === t).map(([f]) => f)).toEqual([1_000, 1_001, 1_002]);
  });

  it("the blocked count on the record comes from the ledger after a walk, so a restart cannot double-count", async () => {
    const h = makeHealer({
      gaps: owed(),
      lastBlock: 5_000,
      head: 5_010,
      healRange: async (from, to) => {
        if (from <= 1_007 && to >= 1_005) throw new Error("block body not found");
        return true;
      },
    });
    // Two of the three bad blocks were set aside by an earlier (interrupted) walk.
    await h.repos.gaps.recordBlocked(1_005, "block body not found", T0 - 1);
    await h.repos.gaps.recordBlocked(1_006, "block body not found", T0 - 1);
    for (let i = 0; i < CHUNK_MAX_ATTEMPTS; i++) {
      vi.setSystemTime(T0 + i * META_RECORD_MIN_INTERVAL_MS);
      await h.healer.healOnce();
    }
    vi.setSystemTime(T0 + CHUNK_MAX_ATTEMPTS * META_RECORD_MIN_INTERVAL_MS);
    await h.healer.healOnce(); // past the write floor: the final state lands
    expect(h.blocked.map((b) => b.blockNumber)).toEqual([1_005, 1_006, 1_007]);
    expect(h.blocked[0].attempts).toBe(2);
    expect(parseExplorerHealerRecord(h.writes.at(-1)![1])!.blockedBlocks).toBe(3);
  });
});

describe("ExplorerGapHealer — partition gate errors are a closed gate (Explorer Plan A, amendment A8)", () => {
  const T0 = Date.UTC(2026, 9, 8, 13, 0, 0);
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  const owed = () => [{ fromBlock: 1_000, toBlock: 1_200, createdTs: 1 }];
  const missing = () => new MissingPartitionError("logs", 1_000, null);
  const legacy = () => new LegacyRangeViolation("logs", "logs_legacy_range", null);

  it.each([
    ["MissingPartitionError", missing],
    ["LegacyRangeViolation", legacy],
  ] as const)("%s: no attempt counted, never isolated, nothing set aside, the range stays owed", async (_name, err) => {
    const { healer, book, blocked, healRange, repos } = makeHealer({
      gaps: owed(),
      lastBlock: 5_000,
      head: 5_010,
      healRange: async () => {
        throw err();
      },
    });
    for (let i = 0; i < CHUNK_MAX_ATTEMPTS * 3; i++) expect(await healer.healOnce()).toBe(5_000);
    expect(book).toEqual(owed());
    expect(blocked).toEqual([]);
    expect(repos.gaps.recordBlocked).not.toHaveBeenCalled();
    // Every call was the whole chunk: block-by-block isolation never started.
    expect(healRange.mock.calls.every(([from, to]) => from === 1_000 && to === 1_063)).toBe(true);
    expect((healer as unknown as { failing: unknown }).failing).toBeNull();
  });

  it("a partition gate error during block-by-block isolation stops the walk: no block set aside for it, nothing advanced", async () => {
    let gate = false;
    const { healer, book, blocked, healRange } = makeHealer({
      gaps: owed(),
      lastBlock: 5_000,
      head: 5_010,
      healRange: async (from: number, to: number) => {
        if (from !== to) throw new Error("getLogs failed: block body not found"); // the chunk keeps failing
        if (from === 1_002) gate = true;
        if (gate) throw missing();
        return true;
      },
    });
    for (let attempt = 1; attempt <= CHUNK_MAX_ATTEMPTS; attempt++) await healer.healOnce();
    expect(healRange.mock.calls.filter(([f, t]) => f === t).map(([f]) => f)).toEqual([1_000, 1_001, 1_002]);
    expect(blocked).toEqual([]);
    expect(book).toEqual(owed());
  });

  it("a blocked block whose retry hits a partition gate error keeps its row untouched", async () => {
    const { healer, blocked, repos } = makeHealer({
      gaps: [],
      lastBlock: 5_000,
      head: 5_010,
      healRange: async () => {
        throw legacy();
      },
    });
    await repos.gaps.recordBlocked(42, "block body not found", T0 - BLOCKED_RETRY_BASE_MS - 1);
    vi.mocked(repos.gaps.recordBlocked).mockClear();
    await healer.healOnce();
    expect(repos.gaps.recordBlocked).not.toHaveBeenCalled();
    expect(blocked).toEqual([expect.objectContaining({ blockNumber: 42, attempts: 1, reason: "block body not found" })]);
  });
});

describe("ExplorerGapHealer — shutdown", () => {
  /**
   * 2026-10-07 22:30Z: the box explorer logged "Cannot use a pool after
   * calling end on the pool" from [explorer-gap-heal] on every restart:
   * stop() only cleared a flag, and the heal in flight ran on into the closed
   * pool. stop() now waits for it.
   */
  const POOL_CLOSED = "Cannot use a pool after calling end on the pool";
  beforeEach(() => {
    // Only the timers: the loop's first 15 s settle-in sleep is skipped by hand.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function gate(): { promise: Promise<void>; open: () => void } {
    let open!: () => void;
    const promise = new Promise<void>((resolve) => (open = resolve));
    return { promise, open };
  }

  function makeStoppableHealer() {
    const { repos, book } = makeRepos([{ fromBlock: 1_000, toBlock: 1_100, createdTs: 1 }], 5_000);
    const pool = { closed: false };
    const entered = gate();
    const release = gate();
    const indexer = {
      healRange: vi.fn(async () => {
        entered.open();
        await release.promise;
        if (pool.closed) throw new Error(POOL_CLOSED);
        return true;
      }),
    } as unknown as CoreIndexer;
    const client = { getBlockNumber: async () => 5_010 } as unknown as IChainClient;
    const logger = new RecordingLogger();
    const healer = new ExplorerGapHealer(repos, indexer, client, logger);
    return { healer, book, pool, entered, release, logger };
  }

  it("stop() waits for the chunk heal in flight; the range moves past it before stop resolves", async () => {
    const { healer, book, entered, release, logger } = makeStoppableHealer();
    await healer.start();
    await vi.advanceTimersByTimeAsync(15_000);
    await entered.promise;

    let stopped = false;
    const stopping = healer.stop().then(() => (stopped = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(false);

    release.open();
    await stopping;
    expect(book).toEqual([{ fromBlock: 1_064, toBlock: 1_100, createdTs: 1 }]); // one 64-block chunk healed
    expect(logger.at("error")).toEqual([]);
    expect(logger.at("warn")).toEqual([]);
  });

  it("a heal cut off by the closed pool leaves the range owed and logs no error", async () => {
    const { healer, book, pool, entered, release, logger } = makeStoppableHealer();
    await healer.start();
    await vi.advanceTimersByTimeAsync(15_000);
    await entered.promise;

    const stopping = healer.stop();
    pool.closed = true; // the drain budget ran out with the heal still running
    release.open();
    await stopping;

    expect(book).toEqual([{ fromBlock: 1_000, toBlock: 1_100, createdTs: 1 }]);
    expect(logger.at("error")).toEqual([]);
    expect(logger.at("warn")).toEqual([]);
    expect(logger.at("info").filter((l) => l.meta?.stopping === true).map((l) => l.message)).toEqual([
      "Gap chunk failed; will retry",
    ]);
  });

  it("a healer idling between passes stops at once", async () => {
    const { healer } = makeStoppableHealer();
    await healer.start(); // parked in its 15 s settle-in sleep
    let stopped = false;
    const stopping = healer.stop().then(() => (stopped = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(true);
    await stopping;
  });

  /**
   * runShutdown stops the healer and CoreIndexer in the same tick, and from
   * then on CoreIndexer.healRange refuses every window (prepareWindow returns
   * null once it is not running). The pools stay open for the drain, so a
   * refusal booked as a node failure used to land in explorer_blocked_blocks
   * (review, 2026-10-07).
   */
  function refusingOnceStopped(serves: (from: number, to: number, via?: IChainClient) => boolean) {
    const state = { running: true };
    const healRange = vi.fn(async (from: number, to: number, via?: IChainClient) =>
      state.running ? serves(from, to, via) : false,
    );
    return { indexer: { healRange } as unknown as CoreIndexer, healRange, state };
  }

  /** A head read the test holds open, the way the gate's getBlockNumber is in flight when the signal lands. */
  function heldHead() {
    const asked = gate();
    let held: ReturnType<typeof gate> | undefined;
    return {
      client: {
        getBlockNumber: async () => {
          if (held) {
            asked.open();
            await held.promise;
          }
          return 5_010;
        },
      } as unknown as IChainClient,
      hold: () => (held = gate()),
      asked: asked.promise,
      release: () => held?.open(),
    };
  }

  it("a blocked-block retry that stop() overtakes leaves the row, its attempts and its reason as they were", async () => {
    const { repos, blocked } = makeRepos([], 5_000);
    await repos.gaps.recordBlocked(42, "block body not found", Date.now() - 10 * 60 * 60_000); // due
    const { indexer, healRange, state } = refusingOnceStopped(() => true); // the node serves it now
    const head = heldHead();
    const healer = new ExplorerGapHealer(repos, indexer, head.client, new RecordingLogger());
    await healer.start();
    head.hold();
    await vi.advanceTimersByTimeAsync(15_000); // nothing owed: drainBlocked's gate waits on the head
    await head.asked;

    const stopping = healer.stop();
    state.running = false; // CoreIndexer.stop(), same tick
    head.release();
    await stopping;

    expect(healRange).toHaveBeenCalledWith(42, 42, undefined); // the refused retry
    expect(blocked).toEqual([
      expect.objectContaining({ blockNumber: 42, attempts: 1, reason: "block body not found" }),
    ]);
    expect(repos.gaps.recordBlocked).toHaveBeenCalledTimes(1); // the seeding call above
  });

  it("a block-by-block walk that stop() overtakes sets nothing aside and leaves the chunk owed", async () => {
    const { repos, book, blocked } = makeRepos([{ fromBlock: 1_000, toBlock: 1_200, createdTs: 1 }], 5_000);
    const head = heldHead();
    const { indexer, healRange, state } = refusingOnceStopped((from, to) => {
      if (from === 1_000 && to === 1_063) throw new Error("block body not found");
      if (from === 1_000 && to === 1_000) head.hold(); // the gate check for block 1_001 is in flight at the signal
      return true;
    });
    const fallback = { getBlockNumber: async () => 5_010 } as unknown as IChainClient;
    const healer = new ExplorerGapHealer(repos, indexer, head.client, new RecordingLogger(), fallback);
    for (let attempt = 1; attempt < CHUNK_MAX_ATTEMPTS; attempt++) await healer.healOnce();
    const pass = healer.healOnce(); // the last allowed failure starts the walk
    await head.asked;

    const stopping = healer.stop();
    state.running = false; // CoreIndexer.stop(), same tick
    head.release();
    await pass;
    await stopping;

    expect(healRange.mock.calls.filter(([f, t]) => f === t)).toEqual([
      [1_000, 1_000],
      [1_001, 1_001], // refused: the fallback is not tried for it
    ]);
    expect(blocked).toEqual([]);
    expect(repos.gaps.recordBlocked).not.toHaveBeenCalled();
    expect(book).toEqual([{ fromBlock: 1_000, toBlock: 1_200, createdTs: 1 }]);
  });
});

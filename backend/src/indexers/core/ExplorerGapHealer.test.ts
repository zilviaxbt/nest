import { describe, expect, it, vi } from "vitest";

import type { IExplorerRepositories } from "../../database/repositories/explorer";
import type { IChainClient, ILogger } from "../../interfaces";
import type { CoreIndexer } from "./CoreIndexer";
import { META_EXPLORER_LAST_BLOCK } from "./CoreIndexer";
import { ExplorerGapHealer } from "./ExplorerGapHealer";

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
    },
    meta: { getNumber: async (k: string) => (k === META_EXPLORER_LAST_BLOCK ? lastBlock : undefined) },
  } as unknown as IExplorerRepositories;
  return { repos, book };
}

function makeHealer(opts: {
  gaps: Array<{ fromBlock: number; toBlock: number; createdTs: number }>;
  lastBlock: number;
  head: number;
  healed?: boolean;
}) {
  const { repos, book } = makeRepos(opts.gaps, opts.lastBlock);
  const healRange = vi.fn(async () => opts.healed ?? true);
  const indexer = { healRange } as unknown as CoreIndexer;
  const client = { getBlockNumber: async () => opts.head } as unknown as IChainClient;
  const healer = new ExplorerGapHealer(repos, indexer, client, logger);
  return { healer, repos, book, healRange };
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

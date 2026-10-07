import { describe, expect, it, vi } from "vitest";

import { makeEnv } from "../../test/kit";
import {
  META_BALANCES_COVERED_FROM,
  META_EXPLORER_DELTA_FLOOR_BLOCK,
  type IExplorerRepositories,
} from "../../database/repositories/explorer";
import {
  balanceReseedRefusal,
  computeDeltaFloor,
  DELTA_FLOOR_MIN_BLOCK,
  ensureDeltaFloor,
  readDeltaFloorInputs,
} from "./deltaFloor";

/**
 * The frozen delta floor D (Explorer Plan A PR-0, design §3.5): seeded once,
 * never moved, 0 on a never-pruned store, else
 * max(50M, min(first block at/after covered_from, lowest owed gap block,
 * lowest unhealed blocked block)).
 */

const inputs = (over: Partial<Parameters<typeof computeDeltaFloor>[0]>) => ({
  coveredFrom: "1791000000",
  firstBlockAtCoverage: null,
  oldestOwedBlock: null,
  oldestBlockedBlock: null,
  ...over,
});

describe("computeDeltaFloor", () => {
  it("is 0 when covered_from is absent, whatever else is owed", () => {
    expect(
      computeDeltaFloor(
        inputs({ coveredFrom: undefined, firstBlockAtCoverage: 77_900_000, oldestOwedBlock: 76_600_000 }),
      ),
    ).toBe(0);
  });

  it("takes the lowest of the three terms (the 2026-10-07 shape: a blocked block below the owed range)", () => {
    expect(
      computeDeltaFloor(
        inputs({ firstBlockAtCoverage: 77_900_000, oldestOwedBlock: 76_600_000, oldestBlockedBlock: 76_520_462 }),
      ),
    ).toBe(76_520_462);
    expect(computeDeltaFloor(inputs({ firstBlockAtCoverage: 77_900_000, oldestOwedBlock: 76_600_000 }))).toBe(
      76_600_000,
    );
    expect(computeDeltaFloor(inputs({ firstBlockAtCoverage: 76_100_000, oldestOwedBlock: 76_600_000 }))).toBe(
      76_100_000,
    );
  });

  it("never goes below 50,000,000 — clear of every fill-script range", () => {
    expect(DELTA_FLOOR_MIN_BLOCK).toBe(50_000_000);
    expect(computeDeltaFloor(inputs({ firstBlockAtCoverage: 77_900_000, oldestOwedBlock: 41_982_286 }))).toBe(
      50_000_000,
    );
    expect(computeDeltaFloor(inputs({ oldestBlockedBlock: 36_688_000 }))).toBe(50_000_000);
  });

  it("ignores absent terms, and falls back to the floor alone when none exists", () => {
    expect(computeDeltaFloor(inputs({ oldestOwedBlock: 76_600_000 }))).toBe(76_600_000);
    expect(computeDeltaFloor(inputs({}))).toBe(50_000_000);
  });
});

/** A fake repository surface for the seed, recording every read and write. */
function fakeFloorRepos(state: {
  meta?: Record<string, string>;
  firstAtCoverage?: number | null;
  oldestOwed?: number | null;
  oldestBlocked?: number | null;
  /** What a concurrent seeder already stored by the time this one writes. */
  winner?: number;
}) {
  const meta = new Map(Object.entries(state.meta ?? {}));
  const minNumberSince = vi.fn(async () => state.firstAtCoverage ?? null);
  const summary = vi.fn(async () => ({ ranges: 0, blocks: 0, oldestFrom: state.oldestOwed ?? null, newestTo: null }));
  const blockedSummary = vi.fn(async () => ({
    blocks: 0,
    oldest: state.oldestBlocked ?? null,
    newest: null,
    fallbackHealed: 0,
    lastFallbackHealTs: null,
  }));
  const seedDeltaFloor = vi.fn(async (block: number) => {
    const stored = state.winner ?? block;
    if (!meta.has(META_EXPLORER_DELTA_FLOOR_BLOCK)) meta.set(META_EXPLORER_DELTA_FLOOR_BLOCK, String(stored));
    return { block: stored, seeded: state.winner === undefined };
  });
  const repos = {
    meta: { get: async (k: string) => meta.get(k) },
    blocks: { minNumberSince, getByNumber: async () => undefined },
    // No owed range or blocked block holds transfer rows here (the fill-script probe finds nothing).
    gaps: { summary, blockedSummary, list: async () => [], listBlocked: async () => [] },
    tokenTransfers: { seedDeltaFloor, firstBlockInRange: async () => null },
  } as unknown as IExplorerRepositories;
  return { repos, meta, minNumberSince, summary, blockedSummary, seedDeltaFloor };
}

describe("readDeltaFloorInputs", () => {
  it("reads nothing past covered_from when nothing was ever pruned", async () => {
    const f = fakeFloorRepos({});
    expect(await readDeltaFloorInputs(f.repos)).toEqual({
      coveredFrom: undefined,
      firstBlockAtCoverage: null,
      oldestOwedBlock: null,
      oldestBlockedBlock: null,
    });
    expect(f.minNumberSince).not.toHaveBeenCalled();
    expect(f.summary).not.toHaveBeenCalled();
  });

  it("converts covered_from to its first indexed block and reads both ledgers", async () => {
    const f = fakeFloorRepos({
      meta: { [META_BALANCES_COVERED_FROM]: "1791000000" },
      firstAtCoverage: 77_900_000,
      oldestOwed: 76_600_000,
      oldestBlocked: 76_520_462,
    });
    expect(await readDeltaFloorInputs(f.repos)).toEqual({
      coveredFrom: "1791000000",
      firstBlockAtCoverage: 77_900_000,
      oldestOwedBlock: 76_600_000,
      oldestBlockedBlock: 76_520_462,
    });
    expect(f.minNumberSince).toHaveBeenCalledWith(1_791_000_000);
  });

  it("an unparseable covered_from still counts as pruned: no block term, the ledgers still bound D", async () => {
    const f = fakeFloorRepos({ meta: { [META_BALANCES_COVERED_FROM]: "soon" }, oldestOwed: 76_600_000 });
    const read = await readDeltaFloorInputs(f.repos);
    expect(read.firstBlockAtCoverage).toBeNull();
    expect(f.minNumberSince).not.toHaveBeenCalled();
    expect(computeDeltaFloor(read)).toBe(76_600_000);
  });
});

describe("ensureDeltaFloor", () => {
  it("seeds the computed floor once and reports it with its inputs", async () => {
    const f = fakeFloorRepos({
      meta: { [META_BALANCES_COVERED_FROM]: "1791000000" },
      firstAtCoverage: 77_900_000,
      oldestOwed: 76_600_000,
      oldestBlocked: 76_520_462,
    });
    const seed = await ensureDeltaFloor(f.repos);
    expect(seed.block).toBe(76_520_462);
    expect(seed.seeded).toBe(true);
    expect(seed.inputs?.oldestBlockedBlock).toBe(76_520_462);
    expect(f.seedDeltaFloor).toHaveBeenCalledWith(76_520_462);
    expect(f.meta.get(META_EXPLORER_DELTA_FLOOR_BLOCK)).toBe("76520462");
  });

  it("never re-seeds: a stored floor is returned untouched, even when the state has moved on", async () => {
    const f = fakeFloorRepos({
      meta: { [META_EXPLORER_DELTA_FLOOR_BLOCK]: "76520462", [META_BALANCES_COVERED_FROM]: "1792000000" },
      firstAtCoverage: 79_000_000,
    });
    expect(await ensureDeltaFloor(f.repos)).toEqual({ block: 76_520_462, seeded: false, inputs: null });
    expect(f.seedDeltaFloor).not.toHaveBeenCalled();
    expect(f.minNumberSince).not.toHaveBeenCalled();
  });

  it("a seeder that loses the race adopts the stored winner", async () => {
    const f = fakeFloorRepos({ meta: { [META_BALANCES_COVERED_FROM]: "1791000000" }, oldestOwed: 76_600_000, winner: 76_500_000 });
    expect(await ensureDeltaFloor(f.repos)).toMatchObject({ block: 76_500_000, seeded: false });
  });

  it("refuses to work from an unreadable stored floor", async () => {
    const f = fakeFloorRepos({ meta: { [META_EXPLORER_DELTA_FLOOR_BLOCK]: "-5" } });
    await expect(ensureDeltaFloor(f.repos)).rejects.toThrow(/not a block number/);
    expect(f.seedDeltaFloor).not.toHaveBeenCalled();
  });

  it("on the real SQLite store: 0 when never pruned, and it stays 0 once the pruner runs", async () => {
    const { explorer } = makeEnv();
    expect(await ensureDeltaFloor(explorer)).toMatchObject({ block: 0, seeded: true });
    await explorer.meta.setNumber(META_BALANCES_COVERED_FROM, 1_791_000_000);
    expect(await ensureDeltaFloor(explorer)).toEqual({ block: 0, seeded: false, inputs: null });
    expect(await explorer.meta.get(META_EXPLORER_DELTA_FLOOR_BLOCK)).toBe("0");
  });

  it("on the real SQLite store with covered_from present: the first indexed block at/after it", async () => {
    const { explorer } = makeEnv();
    const block = (number: number, ts: number) => ({
      number, hash: `0x${number}`, parentHash: null, ts, miner: null, gasUsed: "0", gasLimit: "0",
      baseFee: null, txCount: 0, nativeValue: "0", tokenTransferCount: 0, contractDeployments: 0,
      failedTxCount: 0, indexedAt: 1,
    });
    await explorer.blocks.upsertMany([block(77_899_999, 1_790_999_999), block(77_900_000, 1_791_000_000)]);
    await explorer.meta.setNumber(META_BALANCES_COVERED_FROM, 1_791_000_000);
    expect(await ensureDeltaFloor(explorer)).toMatchObject({ block: 77_900_000, seeded: true });
  });
});

describe("ensureDeltaFloor refuses to freeze D under fill-explorer-gap.mjs rows", () => {
  const TOKEN = "0x3333333333333333333333333333333333333333";
  const block = (number: number, ts: number) => ({
    number, hash: `0x${number}`, parentHash: null, ts, miner: null, gasUsed: "0", gasLimit: "0",
    baseFee: null, txCount: 1, nativeValue: "0", tokenTransferCount: 1, contractDeployments: 0,
    failedTxCount: 0, indexedAt: 1,
  });
  const transfer = (blockNumber: number) => ({
    chainId: 4663, txHash: `0xt${blockNumber}`, logIndex: 0, blockNumber, ts: 5_000, token: TOKEN,
    from: "0x1111111111111111111111111111111111111111", to: "0x2222222222222222222222222222222222222222",
    amount: "5", decimals: null, symbol: null, name: null, isMint: 0, isBurn: 0,
  });

  /**
   * The real SQLite store, owing `range` plus `blocked` (the adapter keeps no
   * gap ledger, so one is stood in).
   */
  function owing(range: [number, number], blocked: number[] = []) {
    const { explorer } = makeEnv();
    explorer.gaps.list = async () => [{ fromBlock: range[0], toBlock: range[1], createdTs: 1 }];
    explorer.gaps.summary = async () => ({
      ranges: 1, blocks: range[1] - range[0] + 1, oldestFrom: range[0], newestTo: range[1],
    });
    explorer.gaps.blockedSummary = async () => ({
      blocks: blocked.length,
      oldest: blocked.length > 0 ? Math.min(...blocked) : null,
      newest: blocked.length > 0 ? Math.max(...blocked) : null,
      fallbackHealed: 0,
      lastFallbackHealTs: null,
    });
    explorer.gaps.listBlocked = async () =>
      blocked.map((blockNumber) => ({ blockNumber, reason: "node lacks it", attempts: 1, firstFailedTs: 1, lastFailedTs: 1 }));
    return explorer;
  }

  it("(was wrong) stores nothing while an owed block above D holds transfer rows but no blocks row", async () => {
    const explorer = owing([76_600_000, 77_800_000]);
    await explorer.meta.setNumber(META_BALANCES_COVERED_FROM, 1_791_000_000);
    // What a pre-deploy `fill-explorer-gap.mjs --write` leaves behind: the
    // rows (their deltas already applied) and no blocks row. A D seeded at
    // 76,600,000 would let the heal apply those deltas a second time.
    await explorer.tokenTransfers.insertMany([transfer(76_600_150)]);

    await expect(ensureDeltaFloor(explorer)).rejects.toThrow(/owed block 76600150 already holds token_transfers rows/);
    expect(await explorer.meta.get(META_EXPLORER_DELTA_FLOOR_BLOCK)).toBeUndefined();
  });

  it("(was wrong) walks past blocks the healer committed to a stray one further up, and checks blocked blocks", async () => {
    // A chunk the healer committed before its separate gaps.advance has
    // blocks rows, so it is not the script's; the walk steps over it.
    const explorer = owing([76_600_000, 77_800_000]);
    await explorer.meta.setNumber(META_BALANCES_COVERED_FROM, 1_791_000_000);
    await explorer.blocks.upsertMany([block(76_600_000, 5_000), block(76_600_001, 5_001)]);
    await explorer.tokenTransfers.insertMany([transfer(76_600_000), transfer(76_600_001), transfer(76_600_500)]);
    await expect(ensureDeltaFloor(explorer)).rejects.toThrow(/owed block 76600500 /);

    const withBlocked = owing([76_600_000, 77_800_000], [76_520_462]);
    await withBlocked.meta.setNumber(META_BALANCES_COVERED_FROM, 1_791_000_000);
    await withBlocked.tokenTransfers.insertMany([transfer(76_520_462)]);
    await expect(ensureDeltaFloor(withBlocked)).rejects.toThrow(/owed block 76520462 /);
  });

  it("seeds as before when the only owed transfer rows belong to committed blocks", async () => {
    const explorer = owing([76_600_000, 77_800_000], [76_520_462]);
    await explorer.meta.setNumber(META_BALANCES_COVERED_FROM, 1_791_000_000);
    await explorer.blocks.upsertMany([block(76_600_000, 5_000)]);
    await explorer.tokenTransfers.insertMany([transfer(76_600_000)]);

    expect(await ensureDeltaFloor(explorer)).toMatchObject({ block: 76_520_462, seeded: true });
  });

  it("ignores the script's rows below the floor, where no delta is ever applied", async () => {
    // The script's own era (41.6M–42.0M) left rows without blocks rows; with
    // that range still owed, D stays at 50M and those blocks apply nothing.
    const explorer = owing([41_645_414, 41_982_286]);
    await explorer.meta.setNumber(META_BALANCES_COVERED_FROM, 1_791_000_000);
    await explorer.tokenTransfers.insertMany([transfer(41_700_000)]);

    expect(await ensureDeltaFloor(explorer)).toMatchObject({ block: 50_000_000, seeded: true });
  });
});

describe("balanceReseedRefusal (the backfillBalances guard)", () => {
  const base = { dbBackend: "postgres" as const, deltaFloorSet: false, retentionDays: 0, allowReseed: false };

  it("refuses on Postgres once the delta floor is set", () => {
    expect(balanceReseedRefusal({ ...base, deltaFloorSet: true })).toMatch(/block novelty/);
  });

  it("refuses on Postgres while retention prunes token_transfers", () => {
    expect(balanceReseedRefusal({ ...base, retentionDays: 7 })).toMatch(/EXPLORER_RETENTION_DAYS/);
  });

  it("allows a never-pruned Postgres store without a floor (a fresh cutover)", () => {
    expect(balanceReseedRefusal(base)).toBeNull();
  });

  it("EXPLORER_ALLOW_BALANCE_RESEED=1 overrides both reasons", () => {
    expect(balanceReseedRefusal({ ...base, deltaFloorSet: true, retentionDays: 7, allowReseed: true })).toBeNull();
  });

  it("leaves the SQLite rollback path as it was", () => {
    expect(balanceReseedRefusal({ ...base, dbBackend: "sqlite", deltaFloorSet: true, retentionDays: 7 })).toBeNull();
  });
});

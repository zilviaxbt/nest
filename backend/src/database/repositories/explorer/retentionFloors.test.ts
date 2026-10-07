import { describe, expect, it } from "vitest";

import {
  type RetentionFloorsRecord,
  type TableNumbers,
  META_EXPLORER_PRUNE_ENABLED,
  META_EXPLORER_RETENTION_FLOORS,
  META_EXPLORER_STORAGE_FLOORS,
  ZERO_TABLE_NUMBERS,
  isExplorerPruneEnabled,
  lengthenedTables,
  lowerForPolicy,
  mergePublish,
  parseLegacyLo,
  parseRetentionFloors,
  parseStorageFloors,
  retentionCutoff,
  retentionWindowSeconds,
  sameRecord,
  serializeRetentionFloors,
  writeViewFromMeta,
  writeViewOf,
} from "./retentionFloors";

/**
 * The retention floors record (Explorer Plan A PR-2, amendment A5): its
 * parsing fails open, the writer view adds storage floors and the ts cutoff
 * (A9), a publish only raises floors under one policy, and a longer window
 * lowers them, never below the storage floor.
 */

const nums = (logs: number, tt: number, nt: number, tx: number): TableNumbers => ({
  logs,
  token_transfers: tt,
  native_transfers: nt,
  transactions: tx,
});

const record = (over: Partial<RetentionFloorsRecord> = {}): RetentionFloorsRecord => ({
  policy: { days: 7, txMult: 2 },
  cutoffs: nums(1_000, 1_000, 1_000, 500),
  floors: nums(80_000_000, 80_000_000, 80_000_000, 74_000_000),
  at: 9_999,
  ...over,
});

describe("parsing", () => {
  it("round-trips a record through its JSON shape {policy, cutoffs, floors, at}", () => {
    const r = record();
    const raw = serializeRetentionFloors(r);
    expect(JSON.parse(raw)).toEqual({
      policy: { days: 7, txMult: 2 },
      cutoffs: { logs: 1_000, token_transfers: 1_000, native_transfers: 1_000, transactions: 500 },
      floors: { logs: 80_000_000, token_transfers: 80_000_000, native_transfers: 80_000_000, transactions: 74_000_000 },
      at: 9_999,
    });
    expect(parseRetentionFloors(raw)).toEqual(r);
  });

  it("treats an absent or damaged record as absent (fail open: store and show everything)", () => {
    const good = JSON.parse(serializeRetentionFloors(record())) as Record<string, unknown>;
    const damaged: unknown[] = [
      undefined,
      null,
      "",
      "not json",
      "[]",
      "42",
      JSON.stringify({ ...good, policy: undefined }),
      JSON.stringify({ ...good, policy: { days: -1, txMult: 2 } }),
      JSON.stringify({ ...good, policy: { days: 7, txMult: 0 } }),
      JSON.stringify({ ...good, floors: { logs: 1, token_transfers: 1, native_transfers: 1 } }),
      JSON.stringify({ ...good, floors: { ...(good.floors as object), logs: -5 } }),
      JSON.stringify({ ...good, floors: { ...(good.floors as object), logs: 1.5 } }),
      JSON.stringify({ ...good, cutoffs: { ...(good.cutoffs as object), transactions: "500" } }),
      JSON.stringify({ ...good, at: undefined }),
    ];
    for (const raw of damaged) expect(parseRetentionFloors(raw as string | undefined)).toBeUndefined();
  });

  it("reads storage floors per table, 0 for each one absent or unreadable", () => {
    expect(parseStorageFloors(undefined)).toEqual(ZERO_TABLE_NUMBERS);
    expect(parseStorageFloors("garbage")).toEqual(ZERO_TABLE_NUMBERS);
    expect(parseStorageFloors(JSON.stringify({ logs: 85_000_000, transactions: "x", other: 1 }))).toEqual(
      nums(85_000_000, 0, 0, 0),
    );
  });

  it("reads the cutover's legacy lo", () => {
    expect(parseLegacyLo(JSON.stringify({ c: 84_000_000, lo: 77_000_000, swappedAt: 1 }))).toBe(77_000_000);
    expect(parseLegacyLo(JSON.stringify({ c: 84_000_000 }))).toBeUndefined();
    expect(parseLegacyLo(undefined)).toBeUndefined();
  });
});

describe("writeViewOf: what a writer skips", () => {
  it("is max(retention floor, storage floor) per table plus the published cutoffs (A9)", () => {
    const view = writeViewOf(record(), nums(81_000_000, 0, 0, 0));
    expect(view.floors).toEqual(nums(81_000_000, 80_000_000, 80_000_000, 74_000_000));
    expect(view.cutoffs).toEqual(nums(1_000, 1_000, 1_000, 500));
  });

  it("is the storage floors alone, with no cutoff, before the first publish", () => {
    expect(writeViewOf(undefined, nums(0, 7, 0, 0))).toEqual({ floors: nums(0, 7, 0, 0), cutoffs: ZERO_TABLE_NUMBERS });
  });
});

describe("writeViewFromMeta: the operator's prune switch", () => {
  const values = (prune?: string) =>
    new Map<string, string>([
      [META_EXPLORER_RETENTION_FLOORS, serializeRetentionFloors(record())],
      [META_EXPLORER_STORAGE_FLOORS, JSON.stringify({ logs: 81_000_000 })],
      ...(prune === undefined ? [] : ([[META_EXPLORER_PRUNE_ENABLED, prune]] as Array<[string, string]>)),
    ]);

  it("applies the floors and cutoffs while pruning runs (switch absent or on)", () => {
    for (const prune of [undefined, "1", "on", "true", ""]) {
      expect(writeViewFromMeta(values(prune))).toEqual(writeViewOf(record(), nums(81_000_000, 0, 0, 0)));
    }
  });

  it("is the storage floors alone, with no cutoff, while the operator has paused pruning", () => {
    // Nothing is deleted while paused, so nothing is skipped either (finding write-2).
    for (const prune of ["0", "off", "false", "no", " Off "]) {
      expect(isExplorerPruneEnabled(prune)).toBe(false);
      expect(writeViewFromMeta(values(prune))).toEqual({ floors: nums(81_000_000, 0, 0, 0), cutoffs: ZERO_TABLE_NUMBERS });
    }
  });
});

describe("windows and cutoffs", () => {
  it("are the pruner's own arithmetic: days for the base tables, ⌊days × txMult × 86400⌋ for transactions", () => {
    const p = { days: 7, txMult: 1.5 };
    expect(retentionWindowSeconds(p, "logs")).toBe(7 * 86_400);
    expect(retentionWindowSeconds(p, "token_transfers")).toBe(7 * 86_400);
    expect(retentionWindowSeconds(p, "native_transfers")).toBe(7 * 86_400);
    expect(retentionWindowSeconds(p, "transactions")).toBe(Math.floor(7 * 1.5 * 86_400));
    const now = 3_000_000;
    expect(retentionCutoff(p, "logs", now)).toBe(now - 7 * 86_400);
    expect(retentionCutoff(p, "transactions", now)).toBe(now - Math.floor(7 * 1.5 * 86_400));
  });

  it("are infinite when retention is off (days 0): nothing is ever past it", () => {
    expect(retentionWindowSeconds({ days: 0, txMult: 2 }, "logs")).toBe(Infinity);
    expect(retentionCutoff({ days: 0, txMult: 2 }, "transactions", 1)).toBe(-Infinity);
  });

  it("lengthenedTables names exactly the tables whose window grew", () => {
    const base = { days: 7, txMult: 2 };
    expect(lengthenedTables(base, base)).toEqual([]);
    expect(lengthenedTables(base, { days: 14, txMult: 2 })).toEqual([
      "logs",
      "token_transfers",
      "native_transfers",
      "transactions",
    ]);
    // txMult 2 -> 3 lengthens only transactions.
    expect(lengthenedTables(base, { days: 7, txMult: 3 })).toEqual(["transactions"]);
    // Shorter windows lengthen nothing.
    expect(lengthenedTables(base, { days: 3, txMult: 2 })).toEqual([]);
    // 14 days at 1x vs 7 days at 2x: base tables grew, transactions stayed at 14 days.
    expect(lengthenedTables(base, { days: 14, txMult: 1 })).toEqual(["logs", "token_transfers", "native_transfers"]);
    // Retention off is the longest window of all.
    expect(lengthenedTables(base, { days: 0, txMult: 2 })).toHaveLength(4);
    expect(lengthenedTables({ days: 0, txMult: 2 }, { days: 0, txMult: 2 })).toEqual([]);
  });
});

describe("lowerForPolicy (amendment A5)", () => {
  it("lowers a lengthened table to min(stored, computed), never below its storage floor, and keeps `at`", () => {
    const prev = record();
    const next = lowerForPolicy(
      prev,
      { days: 14, txMult: 2 },
      {
        logs: { cutoff: 400, floor: 74_000_000 },
        token_transfers: { cutoff: 400, floor: 74_000_000 },
        native_transfers: { cutoff: 400, floor: 74_000_000 },
        transactions: { cutoff: 100, floor: 68_000_000 },
      },
      nums(76_000_000, 0, 0, 0),
    );
    expect(next.policy).toEqual({ days: 14, txMult: 2 });
    // logs clamped at its storage floor (leaves below it are gone).
    expect(next.floors).toEqual(nums(76_000_000, 74_000_000, 74_000_000, 68_000_000));
    expect(next.cutoffs).toEqual(nums(400, 400, 400, 100));
    expect(next.at).toBe(prev.at);
  });

  it("txMult 2 -> 3 lowers only the transactions floor", () => {
    const prev = record();
    const next = lowerForPolicy(prev, { days: 7, txMult: 3 }, { transactions: { cutoff: 200, floor: 70_000_000 } }, ZERO_TABLE_NUMBERS);
    expect(next.floors).toEqual(nums(80_000_000, 80_000_000, 80_000_000, 70_000_000));
    expect(next.cutoffs).toEqual(nums(1_000, 1_000, 1_000, 200));
  });

  it("never raises: a computed floor above the stored one keeps the stored one", () => {
    const next = lowerForPolicy(record(), { days: 14, txMult: 2 }, {
      logs: { cutoff: 5_000, floor: 90_000_000 },
      token_transfers: { cutoff: 5_000, floor: 90_000_000 },
      native_transfers: { cutoff: 5_000, floor: 90_000_000 },
      transactions: { cutoff: 5_000, floor: 90_000_000 },
    }, ZERO_TABLE_NUMBERS);
    expect(next.floors).toEqual(record().floors);
    expect(next.cutoffs).toEqual(record().cutoffs);
  });

  it("retention off lowers every floor to its storage floor and every cutoff to 0", () => {
    const off = { cutoff: -Infinity, floor: 0 };
    const next = lowerForPolicy(
      record(),
      { days: 0, txMult: 2 },
      { logs: off, token_transfers: off, native_transfers: off, transactions: off },
      nums(0, 0, 3, 0),
    );
    expect(next.floors).toEqual(nums(0, 0, 3, 0));
    expect(next.cutoffs).toEqual(ZERO_TABLE_NUMBERS);
    expect(Number.isFinite(next.cutoffs.logs)).toBe(true);
  });

  it("refuses to guess a lengthened table it was given no floor for", () => {
    expect(() => lowerForPolicy(record(), { days: 14, txMult: 2 }, {}, ZERO_TABLE_NUMBERS)).toThrow(/no floor computed/);
  });
});

describe("mergePublish", () => {
  it("first publish: the drained tables' computed floors, others 0", () => {
    const r = mergePublish(undefined, { days: 7, txMult: 2 }, { logs: { cutoff: 100, floor: 5 } }, ZERO_TABLE_NUMBERS, 777);
    expect(r).toEqual({ policy: { days: 7, txMult: 2 }, cutoffs: nums(100, 0, 0, 0), floors: nums(5, 0, 0, 0), at: 777 });
  });

  it("same policy: per-table max, so a floor never moves down (monotone), and `at` follows a raise", () => {
    const prev = record();
    const lower = mergePublish(prev, prev.policy, { logs: { cutoff: 900, floor: 79_000_000 } }, ZERO_TABLE_NUMBERS, 20_000);
    expect(lower.floors).toEqual(prev.floors);
    expect(lower.cutoffs).toEqual(prev.cutoffs);
    expect(lower.at).toBe(prev.at);
    expect(sameRecord(lower, prev)).toBe(true);

    const higher = mergePublish(prev, prev.policy, { transactions: { cutoff: 600, floor: 74_100_000 } }, ZERO_TABLE_NUMBERS, 20_000);
    expect(higher.floors).toEqual(nums(80_000_000, 80_000_000, 80_000_000, 74_100_000));
    expect(higher.cutoffs.transactions).toBe(600);
    expect(higher.at).toBe(20_000);
  });

  it("leaves a table whose drain did not complete exactly where it was", () => {
    const prev = record();
    const r = mergePublish(prev, prev.policy, { logs: { cutoff: 2_000, floor: 81_000_000 } }, ZERO_TABLE_NUMBERS, 1);
    expect(r.floors).toEqual(nums(81_000_000, 80_000_000, 80_000_000, 74_000_000));
    expect(r.cutoffs).toEqual(nums(2_000, 1_000, 1_000, 500));
  });

  it("floors a published table at its storage floor", () => {
    const r = mergePublish(undefined, { days: 7, txMult: 2 }, { logs: { cutoff: 100, floor: 5 } }, nums(9, 0, 0, 0), 1);
    expect(r.floors.logs).toBe(9);
  });
});

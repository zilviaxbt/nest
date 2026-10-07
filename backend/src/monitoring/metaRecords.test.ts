import { describe, expect, it, vi } from "vitest";

import {
  ChangeGatedRecord,
  META_RECORD_MIN_INTERVAL_MS,
  nextListingsRecord,
  parseExplorerHealerRecord,
  parseExplorerPartitionsRecord,
  parseListingsRefreshRecord,
  parsePartitionMiss,
} from "./metaRecords";

const T = 1_790_809_917_000;

function store() {
  const writes: Array<[string, string]> = [];
  return { writes, meta: { set: vi.fn(async (k: string, v: string) => void writes.push([k, v])) } };
}

describe("ChangeGatedRecord", () => {
  it("two identical offers write once, whatever the gap between them", async () => {
    const s = store();
    const r = new ChangeGatedRecord<{ a: number }>(s.meta, "k");
    expect(await r.offer({ a: 1 }, T)).toBe(true);
    expect(await r.offer({ a: 1 }, T + 10 * META_RECORD_MIN_INTERVAL_MS)).toBe(false);
    expect(s.writes).toEqual([["k", '{"a":1}']]);
  });

  it("a change inside the floor is held back, then written by the next offer past it", async () => {
    const s = store();
    const r = new ChangeGatedRecord<{ a: number }>(s.meta, "k");
    await r.offer({ a: 1 }, T);
    expect(await r.offer({ a: 2 }, T + META_RECORD_MIN_INTERVAL_MS - 1)).toBe(false);
    expect(await r.offer({ a: 2 }, T + META_RECORD_MIN_INTERVAL_MS)).toBe(true);
    expect(s.writes.map(([, v]) => v)).toEqual(['{"a":1}', '{"a":2}']);
  });

  it("stamps the write time without letting it count as a change; keepalive only when asked", async () => {
    const s = store();
    const r = new ChangeGatedRecord<{ a: number }>(s.meta, "k", { stampField: "updatedAt", keepaliveMs: 60_000 });
    await r.offer({ a: 1 }, T);
    expect(await r.offer({ a: 1 }, T + 61_000)).toBe(false);
    expect(await r.offer({ a: 1 }, T + 61_000, { keepalive: true })).toBe(true);
    expect(await r.offer({ a: 1 }, T + 100_000, { keepalive: true })).toBe(false);
    expect(s.writes.map(([, v]) => JSON.parse(v) as unknown)).toEqual([
      { a: 1, updatedAt: T },
      { a: 1, updatedAt: T + 61_000 },
    ]);
  });

  it("a failed write is retried at the floor and reported, never thrown", async () => {
    const errors: unknown[] = [];
    const set = vi.fn(async () => {
      throw new Error("down");
    });
    const r = new ChangeGatedRecord<{ a: number }>({ set }, "k", { onError: (e) => errors.push(e) });
    expect(await r.offer({ a: 1 }, T)).toBe(false);
    expect(await r.offer({ a: 1 }, T + 1_000)).toBe(false);
    expect(set).toHaveBeenCalledTimes(1);
    expect(await r.offer({ a: 1 }, T + META_RECORD_MIN_INTERVAL_MS)).toBe(false);
    expect(set).toHaveBeenCalledTimes(2);
    expect(errors).toHaveLength(2);
  });
});

describe("record parsers", () => {
  it("read a healer record and refuse anything malformed", () => {
    const ok = { active: false, lastLag: 812, range: { from: 1, to: 9 }, healedBlocksTotal: 64, updatedAt: T };
    // A record from before the blocked-block ledger existed parses with a zero count.
    expect(parseExplorerHealerRecord(JSON.stringify(ok))).toEqual({
      ...ok,
      blockedBlocks: 0,
      fallbackHealedBlocks: 0,
      lastFallbackHealAt: null,
    });
    expect(
      parseExplorerHealerRecord(JSON.stringify({ ...ok, fallbackHealedBlocks: 7, lastFallbackHealAt: T })),
    ).toMatchObject({ fallbackHealedBlocks: 7, lastFallbackHealAt: T });
    expect(parseExplorerHealerRecord(JSON.stringify({ ...ok, blockedBlocks: 7 }))!.blockedBlocks).toBe(7);
    expect(parseExplorerHealerRecord(JSON.stringify({ ...ok, range: null, lastLag: null }))).toMatchObject({
      range: null,
      lastLag: null,
    });
    for (const bad of [undefined, "", "not json", "[]", "null", JSON.stringify({ ...ok, active: "yes" }), JSON.stringify({ ...ok, updatedAt: null })]) {
      expect(parseExplorerHealerRecord(bad)).toBeNull();
    }
  });

  it("read a listings record and refuse an unknown outcome", () => {
    const ok = { lastRunAt: T, lastOutcome: "skipped-no-rate", lastOkAt: T - 60_000, rows: 129_393, consecutiveSkips: 3 };
    expect(parseListingsRefreshRecord(JSON.stringify(ok))).toEqual(ok);
    expect(parseListingsRefreshRecord(JSON.stringify({ ...ok, lastOutcome: "maybe" }))).toBeNull();
    expect(parseListingsRefreshRecord(JSON.stringify({ ...ok, consecutiveSkips: "3" }))).toBeNull();
    expect(parseListingsRefreshRecord(undefined)).toBeNull();
  });
});

describe("nextListingsRecord", () => {
  it("a skip keeps the last good rows and time and lengthens the streak; ok resets it", () => {
    const first = nextListingsRecord(null, "ok", 129_393, T);
    expect(first).toEqual({ lastRunAt: T, lastOutcome: "ok", lastOkAt: T, rows: 129_393, consecutiveSkips: 0 });
    const skip1 = nextListingsRecord(first, "skipped-no-rate", null, T + 30_000);
    const skip2 = nextListingsRecord(skip1, "error", null, T + 60_000);
    expect(skip2).toEqual({ lastRunAt: T + 60_000, lastOutcome: "error", lastOkAt: T, rows: 129_393, consecutiveSkips: 2 });
    expect(nextListingsRecord(skip2, "ok", 129_400, T + 90_000)).toMatchObject({ consecutiveSkips: 0, rows: 129_400 });
    expect(nextListingsRecord(null, "refused-empty", null, T)).toEqual({
      lastRunAt: T,
      lastOutcome: "refused-empty",
      lastOkAt: null,
      rows: null,
      consecutiveSkips: 1,
    });
  });
});

describe("ChangeGatedRecord.write (the partition manager's durable intent)", () => {
  it("writes at once whatever the floor or the content, throws on failure, and counts as the last write", async () => {
    const s = store();
    const r = new ChangeGatedRecord<{ a: number }>(s.meta, "k", { stampField: "updatedAt" });
    await r.offer({ a: 1 }, T);
    await r.write({ a: 1 }, T + 1);
    expect(s.writes.map(([, v]) => JSON.parse(v) as unknown)).toEqual([{ a: 1, updatedAt: T }, { a: 1, updatedAt: T + 1 }]);
    expect(await r.offer({ a: 1 }, T + 10 * META_RECORD_MIN_INTERVAL_MS)).toBe(false);
    const failing = new ChangeGatedRecord<{ a: number }>({ set: async () => Promise.reject(new Error("down")) }, "k");
    await expect(failing.write({ a: 2 }, T)).rejects.toThrow("down");
  });
});

describe("parseExplorerPartitionsRecord / parsePartitionMiss (Explorer Plan A PR-3)", () => {
  const table = {
    mode: "partitioned",
    leaves: 3,
    lowestLo: null,
    highestHi: 86_000_000,
    runwayBlocks: 3_700_000,
    runwayHours: 102.8,
    retentionFloor: 0,
    storageFloor: 0,
    storageFloorAt: null,
    detachPending: { leaf: "logs_legacy", since: T },
    legacy: { attached: true, c: 84_000_000, bytes: 9, xidAge: 5 },
    bytes: 99,
    violations: ["x"],
    blockedBy: ["window"],
    next: { leaf: "logs_legacy", hi: 84_000_000, eligibleSince: null, floorSince: T - 60_000 },
    detached: [{ leaf: "logs_legacy", lo: null, hi: 84_000_000, at: T, state: "detaching" }, { leaf: 5 }],
    staleCheck: { c: 1, validated: true, distance: 2, level: "bogus" },
    copyback: ["logs_p0090", 7],
  };
  const raw = (over: Record<string, unknown> = {}) =>
    JSON.stringify({
      enabled: true, width: 1_000_000, ahead: 3, head: 82_300_000, retentionDays: 7, pruneEnabled: true, floorsAt: null,
      floorsHeld: false, floorsRefused: [], rosterViolations: [], tables: { logs: table, junk: { mode: "nope" } },
      lastPassAt: T, lastError: null, recentEvents: [{ at: T, table: "logs", action: "create", leaf: "logs_p0084", lo: 84e6, hi: 85e6, detail: null }, { at: "x" }],
      updatedAt: T, ...over,
    });

  it("reads a record back, dropping malformed parts instead of the whole record", () => {
    const r = parseExplorerPartitionsRecord(raw());
    expect(r?.tables.junk).toBeUndefined();
    expect(r?.tables.logs).toMatchObject({
      mode: "partitioned",
      detachPending: { leaf: "logs_legacy", since: T },
      detached: [{ leaf: "logs_legacy", lo: null, hi: 84_000_000, at: T, state: "detaching" }],
      staleCheck: { c: 1, validated: true, distance: 2, level: "none" },
      copyback: ["logs_p0090"],
      next: { leaf: "logs_legacy", hi: 84_000_000, eligibleSince: null, floorSince: T - 60_000 },
    });
    expect(r?.recentEvents).toHaveLength(1);
    // A `next` written before the grace kept its own clock reads floorSince as null.
    const older = parseExplorerPartitionsRecord(raw({ tables: { logs: { ...table, next: { leaf: "logs_legacy", hi: 84_000_000, eligibleSince: null } } } }));
    expect(older?.tables.logs.next).toEqual({ leaf: "logs_legacy", hi: 84_000_000, eligibleSince: null, floorSince: null });
  });

  it("refuses a record without its core fields", () => {
    expect(parseExplorerPartitionsRecord(null)).toBeNull();
    expect(parseExplorerPartitionsRecord("not json")).toBeNull();
    expect(parseExplorerPartitionsRecord(raw({ enabled: "yes" }))).toBeNull();
    expect(parseExplorerPartitionsRecord(raw({ width: 0 }))).toBeNull();
    expect(parseExplorerPartitionsRecord(raw({ tables: [] }))).toBeNull();
    expect(parseExplorerPartitionsRecord(raw({ updatedAt: null }))).toBeNull();
  });

  it("the miss stamp: JSON with table and block, or a bare number", () => {
    expect(parsePartitionMiss(JSON.stringify({ at: T, table: "logs", block: 5 }))).toEqual({ at: T, table: "logs", block: 5 });
    expect(parsePartitionMiss(String(T))).toEqual({ at: T, table: null, block: null });
    expect(parsePartitionMiss("")).toBeNull();
    expect(parsePartitionMiss("{}")).toBeNull();
  });
});

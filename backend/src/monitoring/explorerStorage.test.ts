import { describe, expect, it } from "vitest";

import { buildExplorerStorage, FLOORS_HELD_ISSUE } from "./explorerStorage";
import type { ExplorerPartitionsRecord, PartitionTableStatus } from "./metaRecords";
import { EXPLORER_STORAGE_CAPABILITY } from "./RoleRosterReporter";
import type { RoleRosterEntry } from "./types";

/** The signals of design §7 and amendment A4, from the manager's record. */

const NOW = Date.UTC(2026, 9, 8, 13, 0, 0);
const W = 1_000_000;

function table(over: Partial<PartitionTableStatus> = {}): PartitionTableStatus {
  return {
    mode: "partitioned",
    leaves: 11,
    lowestLo: 84e6,
    highestHi: 94e6,
    runwayBlocks: 3_500_000,
    runwayHours: 97.2,
    retentionFloor: 88e6,
    storageFloor: 84e6,
    storageFloorAt: NOW - 3_600_000,
    detachPending: null,
    legacy: null,
    bytes: 10_000,
    violations: [],
    blockedBy: [],
    next: null,
    detached: [],
    staleCheck: null,
    copyback: [],
    ...over,
  };
}

function record(over: Partial<ExplorerPartitionsRecord> = {}, tables: Record<string, Partial<PartitionTableStatus>> = {}): ExplorerPartitionsRecord {
  const base = ["logs", "token_transfers", "native_transfers", "transactions"];
  return {
    enabled: true,
    width: W,
    ahead: 3,
    head: 90_500_000,
    retentionDays: 7,
    pruneEnabled: true,
    floorsAt: Math.floor(NOW / 1000) - 60,
    floorsHeld: false,
    floorsRefused: [],
    rosterViolations: [],
    tables: Object.fromEntries(base.map((t) => [t, table(tables[t])])),
    lastPassAt: NOW - 60_000,
    lastError: null,
    recentEvents: [],
    updatedAt: NOW - 60_000,
    ...over,
  };
}

const roster = (role: string, caps: string[], stale = false): RoleRosterEntry => ({
  role, host: "h", box: "b", pid: 1, nodeVersion: "v22", startedAt: 0, jobs: [], capabilities: caps, updatedAt: NOW, stale,
});

const build = (r: ExplorerPartitionsRecord | null, extra: Partial<Parameters<typeof buildExplorerStorage>[0]> = {}) =>
  buildExplorerStorage({ record: r, miss: null, roster: [], nowMs: NOW, ...extra });

const levels = (s: ReturnType<typeof build>) => (s?.issues ?? []).map((i) => `${i.level}:${(i as { key?: string }).key}`);

describe("buildExplorerStorage", () => {
  it("no record and no miss: nothing to show (an explorer build without the manager)", () => {
    expect(build(null)).toBeNull();
  });

  it("today's plain store: one quiet line, no signals", () => {
    const s = build(record({}, Object.fromEntries(["logs", "token_transfers", "native_transfers", "transactions"].map((t) => [t, { mode: "plain", leaves: 0, runwayBlocks: null, runwayHours: null }]))));
    expect(s?.mode).toBe("plain");
    expect(s?.issues).toEqual([]);
    expect(s?.line).toBe("Explorer storage · plain tables · partition manager idle");
  });

  it("partitioned and healthy: the line names the shortest runway and the next retirement with what holds it", () => {
    const s = build(record({}, { logs: { next: { leaf: "logs_p0084", hi: 85e6, eligibleSince: NOW - 3_600_000, floorSince: NOW - 4_000_000 }, blockedBy: ["window"] } }));
    expect(s?.issues).toEqual([]);
    expect(s?.line).toBe("Explorer storage · 4 of 4 tables partitioned · runway 97.2 h · next retirement logs_p0084 (held: window)");
  });

  it("runway: critical under 12 h, warning under 1.5 leaves", () => {
    expect(levels(build(record({}, { logs: { runwayHours: 11.9, runwayBlocks: 428_000 } })))).toEqual(["critical:runway:logs"]);
    expect(levels(build(record({}, { logs: { runwayHours: 40, runwayBlocks: 1_400_000 } })))).toEqual(["warn:runway:logs"]);
  });

  it("a missing partition in the last 10 minutes is critical, record or not; older is quiet", () => {
    const miss = { at: NOW - 9 * 60_000, table: "logs", block: 96_000_005 };
    expect(levels(build(record(), { miss }))).toEqual(["critical:miss"]);
    expect(build(record(), { miss })?.issues[0].message).toContain("logs block 96,000,005");
    expect(levels(build(null, { miss }))).toEqual(["critical:miss"]);
    expect(levels(build(record(), { miss: { ...miss, at: NOW - 11 * 60_000 } }))).toEqual([]);
  });

  it("invariant violations and floor refusals are critical; the chain-time hold is critical too (healthSummary may downgrade it)", () => {
    expect(levels(build(record({}, { logs: { violations: ["logs_p0085: missing index logs_p0085_pkey", "x"] } })))).toEqual(["critical:invariants:logs"]);
    expect(levels(build(record({ floorsRefused: ["logs"] })))).toEqual(["critical:floors-refused"]);
    expect(levels(build(record({ floorsHeld: true })))).toEqual([`critical:${FLOORS_HELD_ISSUE}`]);
  });

  it("a floor refusal or a chain-time hold says nothing while the prune switch or retention is off (reviews dorm-1, ops-2)", () => {
    // Floors do not rise with either off, so what the pruner found before is no news:
    // a switch turned off during a node stall used to keep the hold paging for good.
    for (const over of [{ pruneEnabled: false }, { pruneEnabled: null }, { retentionDays: 0 }]) {
      expect(levels(build(record({ floorsHeld: true, floorsRefused: ["logs"], ...over })))).toEqual([]);
    }
  });

  it("stale cutover CHECK on a plain table: critical under 300k, warning under 600k", () => {
    const plain = (distance: number) => ({ mode: "plain" as const, staleCheck: { c: 83e6, validated: true, distance, level: "none" as const } });
    expect(levels(build(record({}, { logs: plain(250_000) })))).toEqual(["critical:stale-check:logs"]);
    expect(levels(build(record({}, { logs: plain(550_000) })))).toEqual(["warn:stale-check:logs"]);
    expect(levels(build(record({}, { logs: plain(700_000) })))).toEqual([]);
  });

  it("warnings: a detach pending over 1 h, a leaf eligible over 24 h but held, stale floors with pruning on, an old legacy xid, a stale record", () => {
    expect(levels(build(record({}, { logs: { detachPending: { leaf: "logs_legacy", since: NOW - 61 * 60_000 } } })))).toEqual(["warn:pending:logs"]);
    expect(levels(build(record({}, { logs: { next: { leaf: "logs_legacy", hi: 84e6, eligibleSince: NOW - 25 * 3_600_000, floorSince: NOW - 26 * 3_600_000 }, blockedBy: ["consumer:explorerRelBlock"] } })))).toEqual(["warn:held:logs"]);
    expect(levels(build(record({ floorsAt: Math.floor(NOW / 1000) - 31 * 60 })))).toEqual(["warn:floors-stale"]);
    expect(levels(build(record({ floorsAt: Math.floor(NOW / 1000) - 31 * 60, pruneEnabled: false })))).toEqual([]);
    expect(levels(build(record({}, { transactions: { legacy: { attached: true, c: 84e6, bytes: 1, xidAge: 151_000_000 } } })))).toEqual(["warn:xid:transactions"]);
    const stale = build(record({ lastPassAt: NOW - 16 * 60_000, updatedAt: NOW - 16 * 60_000 }));
    expect(levels(stale)).toEqual(["warn:stale"]);
    expect(stale?.line).toBe("Explorer storage · partition manager not reporting (last pass 16 min ago)");
    // A record without lastPassAt is judged on its write time.
    expect(levels(build(record({ lastPassAt: null, updatedAt: NOW - 16 * 60_000 })))).toEqual(["warn:stale"]);
  });

  it("freshness follows the last finished pass, not the last write; a stale record's runway is projected to now (review ops-3)", () => {
    // Every pass has failed for 30 h while the record kept being rewritten: it is stale all the
    // same, and logs' 40 h of leaves at the last good pass are about 10 h now, which pages.
    const s = build(record({ lastPassAt: NOW - 30 * 3_600_000, updatedAt: NOW - 60_000 }, { logs: { runwayHours: 40, runwayBlocks: 1_440_000 } }));
    expect(s?.fresh).toBe(false);
    expect(levels(s)).toEqual(["warn:stale", "critical:runway:logs"]);
    expect(s?.issues[0].message).toBe("Explorer partition manager not reporting — its last finished pass was 30 h ago");
    expect(s?.issues[1].message).toBe("Explorer partitions: logs has 10 h of leaves above the head (under 12 h) (projected: no pass for 30 h)");
    // The other tables' 97.2 h project to 67.2 h: quiet. Twenty minutes stale, logs' runway only warns.
    const w = build(record({ lastPassAt: NOW - 20 * 60_000 }, { logs: { runwayHours: 40, runwayBlocks: 1_510_000 } }));
    expect(levels(w)).toEqual(["warn:stale", "warn:runway:logs"]);
    expect(w?.issues[1].message).toContain("1,498,000 blocks");
  });

  it("amendment A4: a fresh roster record without explorer-storage/2 is critical while any table is partitioned", () => {
    const old = [roster("api", []), roster("indexer", [EXPLORER_STORAGE_CAPABILITY]), roster("explorer", [], true)];
    const s = build(record(), { roster: old });
    expect(levels(s)).toEqual(["critical:roster"]);
    expect(s?.issues[0].message).toContain("api runs a build without explorer-storage/2");
    expect(levels(build(record({ rosterViolations: ["indexer"] })))).toEqual(["critical:roster"]);
    const plain = record({}, Object.fromEntries(["logs", "token_transfers", "native_transfers", "transactions"].map((t) => [t, { mode: "plain" }])));
    expect(levels(build(plain, { roster: old }))).toEqual([]);
  });

  it("the line names a cutover CHECK on a plain table and a copy-back in progress (A4, A3)", () => {
    const plain = Object.fromEntries(["logs", "token_transfers", "native_transfers", "transactions"].map((t) => [t, { mode: "plain" as const }]));
    const withCheck = record({}, { ...plain, logs: { mode: "plain", staleCheck: { c: 84e6, validated: false, distance: 1_700_000, level: "none" } } });
    expect(build(withCheck)?.line).toBe("Explorer storage · plain tables · cutover CHECK on logs (C 84,000,000)");
    const copy = record({}, { ...plain, transactions: { mode: "plain", copyback: ["transactions_p0085"] } });
    expect(build(copy)?.line).toBe("Explorer storage · plain tables · copy-back in progress (transactions)");
  });

  it("a disabled manager says so in the line", () => {
    expect(build(record({ enabled: false }))?.line).toContain("manager disabled (no DDL)");
  });
});

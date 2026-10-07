/**
 * The "Explorer storage" view of the ops snapshot (Explorer Plan A PR-3,
 * design §7): the partition manager's status record, CoreIndexer's
 * missing-partition stamp and the fleet roster, turned into a one-line
 * dashboard summary and the signals the manager's state raises. Pure.
 *
 * Severities (design §7; only criticals page, owner ruling):
 *   critical  runway under 12 h (projected to now when no pass finished for
 *             15 min); a window failed on a missing partition in the last 10
 *             minutes; a leaf failing its invariants; a cutover CHECK on a
 *             still-plain table under 300 k blocks from the head; retention
 *             floors refused by the block-distance check or held by the
 *             chain-time check, while retention and the prune switch are on;
 *             a fresh roster record without explorer-storage/2 while any
 *             table is partitioned (amendment A4)
 *   warn      runway under 1.5 leaves; a detach pending over 1 h; a leaf
 *             eligible over 24 h but held; floors older than 30 min while
 *             retention and the prune switch are on; no pass finished for 15
 *             min; a cutover CHECK under 600 k blocks; legacy relfrozenxid age
 *             over 150 M
 * The copy of every message and of the line is proposed, pending the
 * owner's ruling.
 */
import {
  EXPLORER_PARTITIONS_STALE_MS,
  type ExplorerPartitionsRecord,
  PARTITION_MISS_CRITICAL_MS,
} from "./metaRecords";
import { EXPLORER_STORAGE_CAPABILITY } from "./RoleRosterReporter";
import type { ExplorerStorageMetrics, ExplorerStorageTableMetrics, RoleRosterEntry } from "./types";

export const RUNWAY_CRITICAL_HOURS = 12;
export const RUNWAY_WARN_LEAVES = 1.5;
export const DETACH_PENDING_WARN_MS = 60 * 60_000;
export const ELIGIBLE_HELD_WARN_MS = 24 * 60 * 60_000;
export const FLOORS_STALE_WARN_MS = 30 * 60_000;
export const LEGACY_XID_AGE_WARN = 150_000_000;
export const STALE_CHECK_CRITICAL_DISTANCE = 300_000;
export const STALE_CHECK_WARN_DISTANCE = 600_000;
/** Issue key of the chain-time hold, which healthSummary may downgrade when another alert already explains it. */
export const FLOORS_HELD_ISSUE = "floors-held";
/** The manager's own runway assumption (CHAIN_BLOCKS_PER_HOUR, 36,000): the head a stale record's runway is projected with. */
const CHAIN_BLOCKS_PER_SECOND = 10;

export interface ExplorerStorageInput {
  readonly record: ExplorerPartitionsRecord | null;
  readonly miss: { at: number; table: string | null; block: number | null } | null;
  readonly roster: readonly RoleRosterEntry[];
  readonly nowMs: number;
}

export type StorageIssue = ExplorerStorageMetrics["issues"][number] & { key: string };

function duration(ms: number): string {
  const min = Math.max(0, Math.round(ms / 60_000));
  if (min < 90) return `${min} min`;
  const h = Math.round(min / 6) / 10;
  if (h < 48) return `${h} h`;
  return `${Math.round(h / 2.4) / 10} d`;
}

const fmt = (n: number): string => n.toLocaleString("en-US");

/** The snapshot section, or null when there is neither a record nor a miss stamp to show. */
export function buildExplorerStorage(input: ExplorerStorageInput): (ExplorerStorageMetrics & { issues: StorageIssue[] }) | null {
  const { record, miss, roster, nowMs } = input;
  const issues: StorageIssue[] = [];
  const recentMiss = miss !== null && nowMs - miss.at <= PARTITION_MISS_CRITICAL_MS;
  if (recentMiss) {
    issues.push({
      key: "miss",
      level: "critical",
      message:
        `Explorer partitions: a window failed on a missing partition ${duration(nowMs - miss.at)} ago` +
        (miss.table ? ` (${miss.table}${miss.block !== null ? ` block ${fmt(miss.block)}` : ""})` : "") +
        " — the live tail stalls until the leaf exists",
    });
  }
  if (!record) {
    if (!recentMiss) return null;
    return {
      reporting: false,
      fresh: false,
      ageMs: null,
      enabled: false,
      mode: "unknown",
      width: null,
      tables: [],
      lastMissAt: miss?.at ?? null,
      lastError: null,
      line: "Explorer storage · partition manager not reporting",
      issues,
    };
  }

  // Fresh means the manager finishes passes, not only that the record was
  // written: a pass that fails writes nothing, and a DETACH's intent is
  // written mid-pass (review ops-3).
  const ageMs = Math.max(0, nowMs - (record.lastPassAt ?? record.updatedAt));
  const fresh = ageMs <= EXPLORER_PARTITIONS_STALE_MS;
  const tables: ExplorerStorageTableMetrics[] = Object.entries(record.tables).map(([table, t]) => ({
    table,
    mode: t.mode,
    leaves: t.leaves,
    runwayBlocks: t.runwayBlocks,
    runwayHours: t.runwayHours,
    bytes: t.bytes,
    next: t.next?.leaf ?? null,
    heldBy: t.blockedBy,
    detachPendingSince: t.detachPending?.since ?? null,
    violations: t.violations,
    staleCheck: t.staleCheck ? { c: t.staleCheck.c, distance: t.staleCheck.distance, level: t.staleCheck.level } : null,
    copyback: t.copyback,
  }));
  const partitioned = tables.filter((t) => t.mode === "partitioned");
  const plain = tables.filter((t) => t.mode === "plain");
  const mode: ExplorerStorageMetrics["mode"] =
    tables.length === 0
      ? "unknown"
      : partitioned.length === tables.length
        ? "partitioned"
        : plain.length === tables.length
          ? "plain"
          : "mixed";

  if (!fresh) {
    issues.push({
      key: "stale",
      level: "warn",
      message: `Explorer partition manager not reporting — its last finished pass was ${duration(ageMs)} ago`,
    });
  }
  for (const [table, t] of Object.entries(record.tables)) {
    if (t.mode === "partitioned" && t.runwayHours !== null && t.runwayBlocks !== null) {
      // A stale record's runway is projected to now: the head moved on while
      // no pass measured it, and a manager whose passes stopped must still page
      // before its leaves run out (review ops-3, design §5.7).
      const hours = fresh ? t.runwayHours : t.runwayHours - ageMs / 3_600_000;
      const blocks = fresh ? t.runwayBlocks : t.runwayBlocks - Math.floor(ageMs / 1000) * CHAIN_BLOCKS_PER_SECOND;
      const shownHours = Math.max(0, Math.round(hours * 10) / 10);
      const projected = fresh ? "" : ` (projected: no pass for ${duration(ageMs)})`;
      if (hours < RUNWAY_CRITICAL_HOURS) {
        issues.push({
          key: `runway:${table}`,
          level: "critical",
          message: `Explorer partitions: ${table} has ${shownHours} h of leaves above the head (under ${RUNWAY_CRITICAL_HOURS} h)${projected}`,
        });
      } else if (blocks < RUNWAY_WARN_LEAVES * record.width) {
        issues.push({
          key: `runway:${table}`,
          level: "warn",
          message: `Explorer partitions: ${table} has ${fmt(Math.max(0, blocks))} blocks of leaves above the head (under ${RUNWAY_WARN_LEAVES} leaves)${projected}`,
        });
      }
    }
    if (t.violations.length > 0) {
      issues.push({
        key: `invariants:${table}`,
        level: "critical",
        message:
          `Explorer partitions: ${table} fails its invariants — ${t.violations[0]}` +
          (t.violations.length > 1 ? ` (+${t.violations.length - 1} more)` : ""),
      });
    }
    if (t.detachPending && nowMs - t.detachPending.since > DETACH_PENDING_WARN_MS) {
      issues.push({
        key: `pending:${table}`,
        level: "warn",
        message: `Explorer partitions: ${t.detachPending.leaf} detach pending for ${duration(nowMs - t.detachPending.since)}`,
      });
    }
    if (t.next?.eligibleSince != null && t.blockedBy.length > 0 && nowMs - t.next.eligibleSince > ELIGIBLE_HELD_WARN_MS) {
      issues.push({
        key: `held:${table}`,
        level: "warn",
        message:
          `Explorer partitions: ${t.next.leaf} eligible for retirement for ${duration(nowMs - t.next.eligibleSince)}, ` +
          `held by ${t.blockedBy.join(", ")}`,
      });
    }
    const sc = t.staleCheck;
    if (sc && sc.distance !== null && t.mode === "plain") {
      if (sc.distance < STALE_CHECK_CRITICAL_DISTANCE) {
        issues.push({
          key: `stale-check:${table}`,
          level: "critical",
          message:
            `Explorer partitions: the cutover CHECK on ${table} (C ${sc.c !== null ? fmt(sc.c) : "?"}) is ` +
            `${fmt(sc.distance)} blocks from the head — it is dropped automatically under 150,000`,
        });
      } else if (sc.distance < STALE_CHECK_WARN_DISTANCE) {
        issues.push({
          key: `stale-check:${table}`,
          level: "warn",
          message:
            `Explorer partitions: the cutover CHECK on ${table} (C ${sc.c !== null ? fmt(sc.c) : "?"}) is ` +
            `${fmt(sc.distance)} blocks from the head — finish the swap or abort`,
        });
      }
    }
    if (t.legacy?.xidAge != null && t.legacy.xidAge > LEGACY_XID_AGE_WARN) {
      issues.push({
        key: `xid:${table}`,
        level: "warn",
        message: `Explorer partitions: ${table}_legacy relfrozenxid age ${fmt(t.legacy.xidAge)} (over ${fmt(LEGACY_XID_AGE_WARN)})`,
      });
    }
  }
  // Floors only rise while retention and the operator's prune switch are on;
  // with either off, a refusal or a hold the pruner found earlier says
  // nothing about now (reviews dorm-1, ops-2).
  const floorsMove = record.retentionDays > 0 && record.pruneEnabled === true;
  if (floorsMove && record.floorsRefused.length > 0) {
    issues.push({
      key: "floors-refused",
      level: "critical",
      message: `Explorer retention floors refused for ${record.floorsRefused.join(", ")} by the block-distance check`,
    });
  }
  if (floorsMove && record.floorsHeld) {
    issues.push({
      key: FLOORS_HELD_ISSUE,
      level: "critical",
      message: "Explorer retention floors held: the wall clock runs over an hour ahead of chain time",
    });
  }
  if (floorsMove && record.floorsAt !== null && nowMs - record.floorsAt * 1000 > FLOORS_STALE_WARN_MS) {
    issues.push({
      key: "floors-stale",
      level: "warn",
      message: `Explorer retention floors last moved ${duration(nowMs - record.floorsAt * 1000)} ago with pruning on`,
    });
  }
  // Amendment A4: the record's own roster view, plus this process's fresher one.
  const lacking = new Set(record.rosterViolations);
  if (partitioned.length > 0) {
    for (const r of roster) {
      if (!r.stale && !(r.capabilities ?? []).includes(EXPLORER_STORAGE_CAPABILITY)) lacking.add(r.role);
    }
  }
  if (lacking.size > 0 && partitioned.length > 0) {
    issues.push({
      key: "roster",
      level: "critical",
      message:
        `Explorer partitions: ${[...lacking].sort().join(", ")} run${lacking.size === 1 ? "s" : ""} a build without ` +
        `${EXPLORER_STORAGE_CAPABILITY} while ${partitioned.map((t) => t.table).join(", ")} ${partitioned.length === 1 ? "is" : "are"} partitioned`,
    });
  }

  return {
    reporting: true,
    fresh,
    ageMs,
    enabled: record.enabled,
    mode,
    width: record.width,
    tables,
    lastMissAt: miss?.at ?? null,
    lastError: record.lastError,
    line: storageLine(record, mode, partitioned, fresh, ageMs, issues),
    issues,
  };
}

function storageLine(
  record: ExplorerPartitionsRecord,
  mode: ExplorerStorageMetrics["mode"],
  partitioned: readonly ExplorerStorageTableMetrics[],
  fresh: boolean,
  ageMs: number,
  issues: readonly StorageIssue[],
): string {
  const parts = ["Explorer storage"];
  if (!fresh) {
    parts.push(`partition manager not reporting (last pass ${duration(ageMs)} ago)`);
    return parts.join(" · ");
  }
  const checked = Object.entries(record.tables).filter(([, t]) => t.staleCheck !== null);
  const copyback = Object.entries(record.tables).filter(([, t]) => t.copyback.length > 0);
  if (mode === "plain" && checked.length === 0 && copyback.length === 0) parts.push("plain tables", "partition manager idle");
  else if (mode === "plain") parts.push("plain tables");
  else {
    parts.push(`${partitioned.length} of ${Object.keys(record.tables).length} tables partitioned`);
    const runways = partitioned.map((t) => t.runwayHours).filter((h): h is number => h !== null);
    if (runways.length > 0) parts.push(`runway ${Math.min(...runways)} h`);
    const next = partitioned.find((t) => t.next !== null);
    if (next) parts.push(`next retirement ${next.next}${next.heldBy.length > 0 ? ` (held: ${next.heldBy.join(", ")})` : ""}`);
  }
  // A cutover CHECK on a still-plain table, or a copy-back: worth seeing at a
  // glance (amendment A4: never revert PR-3 while such a CHECK exists).
  for (const [table, t] of checked) {
    parts.push(`cutover CHECK on ${table}${t.staleCheck?.c != null ? ` (C ${fmt(t.staleCheck.c)})` : ""}`);
  }
  if (copyback.length > 0) parts.push(`copy-back in progress (${copyback.map(([table]) => table).join(", ")})`);
  if (!record.enabled) parts.push("manager disabled (no DDL)");
  const critical = issues.filter((i) => i.level === "critical").length;
  if (critical > 0) parts.push(`${critical} critical`);
  return parts.join(" · ");
}

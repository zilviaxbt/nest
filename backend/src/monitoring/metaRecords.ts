/**
 * Cross-role state records the ops dashboard (indexer process) reads with one
 * PK get per build: the explorer gap healer's state (explorer meta, written on
 * box B) and the token-listings rebuild's last outcome (dex_meta, written by
 * the indexer role on the node VM). Meta rows only — no table, no DDL.
 *
 * Both writers go through {@link ChangeGatedRecord}: the box is disk-bound, so
 * a row is rewritten only when its content changed and never more often than
 * {@link META_RECORD_MIN_INTERVAL_MS}.
 */

/** The subset of a meta repository a writer needs (dex_meta and explorer meta share it). */
export interface MetaRecordWriter {
  set(key: string, value: string): Promise<void>;
}

/** Floor between two writes (attempts) of one record. */
export const META_RECORD_MIN_INTERVAL_MS = 30_000;

export interface ChangeGatedRecordOptions {
  minIntervalMs?: number;
  /**
   * An unchanged record is rewritten once this old, but only on offers that
   * ask for it — so a reader can still tell "stopped reporting" from "nothing
   * changed" while it matters.
   */
  keepaliveMs?: number | null;
  /** Field stamped with the write time; excluded from the change comparison. */
  stampField?: string;
  onError?: (err: unknown) => void;
}

/**
 * A meta row upserted only when its content changed, at most once per
 * `minIntervalMs`. The interval counts attempts, not successes: a failing
 * store is retried at the same cadence instead of on every offer.
 */
export class ChangeGatedRecord<T extends object> {
  private lastWritten: string | null = null;
  private lastAttemptAt: number | null = null;
  private lastWriteAt: number | null = null;
  private inflight = false;
  private readonly minIntervalMs: number;
  private readonly keepaliveMs: number | null;

  constructor(
    private readonly meta: MetaRecordWriter,
    private readonly key: string,
    private readonly opts: ChangeGatedRecordOptions = {},
  ) {
    this.minIntervalMs = opts.minIntervalMs ?? META_RECORD_MIN_INTERVAL_MS;
    this.keepaliveMs = opts.keepaliveMs ?? null;
  }

  /**
   * Write `content` now, whatever changed or however recently: for a writer
   * that must have a record durable before its next step (the partition
   * manager records a DETACH before issuing it). Throws when the write fails.
   */
  public async write(content: T, nowMs: number = Date.now()): Promise<void> {
    const contentKey = JSON.stringify(content);
    const body = this.opts.stampField ? { ...content, [this.opts.stampField]: nowMs } : content;
    this.lastAttemptAt = nowMs;
    await this.meta.set(this.key, JSON.stringify(body));
    this.lastWritten = contentKey;
    this.lastWriteAt = nowMs;
  }

  /** Offer the current content; true when it was written. Never throws. */
  public async offer(content: T, nowMs: number = Date.now(), o: { keepalive?: boolean } = {}): Promise<boolean> {
    if (this.inflight) return false;
    if (this.lastAttemptAt !== null && nowMs - this.lastAttemptAt < this.minIntervalMs) return false;
    const contentKey = JSON.stringify(content);
    if (contentKey === this.lastWritten) {
      const due =
        o.keepalive === true &&
        this.keepaliveMs !== null &&
        this.lastWriteAt !== null &&
        nowMs - this.lastWriteAt >= this.keepaliveMs;
      if (!due) return false;
    }
    const body = this.opts.stampField ? { ...content, [this.opts.stampField]: nowMs } : content;
    this.inflight = true;
    this.lastAttemptAt = nowMs;
    try {
      await this.meta.set(this.key, JSON.stringify(body));
      this.lastWritten = contentKey;
      this.lastWriteAt = nowMs;
      return true;
    } catch (err) {
      this.opts.onError?.(err);
      return false;
    } finally {
      this.inflight = false;
    }
  }
}

function finiteOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function parseObject(raw: string | undefined | null): Record<string, unknown> | null {
  if (typeof raw !== "string" || raw === "") return null;
  try {
    const v: unknown = JSON.parse(raw);
    return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/* --------------------------------------------------- explorer gap healer */

/** Explorer meta key the ExplorerGapHealer (explorer role) writes. */
export const EXPLORER_HEALER_KEY = "monitor:healer:explorer";
/** A healer record older than this (at read) no longer describes the healer. */
export const EXPLORER_HEALER_STALE_MS = 90_000;
/**
 * Unchanged healer state is rewritten this often while a range is owed —
 * inside the stale line, so a quiet but running healer never reads stale.
 */
export const EXPLORER_HEALER_KEEPALIVE_MS = 60_000;
/** Stale this long while explorer_gaps is non-empty → "not reporting" warn. */
export const EXPLORER_HEALER_SILENT_WARN_MS = 5 * 60_000;

export interface ExplorerHealerRecord {
  /** The sticky lag gate: false while healing yields to the live tail. */
  active: boolean;
  /** The live lag the gate last measured; null before the first measurement. */
  lastLag: number | null;
  /** The range the healer works next (its lower bound advances per chunk); null when nothing is owed. */
  range: { from: number; to: number } | null;
  /** Blocks healed since the explorer process started (resets on restart). */
  healedBlocksTotal: number;
  /** Blocks set aside because the node cannot serve them (explorer_blocked_blocks). */
  blockedBlocks: number;
  /** Blocks the fallback RPC has filled, ever (explorer_blocked_blocks rows healed via it). */
  fallbackHealedBlocks: number;
  /** When the fallback last filled one (unix ms); null when never. */
  lastFallbackHealAt: number | null;
  /** Write time (unix ms). */
  updatedAt: number;
}

export function parseExplorerHealerRecord(raw: string | undefined | null): ExplorerHealerRecord | null {
  const o = parseObject(raw);
  if (!o || typeof o.active !== "boolean") return null;
  const updatedAt = finiteOrNull(o.updatedAt);
  const healed = finiteOrNull(o.healedBlocksTotal);
  if (updatedAt === null || healed === null) return null;
  let range: ExplorerHealerRecord["range"] = null;
  const r = o.range as Record<string, unknown> | null | undefined;
  if (r && typeof r === "object") {
    const from = finiteOrNull(r.from);
    const to = finiteOrNull(r.to);
    if (from !== null && to !== null) range = { from, to };
  }
  return {
    active: o.active,
    lastLag: finiteOrNull(o.lastLag),
    range,
    healedBlocksTotal: healed,
    // Records written before the blocked ledger existed carry no count.
    blockedBlocks: finiteOrNull(o.blockedBlocks) ?? 0,
    fallbackHealedBlocks: finiteOrNull(o.fallbackHealedBlocks) ?? 0,
    lastFallbackHealAt: finiteOrNull(o.lastFallbackHealAt),
    updatedAt,
  };

}

/* ------------------------------------------ explorer partition manager */

/** Explorer meta key ExplorerPartitionManager (explorer role) writes (design §7). */
export const EXPLORER_PARTITIONS_KEY = "monitor:partitions:explorer";
/** Unchanged state is still rewritten this often, so a running manager never reads stale. */
export const EXPLORER_PARTITIONS_KEEPALIVE_MS = 5 * 60_000;
/** A record whose last finished pass is older than this no longer describes the manager (design §7: warning). */
export const EXPLORER_PARTITIONS_STALE_MS = 15 * 60_000;
/** CoreIndexer stamps this whenever a window failed on a missing partition (design §7). */
export const EXPLORER_PARTITION_MISS_KEY = "explorer:partition_miss_at";
/** A miss this recent is critical (design §7). */
export const PARTITION_MISS_CRITICAL_MS = 10 * 60_000;
/** The status record keeps this many DDL events: the audit trail (design §7). */
export const PARTITION_EVENTS_KEPT = 50;

/** How the manager found public.<t>. */
export type PartitionTableMode = "plain" | "partitioned" | "missing" | "other";

/** One DDL action (or refusal) of the manager: the audit trail. */
export interface PartitionEvent {
  at: number;
  table: string;
  action: string;
  leaf: string | null;
  /** null = MINVALUE or not applicable. */
  lo: number | null;
  hi: number | null;
  detail: string | null;
}

/** A leaf the manager detached (or is detaching), until it is dropped. */
export interface DetachedLeafEntry {
  leaf: string;
  lo: number | null;
  hi: number;
  /** When the manager recorded the DETACH (before issuing it). */
  at: number;
  /** 'detaching' until the catalog shows the leaf detached. */
  state: "detaching" | "detached";
}

export interface PartitionTableStatus {
  mode: PartitionTableMode;
  /** Attached, not detach-pending children. */
  leaves: number;
  /** Lowest lower bound; null when it is MINVALUE (legacy or base) or there is no leaf. */
  lowestLo: number | null;
  highestHi: number | null;
  /** Contiguous coverage above the head, in blocks and in hours at 10 blocks/s. */
  runwayBlocks: number | null;
  runwayHours: number | null;
  retentionFloor: number;
  storageFloor: number;
  /** When the manager last raised the storage floor (unix ms). */
  storageFloorAt: number | null;
  detachPending: { leaf: string; since: number } | null;
  legacy: { attached: boolean; c: number | null; bytes: number | null; xidAge: number | null } | null;
  /** Bytes of the attached, not pending leaves; null when not measured. */
  bytes: number | null;
  /** Invariant violations (design §5.2 step 3): critical. */
  violations: string[];
  /** Why the next retirement does not run now: window / dump / lag / dex / switch / retention / consumer:<key> / … */
  blockedBy: string[];
  /**
   * The next leaf to retire, once its floor, grace and chain time allow it.
   * floorSince: when the manager first saw the table's retention floor at or
   * above hi for this leaf (unix ms), the clock of its 10-minute grace; null
   * while the floor is below hi.
   */
  next: { leaf: string; hi: number; eligibleSince: number | null; floorSince: number | null } | null;
  detached: DetachedLeafEntry[];
  /** `<t>_legacy_range` on the plain table (amendment A1), or null. */
  staleCheck: {
    c: number | null;
    validated: boolean;
    distance: number | null;
    level: "none" | "warn" | "critical" | "drop";
  } | null;
  /** Children of `<t>_tail`: a copy-back in progress (amendment A3); never touched. */
  copyback: string[];
}

export interface ExplorerPartitionsRecord {
  /** EXPLORER_PARTITION_MANAGER_ENABLED: false = observe only, no DDL. */
  enabled: boolean;
  /** Blocks per leaf. */
  width: number;
  ahead: number;
  head: number | null;
  retentionDays: number;
  pruneEnabled: boolean | null;
  /** unix seconds of the retention floors' last raise (explorer:retention_floors `at`), or null. */
  floorsAt: number | null;
  /**
   * The pruner's chain-time hold and block-distance refusals (same process).
   * The hold is reported only while the pruner's last pass ran: a pass its
   * switch or lag gate skipped reads no chain time (ExplorerPruner.floorStatus).
   */
  floorsHeld: boolean;
  floorsRefused: string[];
  /** Fresh roster records without explorer-storage/2 while a table is partitioned (amendment A4). */
  rosterViolations: string[];
  tables: Record<string, PartitionTableStatus>;
  /** When the last pass that finished ran (unix ms): what freshness is judged on (a failed pass writes nothing). */
  lastPassAt: number | null;
  lastError: string | null;
  recentEvents: PartitionEvent[];
  /** Write time (unix ms); a DETACH's intent is written mid-pass, so it can be newer than lastPassAt. */
  updatedAt: number;
}

const PARTITION_TABLE_MODES: readonly PartitionTableMode[] = ["plain", "partitioned", "missing", "other"];
const STALE_CHECK_LEVELS = ["none", "warn", "critical", "drop"] as const;

function stringList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

function objectOrNull(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function parseDetached(v: unknown): DetachedLeafEntry[] {
  if (!Array.isArray(v)) return [];
  return v.flatMap((d): DetachedLeafEntry[] => {
    const e = objectOrNull(d);
    const hi = finiteOrNull(e?.hi);
    const at = finiteOrNull(e?.at);
    if (!e || typeof e.leaf !== "string" || hi === null || at === null) return [];
    return [{ leaf: e.leaf, lo: finiteOrNull(e.lo), hi, at, state: e.state === "detached" ? "detached" : "detaching" }];
  });
}

function parseTableStatus(v: unknown): PartitionTableStatus | null {
  const o = objectOrNull(v);
  const mode = PARTITION_TABLE_MODES.find((m) => m === o?.mode);
  if (!o || !mode) return null;
  const pending = objectOrNull(o.detachPending);
  const pendingSince = finiteOrNull(pending?.since);
  const legacy = objectOrNull(o.legacy);
  const next = objectOrNull(o.next);
  const nextHi = finiteOrNull(next?.hi);
  const check = objectOrNull(o.staleCheck);
  return {
    mode,
    leaves: finiteOrNull(o.leaves) ?? 0,
    lowestLo: finiteOrNull(o.lowestLo),
    highestHi: finiteOrNull(o.highestHi),
    runwayBlocks: finiteOrNull(o.runwayBlocks),
    runwayHours: finiteOrNull(o.runwayHours),
    retentionFloor: finiteOrNull(o.retentionFloor) ?? 0,
    storageFloor: finiteOrNull(o.storageFloor) ?? 0,
    storageFloorAt: finiteOrNull(o.storageFloorAt),
    detachPending:
      pending && typeof pending.leaf === "string" && pendingSince !== null
        ? { leaf: pending.leaf, since: pendingSince }
        : null,
    legacy: legacy
      ? {
          attached: legacy.attached === true,
          c: finiteOrNull(legacy.c),
          bytes: finiteOrNull(legacy.bytes),
          xidAge: finiteOrNull(legacy.xidAge),
        }
      : null,
    bytes: finiteOrNull(o.bytes),
    violations: stringList(o.violations),
    blockedBy: stringList(o.blockedBy),
    next:
      next && typeof next.leaf === "string" && nextHi !== null
        ? { leaf: next.leaf, hi: nextHi, eligibleSince: finiteOrNull(next.eligibleSince), floorSince: finiteOrNull(next.floorSince) }
        : null,
    detached: parseDetached(o.detached),
    staleCheck: check
      ? {
          c: finiteOrNull(check.c),
          validated: check.validated === true,
          distance: finiteOrNull(check.distance),
          level: STALE_CHECK_LEVELS.find((l) => l === check.level) ?? "none",
        }
      : null,
    copyback: stringList(o.copyback),
  };
}

function parseEvents(v: unknown): PartitionEvent[] {
  if (!Array.isArray(v)) return [];
  return v.flatMap((e): PartitionEvent[] => {
    const x = objectOrNull(e);
    const at = finiteOrNull(x?.at);
    if (!x || at === null || typeof x.table !== "string" || typeof x.action !== "string") return [];
    return [
      {
        at,
        table: x.table,
        action: x.action,
        leaf: typeof x.leaf === "string" ? x.leaf : null,
        lo: finiteOrNull(x.lo),
        hi: finiteOrNull(x.hi),
        detail: typeof x.detail === "string" ? x.detail : null,
      },
    ];
  });
}

/** The manager's record, or null when absent or unreadable in its core fields. */
export function parseExplorerPartitionsRecord(raw: string | undefined | null): ExplorerPartitionsRecord | null {
  const o = parseObject(raw);
  if (!o || typeof o.enabled !== "boolean") return null;
  const updatedAt = finiteOrNull(o.updatedAt);
  const width = finiteOrNull(o.width);
  const tablesIn = objectOrNull(o.tables);
  if (updatedAt === null || width === null || width <= 0 || !tablesIn) return null;
  const tables: Record<string, PartitionTableStatus> = {};
  for (const [k, v] of Object.entries(tablesIn)) {
    const t = parseTableStatus(v);
    if (t) tables[k] = t;
  }
  return {
    enabled: o.enabled,
    width,
    ahead: finiteOrNull(o.ahead) ?? 0,
    head: finiteOrNull(o.head),
    retentionDays: finiteOrNull(o.retentionDays) ?? 0,
    pruneEnabled: typeof o.pruneEnabled === "boolean" ? o.pruneEnabled : null,
    floorsAt: finiteOrNull(o.floorsAt),
    floorsHeld: o.floorsHeld === true,
    floorsRefused: stringList(o.floorsRefused),
    rosterViolations: stringList(o.rosterViolations),
    tables,
    lastPassAt: finiteOrNull(o.lastPassAt),
    lastError: typeof o.lastError === "string" ? o.lastError : null,
    recentEvents: parseEvents(o.recentEvents),
    updatedAt,
  };
}

/** `explorer:partition_miss_at`: `{"at":<unix ms>,"table":…,"block":…}` (a bare number is read as `at`). */
export function parsePartitionMiss(
  raw: string | undefined | null,
): { at: number; table: string | null; block: number | null } | null {
  if (typeof raw !== "string" || raw.trim() === "") return null;
  const bare = Number(raw);
  if (Number.isFinite(bare)) return { at: bare, table: null, block: null };
  const o = parseObject(raw);
  const at = finiteOrNull(o?.at);
  if (!o || at === null) return null;
  return { at, table: typeof o.table === "string" ? o.table : null, block: finiteOrNull(o.block) };
}

/* ------------------------------------------------------- token listings */

/** dex_meta key TokenListingRefresher (indexer role) writes. */
export const LISTINGS_LAST_REFRESH_KEY = "listings:last_refresh";
/** Consecutive non-ok rebuilds that warn regardless of age. */
export const LISTINGS_SKIP_WARN_COUNT = 10;
/** A last good rebuild older than this warns once any rebuild since has failed. */
export const LISTINGS_OK_STALE_MS = 30 * 60_000;

export type ListingsOutcome = "ok" | "skipped-no-rate" | "refused-empty" | "error";

const LISTINGS_OUTCOMES: readonly ListingsOutcome[] = ["ok", "skipped-no-rate", "refused-empty", "error"];

export interface ListingsRefreshRecord {
  /** When the last rebuild finished (unix ms). */
  lastRunAt: number;
  lastOutcome: ListingsOutcome;
  /** When the last successful rebuild finished; null when none is on record. */
  lastOkAt: number | null;
  /** Rows the last successful rebuild wrote — what the screener still serves. */
  rows: number | null;
  /** Rebuilds since the last success that did not rebuild (skipped, refused or failed). */
  consecutiveSkips: number;
}

export function parseListingsRefreshRecord(raw: string | undefined | null): ListingsRefreshRecord | null {
  const o = parseObject(raw);
  if (!o) return null;
  const lastRunAt = finiteOrNull(o.lastRunAt);
  const outcome = LISTINGS_OUTCOMES.find((x) => x === o.lastOutcome);
  const skips = finiteOrNull(o.consecutiveSkips);
  if (lastRunAt === null || outcome === undefined || skips === null) return null;
  return {
    lastRunAt,
    lastOutcome: outcome,
    lastOkAt: finiteOrNull(o.lastOkAt),
    rows: finiteOrNull(o.rows),
    consecutiveSkips: Math.max(0, Math.floor(skips)),
  };
}

/** The record after one more rebuild. */
export function nextListingsRecord(
  prev: ListingsRefreshRecord | null,
  outcome: ListingsOutcome,
  rows: number | null,
  nowMs: number,
): ListingsRefreshRecord {
  const ok = outcome === "ok";
  return {
    lastRunAt: nowMs,
    lastOutcome: outcome,
    lastOkAt: ok ? nowMs : (prev?.lastOkAt ?? null),
    rows: ok ? rows : (prev?.rows ?? null),
    consecutiveSkips: ok ? 0 : (prev?.consecutiveSkips ?? 0) + 1,
  };
}

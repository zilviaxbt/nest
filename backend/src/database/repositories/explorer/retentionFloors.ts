/**
 * Retention floors (Explorer Plan A PR-2): the block below which the explorer
 * neither writes nor shows a row of each history table.
 *
 * ExplorerPruner stays the single owner of retention. Each time it finishes a
 * complete drain of a table it publishes that table's floor: 1 + the highest
 * indexed block whose ts is below the cutoff the drain deleted to. Nitro block
 * timestamps never decrease, so "block >= floor" is "ts >= cutoff" for every
 * indexed block; an unhealed gap just above the cutoff can only make the floor
 * lower, never higher (a transient superset, never a loss). User-facing reads
 * add `block_number >= floor`, writers skip a block's rows below it, and on
 * today's plain tables the pruner's own deletes still do the physical work, so
 * what a reader sees is exactly what today's pruner leaves. Once Plan A
 * partitions a table nothing is deleted row by row any more, and the floor is
 * what keeps the visible edge where it was.
 *
 * One meta row, `explorer:retention_floors`, holds the record (amendment A5):
 *
 *   {"policy":{"days":7,"txMult":2},
 *    "cutoffs":{"logs":…,"token_transfers":…,"native_transfers":…,"transactions":…},
 *    "floors":{…same keys…},
 *    "at":<unix seconds of the last publish that raised a floor>}
 *
 * - Under one policy a publish takes the per-table max of the stored and the
 *   new floor (and cutoff): floors only rise.
 * - When a table's window gets LONGER (more days, or a larger transactions
 *   multiplier), its floor is lowered to max(storage floor, min(stored floor,
 *   the floor of the new cutoff)) and its cutoff to the min of the two, at
 *   explorer boot (or at the next publish, should the boot pass have failed).
 *   Lowering never deletes or hides a row, so nothing gates or holds it: not
 *   the pruner's switch or lag gate, and not the chain-time check, which
 *   guards raises only. The min can only lower, so a clock that runs ahead
 *   could only make it lower less; the pruner computes the new cutoff at no
 *   more than its chain-time slack past the newest committed block, so with
 *   a stalled node or after a long downtime it lowers further instead.
 *   A lowering keeps `at`, so the partition manager's grace (design §5.4,
 *   amended) counts from the last publish that did not lower a floor.
 * - A shorter window changes nothing until the next complete drain under it.
 * - EXPLORER_RETENTION_DAYS=0 (retention off) is the longest window there is:
 *   every floor falls to its storage floor and every cutoff to 0.
 *
 * `explorer:storage_floors` is the partition manager's (PR-3): the lowest
 * block a table can still physically hold once leaves are retired. It is read
 * here and never written; absent, it is 0 everywhere.
 *
 * Writers treat a block as below table t's floor when `n < F_t` OR `ts(n) <
 * cutoff_t` (amendment A9), with F_t = max(retention floor, storage floor).
 * The ts clause covers an unhealed gap the cutoff has moved into: the floor
 * stops at the healer's frontier there, and without the clause each next
 * healed chunk would be stored only to be deleted or hidden at the next pass.
 * Readers keep the block floor alone.
 *
 * While the operator has paused pruning (`explorer:prune_enabled` off),
 * writers skip nothing above the storage floors (writeViewFromMeta). A paused
 * pruner deletes nothing, so today every row written during the pause stays
 * until pruning resumes; skipping below floors the pause froze would lose for
 * good the rows a longer window, applied before pruning resumes, keeps. The
 * lag gate's pause is not treated so: the gap healer shares that gate, and
 * the rows written meanwhile (AddressBackfiller ingests during a catch-up)
 * are skipped as at any other time, so a longer window applied in the middle
 * of a catch-up does not bring those back.
 *
 * Pure: no I/O, no dialect. Anything unreadable in either record is treated
 * as absent, which fails open to today's behaviour (store and show
 * everything); the pruner rewrites a damaged floors record at its next
 * publish.
 */

/** The explorer history tables retention covers (and Plan A partitions on block_number). */
export type ExplorerHistoryTable = "logs" | "token_transfers" | "native_transfers" | "transactions";

export const EXPLORER_HISTORY_TABLES: readonly ExplorerHistoryTable[] = [
  "logs",
  "token_transfers",
  "native_transfers",
  "transactions",
];

/** One number per history table (a floor block, a cutoff ts, a storage floor). */
export type TableNumbers = Readonly<Record<ExplorerHistoryTable, number>>;

export const ZERO_TABLE_NUMBERS: TableNumbers = Object.freeze({
  logs: 0,
  token_transfers: 0,
  native_transfers: 0,
  transactions: 0,
});

/** Meta key: the retention floors record (written by ExplorerPruner only). */
export const META_EXPLORER_RETENTION_FLOORS = "explorer:retention_floors";
/** Meta key: per-table storage floors (written by the PR-3 partition manager only). */
export const META_EXPLORER_STORAGE_FLOORS = "explorer:storage_floors";
/**
 * Meta key prefix the PR-4 cutover writes when it swaps a table:
 * `explorer:partitioning:legacy:<table>` = {"c":C,"lo":<retention floor at the
 * swap>,"swappedAt":…}. Counts read `lo` to scale the legacy leaf, whose bound
 * starts at MINVALUE.
 */
export const META_EXPLORER_LEGACY_PREFIX = "explorer:partitioning:legacy:";

/**
 * Explorer-meta key holding the runtime on/off switch for the pruner, so an
 * operator (monitor process) can pause/resume pruning (explorer process)
 * without an env edit + restart — the ReceiptEnricher kill-switch pattern.
 * Absent = on: retention stays governed by EXPLORER_RETENTION_DAYS alone until
 * the flag is first written. The value persists across restarts, so an
 * operator-off stays off until toggled back on. Writers read it too: while it
 * is off they store every row above the storage floors (writeViewFromMeta).
 */
export const META_EXPLORER_PRUNE_ENABLED = "explorer:prune_enabled";

/** Interpret the runtime flag value; unset/blank means enabled (default on). */
export function isExplorerPruneEnabled(raw: string | undefined): boolean {
  if (raw == null || raw.trim() === "") return true;
  return !["0", "false", "off", "no"].includes(raw.trim().toLowerCase());
}

/** The retention policy a record was computed under (EXPLORER_RETENTION_DAYS, EXPLORER_TX_RETENTION_MULTIPLIER). */
export interface RetentionPolicy {
  readonly days: number;
  readonly txMult: number;
}

export interface RetentionFloorsRecord {
  readonly policy: RetentionPolicy;
  /** Per table: the ts the floor was computed from; rows of older blocks are past retention. 0 = none. */
  readonly cutoffs: TableNumbers;
  /** Per table: the lowest block user-facing reads show and writers store. */
  readonly floors: TableNumbers;
  /** Unix seconds of the last publish that raised a floor (a lowering keeps it). */
  readonly at: number;
}

/** What a writer applies inside its window transaction (see the module comment). */
export interface RetentionWriteView {
  /** Per table: a block below this stores no rows; max(retention floor, storage floor). */
  readonly floors: TableNumbers;
  /** Per table: a block whose ts is below this stores no rows (amendment A9); 0 = none. */
  readonly cutoffs: TableNumbers;
}

export const OPEN_WRITE_VIEW: RetentionWriteView = Object.freeze({
  floors: ZERO_TABLE_NUMBERS,
  cutoffs: ZERO_TABLE_NUMBERS,
});

/** A non-negative safe integer, or undefined. */
function blockOrTs(v: unknown): number | undefined {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined;
}

function parseObject(raw: string | null | undefined): Record<string, unknown> | undefined {
  if (raw === null || raw === undefined) return undefined;
  try {
    const v: unknown = JSON.parse(raw);
    return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** All four tables as non-negative safe integers, or undefined. */
function parseTableNumbers(v: unknown): TableNumbers | undefined {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return undefined;
  const o = v as Record<string, unknown>;
  const out: Record<string, number> = {};
  for (const t of EXPLORER_HISTORY_TABLES) {
    const n = blockOrTs(o[t]);
    if (n === undefined) return undefined;
    out[t] = n;
  }
  return out as TableNumbers;
}

/** The stored floors record, or undefined when absent or unreadable in any part. */
export function parseRetentionFloors(raw: string | null | undefined): RetentionFloorsRecord | undefined {
  const o = parseObject(raw);
  if (!o) return undefined;
  const p = o.policy as Record<string, unknown> | undefined;
  const days = p && typeof p === "object" ? p.days : undefined;
  const txMult = p && typeof p === "object" ? p.txMult : undefined;
  if (typeof days !== "number" || !Number.isFinite(days) || days < 0) return undefined;
  if (typeof txMult !== "number" || !Number.isFinite(txMult) || txMult <= 0) return undefined;
  const cutoffs = parseTableNumbers(o.cutoffs);
  const floors = parseTableNumbers(o.floors);
  const at = blockOrTs(o.at);
  if (!cutoffs || !floors || at === undefined) return undefined;
  return { policy: { days, txMult }, cutoffs, floors, at };
}

/**
 * Storage floors from `explorer:storage_floors`: a JSON object with any
 * subset of the four tables; a missing or unreadable table is 0.
 */
export function parseStorageFloors(raw: string | null | undefined): TableNumbers {
  const o = parseObject(raw);
  if (!o) return ZERO_TABLE_NUMBERS;
  const out: Record<string, number> = {};
  for (const t of EXPLORER_HISTORY_TABLES) out[t] = blockOrTs(o[t]) ?? 0;
  return out as TableNumbers;
}

/** `lo` of an `explorer:partitioning:legacy:<table>` record, or undefined. */
export function parseLegacyLo(raw: string | null | undefined): number | undefined {
  return blockOrTs(parseObject(raw)?.lo);
}

export function serializeRetentionFloors(r: RetentionFloorsRecord): string {
  const nums = (v: TableNumbers) => Object.fromEntries(EXPLORER_HISTORY_TABLES.map((t) => [t, v[t]]));
  return JSON.stringify({
    policy: { days: r.policy.days, txMult: r.policy.txMult },
    cutoffs: nums(r.cutoffs),
    floors: nums(r.floors),
    at: r.at,
  });
}

/** The writer view of a record and the storage floors (absent record: storage floors, no cutoff). */
export function writeViewOf(record: RetentionFloorsRecord | undefined, storage: TableNumbers): RetentionWriteView {
  const floors: Record<string, number> = {};
  const cutoffs: Record<string, number> = {};
  for (const t of EXPLORER_HISTORY_TABLES) {
    floors[t] = Math.max(record?.floors[t] ?? 0, storage[t]);
    cutoffs[t] = record?.cutoffs[t] ?? 0;
  }
  return { floors: floors as TableNumbers, cutoffs: cutoffs as TableNumbers };
}

/** The meta keys a writer's view comes from, all read in one statement. */
export const RETENTION_WRITE_VIEW_KEYS: readonly string[] = [
  META_EXPLORER_RETENTION_FLOORS,
  META_EXPLORER_STORAGE_FLOORS,
  META_EXPLORER_PRUNE_ENABLED,
];

/**
 * The writer view from the values of RETENTION_WRITE_VIEW_KEYS: writeViewOf
 * the floors record and the storage floors, or, while the operator has paused
 * pruning, the storage floors alone with no cutoff (see the module comment).
 * Readers keep the floors through a pause, so a row stored below them shows
 * only once a longer window lowers them, and on a plain table the first pass
 * after the pause deletes it, as today's does.
 */
export function writeViewFromMeta(values: ReadonlyMap<string, string>): RetentionWriteView {
  const storage = parseStorageFloors(values.get(META_EXPLORER_STORAGE_FLOORS));
  if (!isExplorerPruneEnabled(values.get(META_EXPLORER_PRUNE_ENABLED))) return writeViewOf(undefined, storage);
  return writeViewOf(parseRetentionFloors(values.get(META_EXPLORER_RETENTION_FLOORS)), storage);
}

/**
 * Seconds of history table `t` keeps under `policy`, Infinity when retention
 * is off. Same arithmetic as ExplorerPruner's cutoffs: the base window for
 * logs and both transfer tables, ⌊days × txMult × 86400⌋ for transactions.
 */
export function retentionWindowSeconds(policy: RetentionPolicy, t: ExplorerHistoryTable): number {
  if (!(policy.days > 0)) return Infinity;
  return t === "transactions" ? Math.floor(policy.days * policy.txMult * 86_400) : policy.days * 86_400;
}

/** The ts cutoff of table `t` at `nowSec` under `policy` (-Infinity when retention is off). */
export function retentionCutoff(policy: RetentionPolicy, t: ExplorerHistoryTable, nowSec: number): number {
  return nowSec - retentionWindowSeconds(policy, t);
}

export function samePolicy(a: RetentionPolicy, b: RetentionPolicy): boolean {
  return a.days === b.days && a.txMult === b.txMult;
}

/** Tables whose window under `next` is longer than under `prev`. */
export function lengthenedTables(prev: RetentionPolicy, next: RetentionPolicy): ExplorerHistoryTable[] {
  return EXPLORER_HISTORY_TABLES.filter((t) => retentionWindowSeconds(next, t) > retentionWindowSeconds(prev, t));
}

/** One table's floor computed from a cutoff: the cutoff and 1 + the highest indexed block below it. */
export interface ComputedFloor {
  readonly cutoff: number;
  readonly floor: number;
}

/**
 * The record after a policy change (amendment A5): every table whose window
 * got longer takes max(storage floor, min(stored floor, computed floor)) and
 * min(stored cutoff, computed cutoff); every other table keeps its values.
 * `computed` must hold an entry for every lengthened table. The policy
 * becomes `policy`; `at` is kept. A cutoff of -Infinity (retention off) is
 * stored as 0.
 */
export function lowerForPolicy(
  prev: RetentionFloorsRecord,
  policy: RetentionPolicy,
  computed: Partial<Record<ExplorerHistoryTable, ComputedFloor>>,
  storage: TableNumbers,
): RetentionFloorsRecord {
  const floors: Record<string, number> = { ...prev.floors };
  const cutoffs: Record<string, number> = { ...prev.cutoffs };
  for (const t of lengthenedTables(prev.policy, policy)) {
    const c = computed[t];
    if (!c) throw new Error(`lowerForPolicy: no floor computed for ${t}`);
    floors[t] = Math.max(storage[t], Math.min(prev.floors[t], c.floor));
    cutoffs[t] = Math.max(0, Math.min(prev.cutoffs[t], c.cutoff));
  }
  return { policy, cutoffs: cutoffs as TableNumbers, floors: floors as TableNumbers, at: prev.at };
}

/**
 * The record after a publish under `policy`: each table in `drained` (one
 * whose drain to its cutoff completed this pass) takes the per-table max of
 * the stored and the computed floor and cutoff, floored at its storage floor;
 * other tables keep their values (0 when there is no stored record). `prev`
 * must already be under `policy` (lowerForPolicy first on a change). `at`
 * becomes `nowSec` when a floor rose, else stays.
 */
export function mergePublish(
  prev: RetentionFloorsRecord | undefined,
  policy: RetentionPolicy,
  drained: Partial<Record<ExplorerHistoryTable, ComputedFloor>>,
  storage: TableNumbers,
  nowSec: number,
): RetentionFloorsRecord {
  const floors: Record<string, number> = { ...(prev?.floors ?? ZERO_TABLE_NUMBERS) };
  const cutoffs: Record<string, number> = { ...(prev?.cutoffs ?? ZERO_TABLE_NUMBERS) };
  let raised = false;
  for (const t of EXPLORER_HISTORY_TABLES) {
    const c = drained[t];
    if (!c) continue;
    const floor = Math.max(storage[t], floors[t], c.floor);
    if (floor > floors[t] || prev === undefined) raised = true;
    floors[t] = floor;
    cutoffs[t] = Math.max(cutoffs[t], Math.max(0, c.cutoff));
  }
  return {
    policy,
    cutoffs: cutoffs as TableNumbers,
    floors: floors as TableNumbers,
    at: raised ? nowSec : (prev?.at ?? nowSec),
  };
}

/** True when two records would serialize identically. */
export function sameRecord(a: RetentionFloorsRecord | undefined, b: RetentionFloorsRecord | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return serializeRetentionFloors(a) === serializeRetentionFloors(b);
}

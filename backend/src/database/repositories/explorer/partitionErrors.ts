/**
 * The two write failures Explorer Plan A can raise on the explorer history
 * tables, told apart as amendment A8 rules (design §3.2). Both carry SQLSTATE
 * 23514 (check_violation); the error's `constraint` field and message decide:
 *
 *   - constraint `<t>_legacy_range` (the cutover's bound CHECK on a still-plain
 *     table, design §2.4): {@link LegacyRangeViolation}. A row at or above C
 *     reached a table the cutover constrained but never swapped (an abandoned
 *     cutover, or a C at or below the head). Writers treat it as a closed
 *     gate and the partition manager's stale-CHECK guard drops the CHECK.
 *   - no constraint, message `no partition of relation "<t>" found for row`:
 *     {@link MissingPartitionError}. A row landed above the newest leaf (or in
 *     a hole). Fails closed: the window rolls back whole, so nothing is lost,
 *     and it retries once the manager has created the leaf.
 *   - any other 23514 (a partition constraint violated by a direct leaf
 *     update, any other CHECK): an ordinary failure, left as it is.
 *
 * Neither of the first two is a chunk failure, so the gap healer never
 * isolates a chunk over them nor records explorer_blocked_blocks rows.
 * Verified on PostgreSQL 16.14: the legacy-range violation reports
 * `constraint = '<t>_legacy_range'`, the missing partition reports no
 * constraint, `table` = the parent and the key in `detail`.
 */
import type { ExplorerHistoryTable } from "./retentionFloors";

const LEGACY_RANGE_RE = /^(logs|token_transfers|native_transfers|transactions)_legacy_range$/;
const NO_PARTITION_RE = /^no partition of relation "([^"]+)" found for row$/;
const PARTITION_KEY_RE = /\(block_number\) = \((-?\d+)\)/;

/** A row's block has no attached partition of its table (design §3.2, Risk 1). */
export class MissingPartitionError extends Error {
  public override readonly name = "MissingPartitionError";
  constructor(
    /** The partitioned parent the row was routed through, as Postgres named it. */
    public readonly table: string,
    /** The failing row's block_number when Postgres reported it, else null. */
    public readonly blockNumber: number | null,
    cause: unknown,
  ) {
    super(
      `no partition of ${table} holds block ${blockNumber ?? "(unknown)"}; the window rolled back and retries once the leaf exists`,
      { cause },
    );
  }
}

/** A row at or above the cutover's C hit `<t>_legacy_range` on a still-plain table (amendment A8). */
export class LegacyRangeViolation extends Error {
  public override readonly name = "LegacyRangeViolation";
  constructor(
    public readonly table: ExplorerHistoryTable,
    /** `<t>_legacy_range`. */
    public readonly constraint: string,
    cause: unknown,
  ) {
    super(`a row reached ${table} above its cutover bound (${constraint}); the window rolled back and retries`, {
      cause,
    });
  }
}

export type PartitionGateError = MissingPartitionError | LegacyRangeViolation;

/** True for the two errors writers treat as a closed gate rather than a failure. */
export function isPartitionGateError(err: unknown): err is PartitionGateError {
  return err instanceof MissingPartitionError || err instanceof LegacyRangeViolation;
}

/**
 * The typed error for a Postgres write failure, or null when it is neither
 * of the two (amendment A8). Idempotent: an already-typed error maps to itself.
 */
export function classifyPartitionWriteError(err: unknown): PartitionGateError | null {
  if (isPartitionGateError(err)) return err;
  if (err === null || typeof err !== "object") return null;
  const e = err as { code?: unknown; constraint?: unknown; message?: unknown; table?: unknown; detail?: unknown };
  if (e.code !== "23514") return null;
  const constraint = typeof e.constraint === "string" && e.constraint !== "" ? e.constraint : null;
  if (constraint !== null) {
    const m = LEGACY_RANGE_RE.exec(constraint);
    return m ? new LegacyRangeViolation(m[1] as ExplorerHistoryTable, constraint, err) : null;
  }
  const m = typeof e.message === "string" ? NO_PARTITION_RE.exec(e.message) : null;
  if (!m) return null;
  const key = typeof e.detail === "string" ? PARTITION_KEY_RE.exec(e.detail) : null;
  const block = key ? Number(key[1]) : NaN;
  return new MissingPartitionError(m[1], Number.isSafeInteger(block) ? block : null, err);
}

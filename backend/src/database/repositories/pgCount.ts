/** Minimal executor surface shared by the DEX and explorer PG repositories. */
interface CountExecutor {
  query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

/**
 * Planner-estimate row count for tables where exact COUNT(*) is a full scan.
 *
 * The ops dashboard polls table sizes every few seconds, and in Postgres an
 * exact COUNT(*) on swaps/swap_archive/blocks/transactions/token_transfers
 * reads the whole heap. The monitor's client-side budget abandons the wait
 * after 2s but the scan keeps running server-side (the indexer-role pool sets
 * no statement_timeout), so every poll could stack another multi-minute scan.
 * Under post-repair autovacuum I/O this wedged local Postgres outright:
 * abandoned COUNTs piled up 19+ minutes deep, starved the connection pool, and
 * froze live ingestion — a dashboard nicety taking down the product.
 *
 * `pg_class.reltuples` is maintained by VACUUM/ANALYZE and is exact enough for
 * a dashboard (drift is bounded by autovacuum cadence, typically well under
 * 1%). It reads one catalog row. A value of -1 means the table has never been
 * vacuumed or analyzed (fresh table) — fall back to the exact count, which is
 * cheap precisely when that is true.
 */
export async function approxPgCount(
  exec: CountExecutor,
  table: string,
  exact: () => Promise<number>,
): Promise<number> {
  const { rows } = await exec.query<{ c: string | number | null }>(
    `SELECT reltuples::bigint AS c FROM pg_class WHERE oid = to_regclass($1)`,
    [`public.${table}`],
  );
  const estimate = rows[0]?.c == null ? -1 : Number(rows[0].c);
  if (estimate >= 0) return estimate;
  return exact();
}

import { type CatalogExecutor, listLiveChildren } from "./pgCatalog";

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
 *
 * A partitioned parent (relkind 'p', Explorer Plan A) stores no rows and
 * autovacuum never sets its reltuples, so that fallback would COUNT(*) every
 * partition: the very scan this function exists to prevent. For 'p' the
 * estimate is the sum of the attached children's reltuples, read from the
 * catalog without opening any child (pgCatalog.ts). It is never exact, and a
 * child that has not been analyzed yet counts 0 until autovacuum reaches it.
 */
export async function approxPgCount(
  exec: CatalogExecutor,
  table: string,
  exact: () => Promise<number>,
): Promise<number> {
  const qualified = `public.${table}`;
  const { rows } = await exec.query<{ kind: string | null; c: string | number | null }>(
    `SELECT relkind::text AS kind, reltuples::bigint AS c FROM pg_class WHERE oid = to_regclass($1)`,
    [qualified],
  );
  if (rows[0]?.kind === "p") {
    const children = await listLiveChildren(exec, qualified);
    return children.reduce((sum, child) => sum + child.tuples, 0);
  }
  const estimate = rows[0]?.c == null ? -1 : Number(rows[0].c);
  if (estimate >= 0) return estimate;
  return exact();
}

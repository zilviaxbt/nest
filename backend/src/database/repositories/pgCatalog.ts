/**
 * Lock-free reads of the relation catalog for serving, writing and polling
 * paths (Explorer Plan A, amendment A2).
 *
 * Plan A range-partitions logs, token_transfers, native_transfers and
 * transactions on block_number. A partition on its way out is first marked
 * detach-pending, and DETACH ... CONCURRENTLY (phase 2) and DETACH ...
 * FINALIZE hold or request ACCESS EXCLUSIVE on it for as long as they wait.
 * Anything that opens that child relation, even for AccessShareLock, queues
 * behind them: pg_get_expr given the child's own oid as its relation
 * argument, and every size function (pg_relation_size,
 * pg_total_relation_size, pg_table_size, pg_indexes_size). A dashboard count
 * or a window's routing read would then stall for as long as the detach
 * waits.
 *
 * So these helpers read catalog rows only: to_regclass (which takes no lock),
 * columns of pg_class, pg_inherits and pg_namespace, and
 * pg_get_expr(relpartbound, 0), which deparses a partition bound without
 * opening any relation. Children marked inhdetachpending are left out: new
 * snapshots no longer route to them, and they are being retired. Sizes belong
 * to the partition manager's own session (PgPartitionAdmin), never here;
 * catalogLocks.test.ts enforces both rules across the backend.
 *
 * Partitioning is single-level, as Plan A builds it: a child that is itself
 * partitioned is listed but never routed to.
 */

/** The query surface these helpers need (a PgExecutor, pool or transaction client). */
export interface CatalogExecutor {
  query<T>(sql: string, params?: readonly unknown[]): Promise<{ rows: T[] }>;
}

/** A partition's bound: a single-column range [lo, hi), or the DEFAULT partition. */
export type PartitionBound =
  | { readonly kind: "range"; readonly lo: number; readonly hi: number }
  | { readonly kind: "default" };

/** One attached, not detach-pending child of a partitioned parent. */
export interface LiveChild {
  /** Schema-qualified, quote_ident-quoted name, safe to splice into SQL. */
  readonly relation: string;
  /** 'r' for a plain leaf; anything else is never a write target. */
  readonly relkind: string;
  /** pg_class.reltuples clamped at 0: an estimate, and 0 before the first ANALYZE. */
  readonly tuples: number;
  /** Null when the bound is not a single-column range or DEFAULT (list, hash, multi-column). */
  readonly bound: PartitionBound | null;
}

/**
 * The children listing every serving and writing path shares: catalog rows
 * only, bound deparsed with relid 0, detach-pending children excluded.
 */
export const LIVE_CHILDREN_SQL = `SELECT quote_ident(n.nspname) || '.' || quote_ident(ch.relname) AS relation,
       ch.relkind::text AS relkind,
       GREATEST(ch.reltuples, 0)::bigint AS tuples,
       pg_get_expr(ch.relpartbound, 0) AS bound
  FROM pg_inherits i
  JOIN pg_class ch ON ch.oid = i.inhrelid
  JOIN pg_namespace n ON n.oid = ch.relnamespace
 WHERE i.inhparent = to_regclass($1) AND NOT i.inhdetachpending`;

/**
 * relkind of `qualifiedName` ('r' plain table, 'p' partitioned parent), or
 * undefined when no such relation exists.
 */
export async function relkindOf(exec: CatalogExecutor, qualifiedName: string): Promise<string | undefined> {
  const { rows } = await exec.query<{ kind: string }>(
    `SELECT relkind::text AS kind FROM pg_class WHERE oid = to_regclass($1)`,
    [qualifiedName],
  );
  return rows[0]?.kind;
}

/** The attached, not detach-pending children of `qualifiedParent`, with parsed bounds. */
export async function listLiveChildren(exec: CatalogExecutor, qualifiedParent: string): Promise<LiveChild[]> {
  const { rows } = await exec.query<{
    relation: string;
    relkind: string;
    tuples: string | number | null;
    bound: string | null;
  }>(LIVE_CHILDREN_SQL, [qualifiedParent]);
  return rows.map((r) => ({
    relation: r.relation,
    relkind: r.relkind,
    tuples: Math.max(0, Number(r.tuples ?? 0)),
    bound: parsePartitionBound(r.bound),
  }));
}

/** One side of a range bound: MINVALUE, MAXVALUE, or an integer literal ('84000000', 84000000, '-5'). */
function boundValue(raw: string): number | null {
  const v = raw.trim();
  if (v === "MINVALUE") return -Infinity;
  if (v === "MAXVALUE") return Infinity;
  const literal = /^'?(-?\d+)'?(?:::bigint|::integer|::int8|::int4)?$/.exec(v);
  if (!literal) return null;
  const n = Number(literal[1]);
  return Number.isSafeInteger(n) ? n : null;
}

/**
 * Parse pg_get_expr(relpartbound, 0) output. bigint bounds print quoted:
 * `FOR VALUES FROM (MINVALUE) TO ('84000000')`, `FOR VALUES FROM
 * ('84000000') TO ('85000000')`, `DEFAULT`. Anything else (list or hash
 * bounds, multi-column ranges, a null bound) is null: such a child is never
 * routed to.
 */
export function parsePartitionBound(text: string | null | undefined): PartitionBound | null {
  if (text == null) return null;
  const t = text.trim();
  if (t === "DEFAULT") return { kind: "default" };
  const m = /^FOR VALUES FROM \(([^(),]+)\) TO \(([^(),]+)\)$/.exec(t);
  if (!m) return null;
  const lo = boundValue(m[1]);
  const hi = boundValue(m[2]);
  if (lo === null || hi === null || !(lo < hi)) return null;
  return { kind: "range", lo, hi };
}

/**
 * The child a row whose partition key is `value` belongs to, as Postgres
 * routes it: the range child with lo <= value < hi, else the DEFAULT child,
 * else undefined.
 */
export function childFor(children: readonly LiveChild[], value: number): LiveChild | undefined {
  let fallback: LiveChild | undefined;
  for (const c of children) {
    if (c.bound?.kind === "range" && c.bound.lo <= value && value < c.bound.hi) return c;
    if (c.bound?.kind === "default") fallback = c;
  }
  return fallback;
}

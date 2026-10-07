/**
 * DDL and catalog SQL of the explorer partition manager (Explorer Plan A
 * PR-3, design §5): create-ahead, retirement (DETACH ... CONCURRENTLY, then
 * DROP on a later tick), the stale-CHECK guard and the status record's
 * sizes. ExplorerPartitionManager decides; this file only says it in SQL.
 *
 * Everything runs on one dedicated session per tick
 * (PgDatabase.withDedicatedSession), behind a session advisory lock on
 * hashtext('nest:explorer:partmaint') (never the boot DDL's nest:schema:
 * key), so two explorer processes can never interleave their DDL. Session
 * defaults: statement_timeout 30 s and lock_timeout 2 s for catalog reads;
 * each DDL step sets its own (design §1.3, §5.4, amendments A1 and A2).
 *
 * Lock rules (design §5.6, amendment A2):
 *   - catalog reads touch catalog rows only: to_regclass, pg_class,
 *     pg_inherits, pg_constraint, pg_index, pg_attribute, and
 *     pg_get_expr(relpartbound, 0). pg_get_indexdef, and pg_get_constraintdef
 *     of a CHECK, open the relation (they queued behind ACCESS EXCLUSIVE on a
 *     leaf on PostgreSQL 16.14), so leaf invariants are read structurally and
 *     a CHECK is deparsed only on a table that is about to be dropped (under
 *     the session's own lock) or that a cutover has constrained;
 *   - leafSizes is the one size call in backend/src (catalogLocks.test.ts),
 *     over attached, not detach-pending leaves, after the tick's DDL;
 *   - never CREATE TABLE ... PARTITION OF, plain DETACH, DROP of an attached
 *     leaf, TRUNCATE, CREATE INDEX on a parent or a DEFAULT partition.
 *
 * On today's plain store a tick issues two catalog SELECTs here and nothing
 * else: no DDL, and no lock on any of the four tables.
 */
import type { PgExecutor } from "../../PgDatabase";
import { parsePartitionBound } from "../pgCatalog";
import type {
  DetachedLeafFacts,
  HistoryTableFacts,
  IExplorerPartitionAdmin,
  IPartitionMaintenanceSession,
  LeafIndexFacts,
  LeafNamedRelation,
  LeafShapeFacts,
  MaintenanceOutcome,
  PartitionCatalog,
  PartitionChildFacts,
} from "./IExplorerRepositories";
import {
  assertHistoryTable,
  assertLeafName,
  checkUpperLimits,
  LEAF_NAME_SQL_RE,
  leafCreationStatements,
  legacyRangeName,
  type LeafSpec,
  PGLZ_COLUMNS,
} from "./partitionLayout";
import { EXPLORER_HISTORY_TABLES, type ExplorerHistoryTable } from "./retentionFloors";

/** application_name of the maintenance session (pg_stat_activity, pg_stat_statements). */
export const PARTITION_MAINTENANCE_APP = "nest-explorer-partmaint";
export const PARTITION_LOCK_SQL = `SELECT pg_try_advisory_lock(hashtext('nest:explorer:partmaint')) AS ok`;
export const PARTITION_UNLOCK_SQL = `SELECT pg_advisory_unlock(hashtext('nest:explorer:partmaint'))`;

/** Every timeout the session uses, in ms (overridable for rehearsals). */
export interface PartitionAdminTimeouts {
  /** Catalog reads and the size read: lock_timeout / statement_timeout. */
  readonly catalogLockMs: number;
  readonly catalogStatementMs: number;
  /** A leaf's creation transaction (design §1.3). */
  readonly createLockMs: number;
  readonly createStatementMs: number;
  /** DETACH ... CONCURRENTLY: statement_timeout, lock_timeout 0 (design §5.4). */
  readonly detachStatementMs: number;
  /** DETACH ... FINALIZE (amendment A2). */
  readonly finalizeLockMs: number;
  readonly finalizeStatementMs: number;
  /** DROP of a detached leaf or of an empty stray (design §5.4). */
  readonly dropLockMs: number;
  /** The stale-CHECK drop (amendment A1). */
  readonly guardLockMs: number;
}

export const DEFAULT_PARTITION_TIMEOUTS: PartitionAdminTimeouts = Object.freeze({
  catalogLockMs: 2_000,
  catalogStatementMs: 30_000,
  createLockMs: 3_000,
  createStatementMs: 60_000,
  detachStatementMs: 10 * 60_000,
  finalizeLockMs: 30_000,
  finalizeStatementMs: 60_000,
  dropLockMs: 2_000,
  guardLockMs: 4_000,
});

/** Opens a dedicated session (PgDatabase.withDedicatedSession bound to the app name). */
export type MaintenanceSessionOpener = <T>(fn: (exec: PgExecutor) => Promise<T>) => Promise<T>;

export const CATALOG_TABLES_SQL = `SELECT t.name AS table_name,
       c.oid::bigint AS oid, c.relkind::text AS relkind, c.relispartition AS is_partition,
       k.oid::bigint AS check_oid, k.convalidated AS check_validated,
       to_regclass('public.' || t.name || '_tail') IS NOT NULL AS tail_exists
  FROM unnest($1::text[]) AS t(name)
  LEFT JOIN pg_class c ON c.oid = to_regclass('public.' || t.name)
  LEFT JOIN pg_constraint k ON k.conrelid = c.oid AND k.conname = t.name || '_legacy_range' AND k.contype = 'c'`;

export const CATALOG_CHILDREN_SQL = `SELECT p.relname AS parent, ch.oid::bigint AS oid, ch.relname AS name, ch.relkind::text AS relkind,
       i.inhdetachpending AS pending, pg_get_expr(ch.relpartbound, 0) AS bound,
       GREATEST(ch.reltuples, 0)::bigint AS tuples,
       CASE WHEN ch.relkind = 'r' THEN age(ch.relfrozenxid)::bigint END AS xid_age,
       ch.reloptions::text[] AS reloptions
  FROM pg_inherits i
  JOIN pg_class ch ON ch.oid = i.inhrelid
  JOIN pg_class p ON p.oid = i.inhparent
 WHERE i.inhparent = ANY($1::oid[])`;

export const CATALOG_LEAF_NAMED_SQL = `SELECT c.oid::bigint AS oid, c.relname AS name, c.relkind::text AS relkind,
       c.relispartition AS is_partition, p.relname AS parent
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  LEFT JOIN pg_inherits i ON i.inhrelid = c.oid
  LEFT JOIN pg_class p ON p.oid = i.inhparent
 WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND c.relname ~ $1`;

export const LEAF_INDEXES_SQL = `SELECT x.indrelid::bigint AS leaf_oid, ic.relname AS name, am.amname AS am,
       x.indisprimary AS is_primary, x.indisunique AS is_unique, x.indisvalid AS is_valid,
       x.indexprs IS NOT NULL AS has_exprs, x.indpred IS NOT NULL AS partial,
       x.indoption::text AS options,
       ARRAY(SELECT a.attname::text FROM unnest(x.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
              JOIN pg_attribute a ON a.attrelid = x.indrelid AND a.attnum = k.attnum ORDER BY k.ord) AS columns,
       COALESCE(x.indpred::text LIKE '{NULLTEST :arg {VAR :varno 1 :varattno ' ||
                  (SELECT g.attnum FROM pg_attribute g WHERE g.attrelid = x.indrelid AND g.attname = 'gas_used') || ' %'
                AND x.indpred::text LIKE '%:nulltesttype 0 %', false) AS gas_used_is_null
  FROM pg_index x
  JOIN pg_class ic ON ic.oid = x.indexrelid
  JOIN pg_am am ON am.oid = ic.relam
 WHERE x.indrelid = ANY($1::oid[])`;

export const LEAF_COMPRESSION_SQL = `SELECT a.attrelid::bigint AS leaf_oid, a.attname::text AS name, a.attcompression::text AS compression
  FROM pg_attribute a
 WHERE a.attrelid = ANY($1::oid[]) AND a.attname = ANY($2::text[]) AND NOT a.attisdropped`;

export const LEAF_SIZES_SQL = `SELECT p.relname AS parent, ch.relname AS name, pg_total_relation_size(ch.oid)::bigint AS bytes
  FROM pg_inherits i
  JOIN pg_class ch ON ch.oid = i.inhrelid
  JOIN pg_class p ON p.oid = i.inhparent
 WHERE i.inhparent = ANY(SELECT to_regclass('public.' || t)::oid FROM unnest($1::text[]) AS t)
   AND NOT i.inhdetachpending`;

export const DUMP_SESSION_SQL = `SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE application_name LIKE 'pg\\_dump%') AS active`;

export const OLD_LOCK_HOLDERS_SQL = `SELECT EXISTS (
  SELECT 1 FROM pg_locks l
  LEFT JOIN pg_stat_activity a ON a.pid = l.pid
   WHERE l.locktype = 'relation'
     AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
     AND l.relation IN (SELECT to_regclass(r)::oid FROM unnest($1::text[]) AS r)
     AND ((l.pid IS NULL AND EXISTS (
            SELECT 1 FROM pg_prepared_xacts p
             WHERE p.database = current_database() AND p.prepared < now() - make_interval(secs => $2)))
          OR (l.pid <> pg_backend_pid() AND a.xact_start < now() - make_interval(secs => $2)))
) AS held`;

export const WRAPAROUND_VACUUM_SQL = `SELECT EXISTS (
  SELECT 1 FROM pg_stat_progress_vacuum p JOIN pg_stat_activity a ON a.pid = p.pid
   WHERE p.relid = to_regclass($1) AND a.query LIKE '%to prevent wraparound%'
) AS running`;

export const OLD_TRANSACTIONS_SQL = `SELECT EXISTS (
         SELECT 1 FROM pg_stat_activity
          WHERE datname = current_database() AND backend_type = 'client backend'
            AND pid <> pg_backend_pid() AND xact_start < now() - make_interval(secs => $1))
    OR EXISTS (
         SELECT 1 FROM pg_prepared_xacts
          WHERE database = current_database() AND prepared < now() - make_interval(secs => $1)) AS old`;

const RELATION_FACTS_SQL = `SELECT c.oid::bigint AS oid, c.relkind::text AS relkind, c.relispartition AS is_partition,
       EXISTS (SELECT 1 FROM pg_inherits i WHERE i.inhrelid = c.oid) AS inherits
  FROM pg_class c WHERE c.oid = to_regclass($1)`;
const CHECK_DEFS_SQL = `SELECT pg_get_constraintdef(k.oid) AS def FROM pg_constraint k WHERE k.conrelid = $1 AND k.contype = 'c'`;
const LEGACY_RANGE_DEF_SQL = `SELECT pg_get_constraintdef(k.oid) AS def
  FROM pg_constraint k WHERE k.conrelid = to_regclass($1) AND k.conname = $2 AND k.contype = 'c'`;
const PENDING_SQL = `SELECT i.inhdetachpending AS pending FROM pg_inherits i WHERE i.inhrelid = to_regclass($1)`;
const GUARD_RECHECK_SQL = `SELECT c.oid::bigint AS oid, c.relkind::text AS relkind, c.relispartition AS is_partition,
       EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conrelid = c.oid AND k.conname = $2 AND k.contype = 'c') AS has_check
  FROM pg_class c WHERE c.oid = to_regclass($1)`;

const num = (v: unknown): number => Number(v ?? 0);
const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
/** A lock or statement timeout: the step did not run, retry next tick. */
const isTimeout = (err: unknown): boolean => {
  const code = (err as { code?: unknown } | null)?.code;
  return code === "55P03" || code === "57014";
};

/** Postgres implementation of {@link IExplorerPartitionAdmin}. */
export class PgPartitionAdmin implements IExplorerPartitionAdmin {
  constructor(
    private readonly open: MaintenanceSessionOpener,
    private readonly timeouts: PartitionAdminTimeouts = DEFAULT_PARTITION_TIMEOUTS,
  ) {}

  public async withMaintenance<T>(
    fn: (session: IPartitionMaintenanceSession) => Promise<T>,
  ): Promise<MaintenanceOutcome<T>> {
    return this.open(async (exec): Promise<MaintenanceOutcome<T>> => {
      const { rows } = await exec.query<{ ok: boolean }>(PARTITION_LOCK_SQL);
      if (rows[0]?.ok !== true) return { ran: false };
      try {
        const session = new PgPartitionSession(exec, this.timeouts);
        await session.applyDefaults();
        return { ran: true, value: await fn(session) };
      } finally {
        await exec.query(PARTITION_UNLOCK_SQL).catch(() => {});
      }
    });
  }
}

class PgPartitionSession implements IPartitionMaintenanceSession {
  constructor(
    private readonly exec: PgExecutor,
    private readonly t: PartitionAdminTimeouts,
  ) {}

  /** Session defaults for catalog reads; every DDL step sets its own and restores these. */
  public async applyDefaults(): Promise<void> {
    await this.exec.query(`SET statement_timeout = ${Math.floor(this.t.catalogStatementMs)}`);
    await this.exec.query(`SET lock_timeout = ${Math.floor(this.t.catalogLockMs)}`);
  }

  public async currentDatabase(): Promise<string> {
    const { rows } = await this.exec.query<{ db: string }>(`SELECT current_database() AS db`);
    return rows[0]?.db ?? "";
  }

  public async readCatalog(): Promise<PartitionCatalog> {
    const { rows: tableRows } = await this.exec.query<{
      table_name: string;
      oid: unknown;
      relkind: string | null;
      is_partition: boolean | null;
      check_oid: unknown;
      check_validated: boolean | null;
      tail_exists: boolean;
    }>(CATALOG_TABLES_SQL, [[...EXPLORER_HISTORY_TABLES]]);
    const parents = tableRows.filter((r) => r.relkind === "p" && r.oid != null).map((r) => num(r.oid));
    const children = new Map<string, PartitionChildFacts[]>();
    if (parents.length > 0) {
      const { rows } = await this.exec.query<{
        parent: string;
        oid: unknown;
        name: string;
        relkind: string;
        pending: boolean;
        bound: string | null;
        tuples: unknown;
        xid_age: unknown;
        reloptions: string[] | null;
      }>(CATALOG_CHILDREN_SQL, [parents]);
      for (const r of rows) {
        const list = children.get(r.parent) ?? [];
        list.push({
          name: r.name,
          oid: num(r.oid),
          relkind: r.relkind,
          pending: r.pending === true,
          bound: parsePartitionBound(r.bound),
          tuples: Math.max(0, num(r.tuples)),
          xidAge: numOrNull(r.xid_age),
          reloptions: r.reloptions ?? null,
        });
        children.set(r.parent, list);
      }
    }
    const tables = {} as Record<ExplorerHistoryTable, HistoryTableFacts>;
    for (const t of EXPLORER_HISTORY_TABLES) {
      const r = tableRows.find((x) => x.table_name === t);
      const relkind = r?.relkind ?? null;
      tables[t] = {
        table: t,
        oid: r?.oid == null ? null : num(r.oid),
        relkind,
        isPartition: r?.is_partition === true,
        legacyRange: r?.check_oid == null ? null : { oid: num(r.check_oid), validated: r.check_validated === true },
        tailExists: r?.tail_exists === true,
        children: relkind === "p" ? (children.get(t) ?? []) : [],
      };
    }
    const { rows: named } = await this.exec.query<{
      oid: unknown;
      name: string;
      relkind: string;
      is_partition: boolean;
      parent: string | null;
    }>(CATALOG_LEAF_NAMED_SQL, [LEAF_NAME_SQL_RE]);
    const others: LeafNamedRelation[] = [];
    for (const r of named) {
      // A child of its own table is listed with the table's children above.
      const own = r.parent !== null && tables[leafTable(r.name)]?.relkind === "p" && r.parent === leafTable(r.name);
      if (own) continue;
      others.push({
        name: r.name,
        oid: num(r.oid),
        relkind: r.relkind,
        isPartition: r.is_partition === true,
        parent: r.parent,
      });
    }
    return { tables, others };
  }

  public async readLegacyRangeLimit(table: ExplorerHistoryTable): Promise<number | null> {
    assertHistoryTable(table);
    const { rows } = await this.exec.query<{ def: string }>(LEGACY_RANGE_DEF_SQL, [
      `public.${table}`,
      legacyRangeName(table),
    ]);
    const limits = checkUpperLimits(rows.map((r) => r.def));
    return limits.length > 0 ? Math.min(...limits) : null;
  }

  public async readLeafShapes(oids: readonly number[]): Promise<Map<number, LeafShapeFacts>> {
    const out = new Map<number, LeafShapeFacts>();
    if (oids.length === 0) return out;
    const { rows: ix } = await this.exec.query<{
      leaf_oid: unknown;
      name: string;
      am: string;
      is_primary: boolean;
      is_unique: boolean;
      is_valid: boolean;
      has_exprs: boolean;
      partial: boolean;
      options: string | null;
      columns: string[] | null;
      gas_used_is_null: boolean;
    }>(LEAF_INDEXES_SQL, [[...oids]]);
    const pinned = [...new Set(Object.values(PGLZ_COLUMNS).flat())];
    const { rows: comp } = await this.exec.query<{ leaf_oid: unknown; name: string; compression: string | null }>(
      LEAF_COMPRESSION_SQL,
      [[...oids], pinned],
    );
    for (const oid of oids) out.set(oid, { indexes: [], compression: {} });
    for (const r of ix) {
      const shape = out.get(num(r.leaf_oid));
      if (!shape) continue;
      const facts: LeafIndexFacts = {
        name: r.name,
        am: r.am,
        primary: r.is_primary === true,
        unique: r.is_unique === true,
        valid: r.is_valid === true,
        columns: r.columns ?? [],
        ascending: (r.options ?? "")
          .trim()
          .split(/\s+/)
          .filter(Boolean)
          .every((o) => o === "0"),
        hasExpressions: r.has_exprs === true,
        partial: r.partial === true,
        gasUsedIsNullPredicate: r.gas_used_is_null === true,
      };
      (shape.indexes as LeafIndexFacts[]).push(facts);
    }
    for (const r of comp) {
      const shape = out.get(num(r.leaf_oid));
      if (shape) (shape.compression as Record<string, string>)[r.name] = r.compression ?? "";
    }
    return out;
  }

  public async createLeaf(spec: LeafSpec): Promise<void> {
    const statements = leafCreationStatements(spec);
    await this.inTransaction(this.t.createLockMs, this.t.createStatementMs, async () => {
      for (const sql of statements) await this.exec.query(sql);
    });
  }

  public async dropStrayLeaf(name: string): Promise<"dropped" | "not-empty" | "changed"> {
    assertLeafName(name);
    try {
      return await this.inTransaction(this.t.dropLockMs, this.t.catalogStatementMs, async (rollback) => {
        await this.exec.query(`LOCK TABLE ONLY public.${name} IN ACCESS EXCLUSIVE MODE`);
        const facts = await this.relationFacts(name);
        if (!facts || facts.relkind !== "r" || facts.isPartition || facts.inherits) {
          rollback();
          return "changed";
        }
        const { rows } = await this.exec.query<{ has_rows: boolean }>(
          `SELECT EXISTS (SELECT 1 FROM ONLY public.${name}) AS has_rows`,
        );
        if (rows[0]?.has_rows === true) {
          rollback();
          return "not-empty";
        }
        await this.exec.query(`DROP TABLE public.${name}`);
        return "dropped";
      });
    } catch (err) {
      if ((err as { code?: unknown }).code === "42P01") return "changed";
      throw err;
    }
  }

  public async dumpSessionActive(): Promise<boolean> {
    const { rows } = await this.exec.query<{ active: boolean }>(DUMP_SESSION_SQL);
    return rows[0]?.active === true;
  }

  public async oldLockHolders(relations: readonly string[], olderThanSec: number): Promise<boolean> {
    for (const r of relations) {
      const bare = r.startsWith("public.") ? r.slice("public.".length) : r;
      if (!(EXPLORER_HISTORY_TABLES as readonly string[]).includes(bare)) assertLeafName(bare);
    }
    const qualified = relations.map((r) => (r.startsWith("public.") ? r : `public.${r}`));
    const { rows } = await this.exec.query<{ held: boolean }>(OLD_LOCK_HOLDERS_SQL, [qualified, olderThanSec]);
    return rows[0]?.held === true;
  }

  public async wraparoundVacuumRunning(leaf: string): Promise<boolean> {
    assertLeafName(leaf);
    const { rows } = await this.exec.query<{ running: boolean }>(WRAPAROUND_VACUUM_SQL, [`public.${leaf}`]);
    return rows[0]?.running === true;
  }

  public async oldTransactions(olderThanSec: number): Promise<boolean> {
    const { rows } = await this.exec.query<{ old: boolean }>(OLD_TRANSACTIONS_SQL, [olderThanSec]);
    return rows[0]?.old === true;
  }

  public async detachConcurrently(table: ExplorerHistoryTable, leaf: string): Promise<"detached" | "pending"> {
    assertHistoryTable(table);
    assertLeafName(leaf, table);
    // Each statement its own autocommit query: DETACH ... CONCURRENTLY cannot
    // run inside a transaction block, a multi-statement string included (25001).
    await this.exec.query(`SET statement_timeout = ${Math.floor(this.t.detachStatementMs)}`);
    await this.exec.query(`SET lock_timeout = 0`);
    try {
      await this.exec.query(`ALTER TABLE public.${table} DETACH PARTITION public.${leaf} CONCURRENTLY`);
    } catch (err) {
      if (!isTimeout(err)) throw err;
      // Cut short: phase 1 may have committed (the leaf is detach-pending).
      await this.applyDefaults();
      const { rows } = await this.exec.query<{ pending: boolean }>(PENDING_SQL, [`public.${leaf}`]);
      if (rows[0]?.pending === true) return "pending";
      throw err;
    } finally {
      await this.applyDefaults();
    }
    const facts = await this.relationFacts(leaf);
    if (!facts || facts.inherits || facts.isPartition) {
      throw new Error(`DETACH of ${leaf} returned but the catalog still lists it as a partition`);
    }
    return "detached";
  }

  public async finalizeDetach(table: ExplorerHistoryTable, leaf: string): Promise<"detached" | "timeout"> {
    assertHistoryTable(table);
    assertLeafName(leaf, table);
    await this.exec.query(`SET lock_timeout = ${Math.floor(this.t.finalizeLockMs)}`);
    await this.exec.query(`SET statement_timeout = ${Math.floor(this.t.finalizeStatementMs)}`);
    try {
      await this.exec.query(`ALTER TABLE public.${table} DETACH PARTITION public.${leaf} FINALIZE`);
    } catch (err) {
      if (isTimeout(err)) return "timeout";
      throw err;
    } finally {
      await this.applyDefaults();
    }
    return "detached";
  }

  public async detachedLeafFacts(name: string): Promise<DetachedLeafFacts | null> {
    assertLeafName(name);
    const facts = await this.relationFacts(name);
    if (!facts) return null;
    // Deparsing a CHECK opens the table: fine here, nothing else uses a
    // detached leaf, and the session's lock_timeout bounds the wait.
    const { rows } = await this.exec.query<{ def: string }>(CHECK_DEFS_SQL, [facts.oid]);
    const limits = checkUpperLimits(rows.map((r) => r.def));
    return {
      oid: facts.oid,
      relkind: facts.relkind,
      isPartition: facts.isPartition || facts.inherits,
      upperLimit: limits.length > 0 ? Math.min(...limits) : null,
    };
  }

  public async dropDetachedLeaf(name: string, maxUpperLimit: number): Promise<"dropped" | "refused" | "timeout"> {
    assertLeafName(name);
    try {
      return await this.inTransaction(this.t.dropLockMs, this.t.catalogStatementMs, async (rollback) => {
        await this.exec.query(`LOCK TABLE ONLY public.${name} IN ACCESS EXCLUSIVE MODE`);
        const facts = await this.relationFacts(name);
        if (!facts || facts.relkind !== "r" || facts.isPartition || facts.inherits) {
          rollback();
          return "refused";
        }
        const { rows } = await this.exec.query<{ def: string }>(CHECK_DEFS_SQL, [facts.oid]);
        const limits = checkUpperLimits(rows.map((r) => r.def));
        const upper = limits.length > 0 ? Math.min(...limits) : null;
        if (upper === null || upper > maxUpperLimit) {
          rollback();
          return "refused";
        }
        await this.exec.query(`DROP TABLE public.${name}`);
        return "dropped";
      });
    } catch (err) {
      if (isTimeout(err)) return "timeout";
      if ((err as { code?: unknown }).code === "42P01") return "refused";
      throw err;
    }
  }

  public async dropLegacyRange(
    table: ExplorerHistoryTable,
    expectedOid: number,
  ): Promise<"dropped" | "changed" | "timeout"> {
    assertHistoryTable(table);
    const check = legacyRangeName(table);
    try {
      return await this.inTransaction(this.t.guardLockMs, this.t.catalogStatementMs, async (rollback) => {
        await this.exec.query(`LOCK TABLE ONLY public.${table} IN ACCESS EXCLUSIVE MODE`);
        const { rows } = await this.exec.query<{
          oid: unknown;
          relkind: string;
          is_partition: boolean;
          has_check: boolean;
        }>(GUARD_RECHECK_SQL, [`public.${table}`, check]);
        const r = rows[0];
        if (!r || num(r.oid) !== expectedOid || r.relkind !== "r" || r.is_partition || !r.has_check) {
          rollback();
          return "changed";
        }
        await this.exec.query(`ALTER TABLE ONLY public.${table} DROP CONSTRAINT ${check}`);
        return "dropped";
      });
    } catch (err) {
      if (isTimeout(err)) return "timeout";
      throw err;
    }
  }

  public async leafSizes(tables: readonly ExplorerHistoryTable[]): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    if (tables.length === 0) return out;
    for (const t of tables) assertHistoryTable(t);
    const { rows } = await this.exec.query<{ parent: string; name: string; bytes: unknown }>(LEAF_SIZES_SQL, [
      [...tables],
    ]);
    for (const r of rows) out.set(r.name, num(r.bytes));
    return out;
  }

  private async relationFacts(
    name: string,
  ): Promise<{ oid: number; relkind: string; isPartition: boolean; inherits: boolean } | null> {
    const { rows } = await this.exec.query<{ oid: unknown; relkind: string; is_partition: boolean; inherits: boolean }>(
      RELATION_FACTS_SQL,
      [`public.${name}`],
    );
    const r = rows[0];
    if (!r) return null;
    return { oid: num(r.oid), relkind: r.relkind, isPartition: r.is_partition === true, inherits: r.inherits === true };
  }

  /**
   * BEGIN, SET LOCAL timeouts, `fn`, COMMIT; ROLLBACK when `fn` throws or
   * calls `rollback()`. Statements go one by one, so a failure names its step.
   */
  private async inTransaction<T>(
    lockMs: number,
    statementMs: number,
    fn: (rollback: () => void) => Promise<T>,
  ): Promise<T> {
    let rollBack = false;
    await this.exec.query("BEGIN");
    try {
      await this.exec.query(`SET LOCAL lock_timeout = ${Math.floor(lockMs)}`);
      await this.exec.query(`SET LOCAL statement_timeout = ${Math.floor(statementMs)}`);
      const out = await fn(() => {
        rollBack = true;
      });
      await this.exec.query(rollBack ? "ROLLBACK" : "COMMIT");
      return out;
    } catch (err) {
      await this.exec.query("ROLLBACK").catch(() => {});
      throw err;
    }
  }
}

/** The history table a leaf-named relation belongs to (the name was matched against LEAF_NAME_RE). */
function leafTable(name: string): ExplorerHistoryTable {
  return name.replace(/_(p\d{4}|legacy|base)$/, "") as ExplorerHistoryTable;
}

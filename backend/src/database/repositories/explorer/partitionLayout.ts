/**
 * The shape Explorer Plan A partitions the four explorer history tables into
 * (design §1.3, §1.6): logs, token_transfers, native_transfers and
 * transactions, each RANGE-partitioned on block_number with no DEFAULT
 * partition. The parent has no key, no index and no storage parameters; each
 * leaf owns its key and indexes. Pure: names, bounds and the leaf DDL as
 * text, no I/O. PgPartitionAdmin runs the DDL; ExplorerPartitionManager
 * decides when.
 *
 * Leaves:
 *   <t>_pNNNN  [NNNN·W, (NNNN+1)·W), NNNN zero-padded to 4 digits (W = 1,000,000
 *              in production, so NNNN is the block number in millions)
 *   <t>_legacy [MINVALUE, C): today's table, renamed and attached by the cutover (PR-4)
 *   <t>_base   [MINVALUE, ⌊head/W⌋·W): a fresh store's history below its first leaf
 * Children of public.<t>_tail belong to a copy-back (amendment A3); the leaf
 * regex matches their names, the name <t>_tail itself does not.
 */
import { EXPLORER_HISTORY_TABLES, type ExplorerHistoryTable } from "./retentionFloors";

/** Blocks per leaf (design D1). A code constant: changing it in production is a migration of its own. */
export const EXPLORER_PARTITION_BLOCKS = 1_000_000;

/**
 * The drop guard (design §1.6): no relation is ever dropped by the partition
 * manager unless its name matches this exactly.
 */
export const LEAF_NAME_RE = /^(logs|token_transfers|native_transfers|transactions)_(p\d{4}|legacy|base)$/;

/** The same pattern in PostgreSQL regex syntax, for catalog reads. */
export const LEAF_NAME_SQL_RE = "^(logs|token_transfers|native_transfers|transactions)_(p[0-9]{4}|legacy|base)$";

/** Largest leaf index a 4-digit name can carry. */
export const MAX_LEAF_INDEX = 9_999;

export type LeafKind = "p" | "legacy" | "base";

export interface ParsedLeafName {
  readonly table: ExplorerHistoryTable;
  readonly kind: LeafKind;
  /** NNNN for a regular leaf, null for legacy and base. */
  readonly index: number | null;
}

/** The table, kind and index a leaf name encodes, or null when it is not a leaf name. */
export function parseLeafName(name: string): ParsedLeafName | null {
  const m = LEAF_NAME_RE.exec(name);
  if (!m) return null;
  const table = m[1] as ExplorerHistoryTable;
  const suffix = m[2];
  if (suffix === "legacy" || suffix === "base") return { table, kind: suffix, index: null };
  return { table, kind: "p", index: Number(suffix.slice(1)) };
}

/** `<t>_pNNNN` for the leaf starting at `lo`, which must be a multiple of `width`. */
export function regularLeafName(table: ExplorerHistoryTable, lo: number, width: number): string {
  if (!Number.isSafeInteger(lo) || lo < 0 || lo % width !== 0) {
    throw new Error(`leaf lower bound ${lo} is not a non-negative multiple of ${width}`);
  }
  const index = lo / width;
  if (index > MAX_LEAF_INDEX) throw new Error(`leaf index ${index} does not fit four digits`);
  return `${table}_p${String(index).padStart(4, "0")}`;
}

export const legacyLeafName = (table: ExplorerHistoryTable): string => `${table}_legacy`;
export const baseLeafName = (table: ExplorerHistoryTable): string => `${table}_base`;
/** The renamed parent of a copy-back in progress (amendment A3). */
export const tailTableName = (table: ExplorerHistoryTable): string => `${table}_tail`;
/** The cutover's bound CHECK on a still-plain table (design §2.4). */
export const legacyRangeName = (table: ExplorerHistoryTable): string => `${table}_legacy_range`;

/** [lo, hi) of regular leaf `index`. */
export function regularLeafRange(index: number, width: number): { lo: number; hi: number } {
  return { lo: index * width, hi: (index + 1) * width };
}

/** Storage parameters every manager-created leaf carries (design §1.3, Risk 16). */
export const LEAF_RELOPTIONS: Readonly<Record<string, string>> = Object.freeze({
  autovacuum_vacuum_scale_factor: "0.02",
  autovacuum_vacuum_cost_delay: "10",
  autovacuum_analyze_scale_factor: "0.1",
  autovacuum_analyze_threshold: "500000",
});

/** One index every leaf of a table carries (design §1.3); all btree, all ASC. */
export interface LeafIndexSpec {
  /** Index name suffix after the leaf name: `<leaf>_<suffix>`. */
  readonly suffix: string;
  readonly primary: boolean;
  readonly columns: readonly string[];
  /** SQL predicate of a partial index, or null. */
  readonly where: string | null;
}

export const LEAF_INDEXES: Readonly<Record<ExplorerHistoryTable, readonly LeafIndexSpec[]>> = Object.freeze({
  logs: [
    { suffix: "pkey", primary: true, columns: ["block_number", "log_index", "tx_hash"], where: null },
    { suffix: "topic0_idx", primary: false, columns: ["topic0", "block_number"], where: null },
  ],
  token_transfers: [{ suffix: "pkey", primary: true, columns: ["block_number", "log_index", "tx_hash"], where: null }],
  native_transfers: [{ suffix: "pkey", primary: true, columns: ["block_number", "tx_hash"], where: null }],
  transactions: [
    { suffix: "pkey", primary: true, columns: ["hash"], where: null },
    { suffix: "block_idx", primary: false, columns: ["block_number", "tx_index"], where: null },
    { suffix: "unenriched_idx", primary: false, columns: ["block_number"], where: "gas_used IS NULL" },
  ],
});

/**
 * Columns pinned to pglz (production DDL, prod-facts): the fresh-store
 * parents declare them, `LIKE ... INCLUDING COMPRESSION` copies them to every
 * leaf, and the invariants check them.
 */
export const PGLZ_COLUMNS: Readonly<Record<ExplorerHistoryTable, readonly string[]>> = Object.freeze({
  logs: ["data", "decoded"],
  token_transfers: [],
  native_transfers: [],
  transactions: ["input"],
});

/** A leaf to create: a regular leaf [lo, hi), or the base leaf [MINVALUE, hi) (lo null). */
export interface LeafSpec {
  readonly table: ExplorerHistoryTable;
  readonly name: string;
  /** null = MINVALUE (the base leaf only). */
  readonly lo: number | null;
  readonly hi: number;
}

/**
 * The statements of one leaf's creation transaction, after BEGIN and its
 * SET LOCAL timeouts and before COMMIT (design §1.3). Every statement is
 * instant on the empty new table: CREATE ... LIKE takes ACCESS SHARE on the
 * parent, the key and indexes lock the new table only, and ATTACH takes
 * SHARE UPDATE EXCLUSIVE on the parent (compatible with readers, writers and
 * pg_dump) plus ACCESS EXCLUSIVE on the invisible new table. With no DEFAULT
 * partition and no parent index, ATTACH neither scans nor builds anything.
 */
export function leafCreationStatements(spec: LeafSpec): string[] {
  assertLeafName(spec.name, spec.table);
  const { table, name } = spec;
  const options = Object.entries(LEAF_RELOPTIONS)
    .map(([k, v]) => `${k} = ${v}`)
    .join(", ");
  const out = [
    `CREATE TABLE public.${name} (LIKE public.${table} INCLUDING DEFAULTS INCLUDING STORAGE INCLUDING COMPRESSION) WITH (${options})`,
  ];
  for (const ix of LEAF_INDEXES[table]) {
    const cols = ix.columns.join(", ");
    if (ix.primary) {
      out.push(`ALTER TABLE public.${name} ADD CONSTRAINT ${name}_${ix.suffix} PRIMARY KEY (${cols})`);
    } else {
      out.push(`CREATE INDEX ${name}_${ix.suffix} ON public.${name} (${cols})${ix.where ? ` WHERE ${ix.where}` : ""}`);
    }
  }
  const lo = spec.lo === null ? "MINVALUE" : String(spec.lo);
  out.push(`ALTER TABLE public.${table} ATTACH PARTITION public.${name} FOR VALUES FROM (${lo}) TO (${spec.hi})`);
  return out;
}

/** Throws unless `name` is a leaf name (of `table`, when given). Every name spliced into DDL passes this. */
export function assertLeafName(name: string, table?: ExplorerHistoryTable): void {
  const parsed = parseLeafName(name);
  if (!parsed || (table !== undefined && parsed.table !== table)) {
    throw new Error(`refusing a relation name that is not a ${table ?? "history"} leaf: ${JSON.stringify(name)}`);
  }
}

/** Throws unless `name` is one of the four history tables. */
export function assertHistoryTable(name: string): asserts name is ExplorerHistoryTable {
  if (!(EXPLORER_HISTORY_TABLES as readonly string[]).includes(name)) {
    throw new Error(`not an explorer history table: ${JSON.stringify(name)}`);
  }
}

/**
 * The upper limits `block_number < X` that CHECK constraint definitions
 * (pg_get_constraintdef) carry: the CHECK a DETACH ... CONCURRENTLY adds,
 * `CHECK (((block_number IS NOT NULL) AND (block_number >= '85000000'::bigint)
 * AND (block_number < '86000000'::bigint)))`, and the cutover's
 * `CHECK ((block_number < 84000000))`.
 */
export function checkUpperLimits(defs: readonly string[]): number[] {
  const out: number[] = [];
  for (const def of defs) {
    const re = /\(block_number < '?(-?\d+)'?(?:::bigint|::integer)?\)/g;
    for (let m = re.exec(def); m; m = re.exec(def)) {
      const n = Number(m[1]);
      if (Number.isSafeInteger(n)) out.push(n);
    }
  }
  return out;
}

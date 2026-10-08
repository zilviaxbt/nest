/**
 * Explorer Plan A, the one-time cutover (PR-4, design §2, §9; amendments A1,
 * A3, A4, A6, A7, A8). It turns each of the explorer's four history tables
 * (logs, token_transfers, native_transfers, transactions) from today's plain
 * table into a parent RANGE-partitioned on block_number whose lowest range,
 * [MINVALUE, C), is today's table itself, renamed <t>_legacy. Nothing is
 * copied: a NOT VALID CHECK (block_number < C) is added and VALIDATEd, and
 * the attach that follows needs no scan. From then on the partition manager
 * (ExplorerPartitionManager, PR-3) keeps leaves ahead of the head and
 * retires them, legacy included, past retention.
 *
 * DOCTRINE (backend/scripts style): standalone operator script, plain Node
 * ESM, no imports from src/. Where behaviour must match the app the source is
 * cited and MIRRORED, not imported; the repo test
 * src/database/explorerPartitionCutover.test.ts pins the mirrors against the
 * sources (leaf DDL, the schema fingerprint, consumer watermarks).
 *
 * USAGE (the runbook docs/runbooks/explorer-partitioning.md has the pastes)
 *   node scripts/explorer-partition-cutover.mjs <command> [options]
 *
 *   status    [--table <t,..|all>]            read-only: shape, CHECK, leaves, gates, next step
 *   plan      [--cutover C] [disk model flags] read-only: C, its lead, the disk gate (A6)
 *   prune     off|on [--write]                the pruner's switch (explorer:prune_enabled)
 *   constrain --table <t,..|all> --cutover C [--write]
 *   validate  --table <t,..|all> [--write]    long scan; self-cancels on sustained lag
 *   validate  --table <t,..|all> --cancel [--write]   stops this script's running VALIDATEs
 *   swap      --table <t> --cutover C [--write]   one table per run
 *   abort     --table <t,..|all> [--write]    drop the CHECK, or reverse a swap before C
 *   copyback  --table <t,..> | --plan <t@C,..> [--phase swap,suffix,rest,drop] [--write]
 *                                             rollback after C (A3); without --phase a report
 *                                             that prints the PLAN the act pastes take
 *   leafsql   --table <t> --lo <block>         read-only: prints one leaf's creation (paste R1)
 *
 *   --env <path>          dotenv file, default backend/.env (process.env wins, as in the app)
 *   --write               act; without it every command is a dry run that prints the exact
 *                         statements and exits 0 only if --write would go ahead (a copyback
 *                         dry run only reports the explorer stop, which comes after it)
 *   --free-gb <n>         free space on the Postgres volume (df), required by write steps
 *   --last-dump <path>    the nightly dump's stamp, default /var/backups/nest-pg/last-dump.json
 *   --xid-per-day <n>     xid consumption rate; measured over a few seconds when absent
 *   --attempts <n> --retry-sec <s>   lock retries for catalog-only DDL (default 30 x 20 s)
 *   --plan <t@C,..>       copyback: the tables and their C exactly as the report printed
 *                         them; every act paste takes it, so it acts on what was reviewed
 *   --cancel              validate: cancel the running VALIDATEs of this script instead
 *   --json                one JSON document instead of text (the rehearsal reads it)
 *   disk model (A6, design defaults): --inflow-new-gb-day 24.3 --inflow-legacy-gb-day 30
 *     --background-gb-day 6.3 --band-days 0.7 --dump-delta-gb 65 --reserve-gb 100
 *
 * EXIT CODES: 0 done (or the dry run would proceed); 1 refused or failed;
 * 2 usage. copyback --write with --phase swap or suffix: 11 while any table
 * is swapped back with its suffix not yet copied (the explorer must stay
 * stopped; the run prints how to resume); otherwise 10 when the run changed
 * nothing, 0 when every table of the run is swapped back and its suffix
 * copied, 1 for anything else. Only 11 means the explorer must stay down.
 *
 * SAFETY RULES (each one refuses with a reason):
 *   - write steps run only 12:00-20:00Z (never in the 00:30-05:45Z dump
 *     window) and never while a pg_dump session exists; the rollbacks
 *     (abort, a copy-back's swap) run at any hour outside the dump window,
 *     abort also outside the 06:00-10:00Z heal and snapshot band; the AEL
 *     steps re-check the dump before every lock attempt;
 *   - every catalog-only statement that takes ACCESS EXCLUSIVE runs in its own
 *     transaction under lock_timeout 4 s, up to 30 attempts 20 s apart, and
 *     re-verifies the catalog under its lock before changing anything;
 *   - one table at a time, in the order native_transfers, token_transfers,
 *     logs, transactions (the smallest first, as the canary);
 *   - the DEX tables are never named; the only writes outside the four
 *     tables are meta keys this cutover owns, explorer:prune_enabled, and
 *     the empty leaves a swap creates;
 *   - no secret is ever printed: database and RPC URLs are redacted from
 *     every line, errors included.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import dotenv from "dotenv";
import pg from "pg";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ------------------------------ mirrored facts ------------------------------

/** The four tables in cutover order: the smallest first (design §2.4). */
export const CUTOVER_ORDER = Object.freeze(["native_transfers", "token_transfers", "logs", "transactions"]);
/** Blocks per leaf: partitionLayout.ts EXPLORER_PARTITION_BLOCKS. */
export const PRODUCTION_WIDTH = 1_000_000;
/** C = the first multiple of W at or above head + this (design §2.1). */
export const PLAN_LEAD_BLOCKS = 1_200_000;
/** constrain accepts 1,000,000 <= C - head <= 3,000,000 (amendment A8). */
export const MIN_LEAD_BLOCKS = 1_000_000;
export const MAX_LEAD_BLOCKS = 3_000_000;
/** swap needs C - explorerLastBlock >= this (design §2.3 #7). */
export const SWAP_MARGIN_BLOCKS = 200_000;
/** copyback refuses once head - C passes this, about 48 h (amendment A3). */
export const COPYBACK_MAX_PAST_C = 1_700_000;
/** Explorer and DEX lag gates (design §2.3 #2, §2.4). */
export const LAG_MAX_BLOCKS = 500;
export const LAG_VALIDATE_START_BLOCKS = 150;
export const LAG_VALIDATE_CANCEL_BLOCKS = 2_000;
export const LAG_VALIDATE_CANCEL_MS = 10 * 60_000;
/**
 * dexLivePriority.ts DEX_LIVE_LAG_YIELD_BLOCKS / DEX_LIVE_LAG_RESUME_BLOCKS:
 * the app's sticky DEX live-tail gate. Background work pauses once the DEX
 * tail is more than 500 behind and resumes only at <= 350 (review cut-1).
 */
export const DEX_LAG_PAUSE_BLOCKS = 500;
export const DEX_LAG_RESUME_BLOCKS = 350;
/** The application_name of this script's sessions (design §2.2). */
export const CUTOVER_APP_NAME = "nest-explorer-cutover";
/**
 * A VALIDATE session also sets client_connection_check_interval, so that a
 * killed script ends its server-side scan within this interval (review cut-2;
 * PgDatabase.withDedicatedSession does the same for the partition manager).
 */
export const CLIENT_CHECK_INTERVAL = "10s";
/** validate --cancel waits this long for a cancelled VALIDATE to end. */
export const CANCEL_WAIT_MS = 30_000;
/** copyback --write waits this long after `pm2 stop nest-explorer` for its sessions to end (review book-2). */
export const EXPLORER_STOP_WAIT_MS = 60_000;
/** copyback exit codes (review book-2): nothing changed; a table is swapped back with its suffix not copied. */
export const EXIT_COPYBACK_NOTHING = 10;
export const EXIT_COPYBACK_SWAPPED = 11;
/** RoleRosterReporter.ts: ROLE_ROSTER_KEY_PREFIX, ROLE_ROSTER_STALE_MS, EXPLORER_STORAGE_CAPABILITY. */
export const ROSTER_ROLES = Object.freeze(["explorer", "api", "indexer"]);
export const ROSTER_PREFIX = "monitor:roster:";
export const ROSTER_STALE_MS = 90_000;
export const STORAGE_CAPABILITY = "explorer-storage/2";
/** metaRecords.ts EXPLORER_PARTITIONS_KEY; the record must be fresher than this (design §2.3 #5). */
export const MANAGER_RECORD_KEY = "monitor:partitions:explorer";
export const MANAGER_RECORD_MAX_AGE_MS = 10 * 60_000;
/** retentionFloors.ts keys; the floors must be fresher than this (design §2.3 #6). */
export const META_RETENTION_FLOORS = "explorer:retention_floors";
export const META_STORAGE_FLOORS = "explorer:storage_floors";
export const META_PRUNE_ENABLED = "explorer:prune_enabled";
export const META_LEGACY_PREFIX = "explorer:partitioning:legacy:";
export const META_COPYBACK_PREFIX = "explorer:partitioning:copyback:";
export const FLOORS_MAX_AGE_SEC = 300;
/** CoreIndexer.ts META_EXPLORER_LAST_BLOCK; dexLivePriority.ts META_DEX_LAST_BLOCK (dex_meta). */
export const META_EXPLORER_LAST_BLOCK = "explorerLastBlock";
export const DEX_META_LAST_BLOCK = "lastProcessedBlock";
/** PgDatabase.ts: the explorer store's schema files and their schema_state key. */
export const SCHEMA_FILES = Object.freeze(["schema-explorer.sql", "schema-alerts.sql"]);
export const SCHEMA_STATE_KEY = "schema-explorer.sql+schema-alerts.sql";
/** A transaction older than this holding a lock on the table blocks a swap (design §2.3 #7). */
export const OLD_LOCK_SEC = 600;
/** design §2.7 / ExplorerPartitionManager.ts DUMP_WINDOW_UTC and HEAL_BAND_UTC, minutes after midnight UTC. */
export const WRITE_WINDOW_UTC = Object.freeze({ from: 12 * 60, to: 20 * 60 });
export const DUMP_WINDOW_UTC = Object.freeze({ from: 30, to: 5 * 60 + 45 });
/** 06:00-10:00Z: the heal and host-snapshot band, where an ACCESS EXCLUSIVE commit could hang (review cut-5). */
export const HEAL_BAND_UTC = Object.freeze({ from: 6 * 60, to: 10 * 60 });
/** Catalog-only DDL: lock wait per attempt, attempts, pause (design §2.4). */
export const LOCK_TIMEOUT_MS = 4_000;
export const DEFAULT_ATTEMPTS = 30;
export const DEFAULT_RETRY_SEC = 20;
/** Average chain rate the disk model converts the lead with (design §10.1: 852.5 k blocks/day). */
export const BLOCKS_PER_DAY = 852_500;
/**
 * Planning copy rates for the copyback ETAs, rows per second: about a quarter
 * of what the rehearsal measured on a local NVMe disk (runbook §12: transactions
 * 42-77 k/s, native_transfers 56 k/s), for the box's SATA disk under live load.
 */
export const COPY_ROWS_PER_SEC = Object.freeze({ logs: 20_000, token_transfers: 20_000, native_transfers: 25_000, transactions: 12_000 });
/** The NEST_ROLE pool names an explorer process connects with (PgDatabase.ts, PgPartitionAdmin.ts). */
export const EXPLORER_APP_NAMES = Object.freeze(["nest-explorer", "nest-explorer-partmaint", "nest-all"]);
/**
 * ExplorerPartitionManager.ts CONSUMER_WATERMARKS (design §5.4 condition 4).
 * Every one of them that is present sets S (review back-9): a watermark far
 * behind the head in chain time may belong to a consumer that is catching up,
 * and one read cannot tell it from a stopped one.
 */
export const CONSUMER_WATERMARKS = Object.freeze({
  transactions: ["explorerRelBlock", "explorer:nft_sales_block"],
  token_transfers: ["explorerRelBlock", "explorer:nft_sales_block", "alerts:transfers_block"],
  native_transfers: ["alerts:native_block"],
  logs: ["explorer:nft_sales_block"],
});

/** partitionLayout.ts LEAF_RELOPTIONS: every manager leaf carries exactly these. */
export const LEAF_RELOPTIONS = Object.freeze({
  autovacuum_vacuum_scale_factor: "0.02",
  autovacuum_vacuum_cost_delay: "10",
  autovacuum_analyze_scale_factor: "0.1",
  autovacuum_analyze_threshold: "500000",
});
/** partitionLayout.ts LEAF_INDEXES. */
export const LEAF_INDEXES = Object.freeze({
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
/** The production columns of each table (prod DDL, schemaExplorer.test.ts PRODUCTION), in order. */
export const TABLE_COLUMNS = Object.freeze({
  logs: ["tx_hash", "log_index", "block_number", "ts", "address", "topic0", "topic1", "topic2", "topic3", "data", "event_name", "decoded", "decoder"],
  token_transfers: ["chain_id", "tx_hash", "log_index", "block_number", "ts", "token", "from_addr", "to_addr", "amount", "decimals", "symbol", "name", "is_mint", "is_burn"],
  native_transfers: ["tx_hash", "block_number", "ts", "from_addr", "to_addr", "value", "is_internal"],
  // PgExplorerRepositories.ts TX_COLS
  transactions: [
    "hash", "block_number", "block_hash", "ts", "tx_index", "from_addr", "to_addr", "created_contract", "nonce", "value",
    "gas", "gas_price", "max_fee", "max_priority_fee", "tx_type", "input", "method_selector", "method_name", "status",
    "gas_used", "effective_gas_price", "fee", "log_count", "token_transfer_count", "category", "error",
  ],
});
/** The copy order inside a batch (amendment A3). */
export const COPY_ORDER = Object.freeze({
  logs: "block_number, log_index",
  token_transfers: "block_number, log_index",
  native_transfers: "block_number, tx_hash",
  transactions: "block_number, tx_index",
});
/** Production's ON CONFLICT(hash) DO UPDATE list (PgExplorerRepositories.ts TX_CONFLICT at ca9059f). */
export const TX_CONFLICT_SET = [
  "block_number = excluded.block_number",
  "block_hash = excluded.block_hash",
  "ts = excluded.ts",
  "tx_index = excluded.tx_index",
  "to_addr = excluded.to_addr",
  "created_contract = excluded.created_contract",
  "status = COALESCE(excluded.status, transactions.status)",
  "gas_used = COALESCE(excluded.gas_used, transactions.gas_used)",
  "effective_gas_price = COALESCE(excluded.effective_gas_price, transactions.effective_gas_price)",
  "fee = COALESCE(excluded.fee, transactions.fee)",
  "log_count = excluded.log_count",
  "token_transfer_count = excluded.token_transfer_count",
  "category = excluded.category",
  "error = excluded.error",
  "method_name = excluded.method_name",
].join(", ");

// --------------------------------- helpers ----------------------------------

export class UsageError extends Error {}
export class RefusedError extends Error {}

const TABLE_SET = new Set(CUTOVER_ORDER);
const isInt = (v) => Number.isSafeInteger(v);
const minutesUtc = (ms) => {
  const d = new Date(ms);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
};
const inWindow = (ms, w) => {
  const m = minutesUtc(ms);
  return m >= w.from && m < w.to;
};
const hhmm = (ms) => new Date(ms).toISOString().slice(11, 16) + "Z";
const fmt = (n) => (isInt(n) ? n.toLocaleString("en-US") : String(n));
export const legacyName = (t) => `${t}_legacy`;
export const tailName = (t) => `${t}_tail`;
export const rangeName = (t) => `${t}_legacy_range`;
export function leafName(t, lo, width) {
  if (!isInt(lo) || lo < 0 || lo % width !== 0) throw new Error(`leaf bound ${lo} is not a multiple of ${width}`);
  const index = lo / width;
  if (index > 9_999) throw new Error(`leaf index ${index} does not fit four digits`);
  return `${t}_p${String(index).padStart(4, "0")}`;
}
function assertTable(t) {
  if (!TABLE_SET.has(t)) throw new Error(`not an explorer history table: ${JSON.stringify(t)}`);
}

/** Scrubs every URL this run was given, and anything URL-with-credentials-shaped, out of a line. */
export function makeRedactor(secrets) {
  const whole = [];
  const parts = [];
  for (const s of secrets) {
    if (!s) continue;
    whole.push(s);
    try {
      const u = new URL(s);
      if (u.password) parts.push(decodeURIComponent(u.password), u.password);
      // A hosted RPC provider carries its key as a path segment or a query; a database URL's path is just its name.
      if (/^(https?|wss?):$/i.test(u.protocol) && u.pathname.length > 1) parts.push(u.pathname.slice(1));
      if (u.search.length > 1) parts.push(u.search.slice(1));
    } catch {
      /* not a URL */
    }
  }
  // Fragments shorter than 8 characters would garble ordinary words; whole URLs are always scrubbed.
  const all = [...new Set([...whole, ...parts.filter((x) => x.length >= 8)])].sort((a, b) => b.length - a.length);
  return (text) => {
    let out = String(text);
    for (const s of all) out = out.split(s).join("[redacted]");
    return out.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, "$1[redacted]@");
  };
}

/** The upper limits `block_number < X` in CHECK definitions (partitionLayout.ts checkUpperLimits). */
export function checkUpperLimits(defs) {
  const out = [];
  for (const def of defs) {
    const re = /\(block_number < '?(-?\d+)'?(?:::bigint|::integer)?\)/g;
    for (let m = re.exec(def); m; m = re.exec(def)) {
      const n = Number(m[1]);
      if (isInt(n)) out.push(n);
    }
  }
  return out;
}

/** A range bound as pg_get_expr(relpartbound, 0) prints it: { lo, hi } with null for MINVALUE / MAXVALUE. */
export function parseRangeBound(text) {
  if (typeof text !== "string") return null;
  if (/^\s*DEFAULT\s*$/i.test(text)) return { default: true };
  const m = /FOR VALUES FROM \((MINVALUE|'?-?\d+'?)\) TO \((MAXVALUE|'?-?\d+'?)\)/i.exec(text);
  if (!m) return null;
  const num = (s) => (/^(MINVALUE|MAXVALUE)$/i.test(s) ? null : Number(s.replace(/'/g, "")));
  return { lo: num(m[1]), hi: num(m[2]) };
}

/** The explorer store's fingerprint exactly as PgDatabase.init computes it: sha256 over name, NUL, sql, NUL. */
export function schemaFingerprint(files) {
  const h = crypto.createHash("sha256");
  for (const f of files) h.update(f.name).update("\0").update(f.sql).update("\0");
  return h.digest("hex");
}

/** schemaExplorer.test.ts guards: no CREATE INDEX / ALTER TABLE on the four names; keyless partitioned parents. */
const HISTORY_NAME = String.raw`(?:public\.)?(?:"?)(logs|token_transfers|native_transfers|transactions)(?:"?)`;
export const INDEX_ON_HISTORY_RE = new RegExp(
  String.raw`\bCREATE\s+(?:UNIQUE\s+)?INDEX\b[^;]*?\bON\s+(?:ONLY\s+)?${HISTORY_NAME}\s*(?:USING\s+\w+\s*)?\(`,
  "i",
);
export const ALTER_HISTORY_RE = new RegExp(String.raw`\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?${HISTORY_NAME}\b(?!_)`, "i");
/** Problems that make the boot DDL unsafe once a table is partitioned (design §2.3 #4); [] = safe. */
export function bootDdlProblems(files) {
  const out = [];
  for (const f of files) {
    const sql = f.sql.replace(/--[^\n]*/g, "");
    if (INDEX_ON_HISTORY_RE.test(sql)) out.push(`${f.name}: CREATE INDEX on a history table`);
    if (ALTER_HISTORY_RE.test(sql)) out.push(`${f.name}: ALTER TABLE on a history table`);
    if (f.name === "schema-explorer.sql") {
      for (const t of CUTOVER_ORDER) {
        const re = new RegExp(String.raw`CREATE TABLE IF NOT EXISTS ${t} \(([^;]*)\)\s*PARTITION BY RANGE \(block_number\);`);
        const m = re.exec(sql);
        if (!m) out.push(`${f.name}: ${t} is not declared as a RANGE (block_number) parent`);
        else if (/\bPRIMARY\s+KEY\b|\bUNIQUE\b/i.test(m[1])) out.push(`${f.name}: ${t} parent declares a key`);
      }
    }
  }
  return out;
}

// --------------------------------- arguments --------------------------------

const COMMANDS = new Set(["status", "plan", "prune", "constrain", "validate", "swap", "abort", "copyback", "leafsql"]);
const PHASES = ["swap", "suffix", "rest", "drop"];
const NUMERIC_FLAGS = {
  "--cutover": "cutover",
  "--lo": "lo",
  "--free-gb": "freeGb",
  "--xid-per-day": "xidPerDay",
  "--attempts": "attempts",
  "--retry-sec": "retrySec",
  "--batch-blocks": "batchBlocks",
  "--inflow-new-gb-day": "inflowNew",
  "--inflow-legacy-gb-day": "inflowLegacy",
  "--background-gb-day": "background",
  "--band-days": "bandDays",
  "--dump-delta-gb": "dumpDelta",
  "--reserve-gb": "reserve",
};
const STRING_FLAGS = { "--table": "table", "--env": "env", "--last-dump": "lastDump", "--phase": "phase", "--plan": "plan" };
const BOOLEAN_FLAGS = { "--write": "write", "--json": "json", "--help": "help", "-h": "help", "--cancel": "cancel" };

/**
 * A copy-back plan as the report prints it (reviews book-1, back-5):
 * `<table>@<C>` joined by commas, e.g. `transactions@84000000,logs@84000000`.
 * The act pastes take it instead of a table list, so they act on exactly the
 * tables the report showed, and each table's C is checked against the catalog.
 */
export function parsePlan(text) {
  const raw = String(text ?? "").trim();
  if (!/^[a-z_]+@\d+(,[a-z_]+@\d+)*$/.test(raw)) throw new UsageError(`--plan must look like transactions@84000000,logs@84000000 (copy it from the copyback report), got ${JSON.stringify(raw)}`);
  const out = [];
  for (const part of raw.split(",")) {
    const [t, c] = part.split("@");
    if (!TABLE_SET.has(t)) throw new UsageError(`--plan names unknown table ${JSON.stringify(t)}`);
    if (out.some((p) => p.t === t)) throw new UsageError(`--plan lists ${t} twice`);
    const n = Number(c);
    if (!isInt(n) || n <= 0) throw new UsageError(`--plan: ${t}@${c} is not a block number`);
    out.push({ t, c: n });
  }
  return out;
}
/** The report's PLAN line for these tables and their C, in copy-back order. */
export function formatPlan(entries) {
  return entries.map(({ t, c }) => `${t}@${c}`).join(",");
}

/** Parse argv (without node and the script). Throws UsageError. */
export function parseArgs(argv) {
  const o = {
    command: null,
    pruneValue: null,
    tables: [],
    write: false,
    json: false,
    help: false,
    cancel: false,
    planEntries: null,
    env: path.join(__dirname, "..", ".env"),
    lastDump: "/var/backups/nest-pg/last-dump.json",
    attempts: DEFAULT_ATTEMPTS,
    retrySec: DEFAULT_RETRY_SEC,
    batchBlocks: 20_000,
    inflowNew: 24.3,
    inflowLegacy: 30,
    background: 6.3,
    bandDays: 0.7,
    dumpDelta: 65,
    reserve: 100,
    phases: null,
  };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a in BOOLEAN_FLAGS) {
      o[BOOLEAN_FLAGS[a]] = true;
    } else if (a in NUMERIC_FLAGS || a in STRING_FLAGS) {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("--")) throw new UsageError(`${a} needs a value`);
      i += 1;
      if (a in STRING_FLAGS) o[STRING_FLAGS[a]] = v;
      else {
        if (!/^-?\d+(\.\d+)?$/.test(v)) throw new UsageError(`${a} must be a number, got ${JSON.stringify(v)}`);
        o[NUMERIC_FLAGS[a]] = Number(v);
      }
    } else if (a.startsWith("-")) {
      throw new UsageError(`unknown option ${a}`);
    } else rest.push(a);
  }
  if (o.help) return o;
  o.command = rest.shift() ?? null;
  if (!o.command || !COMMANDS.has(o.command)) throw new UsageError(`first argument must be one of ${[...COMMANDS].join(", ")}`);
  if (o.command === "prune") {
    o.pruneValue = rest.shift() ?? null;
    if (o.pruneValue !== "on" && o.pruneValue !== "off") throw new UsageError("prune takes on or off");
  }
  if (rest.length) throw new UsageError(`unexpected argument ${JSON.stringify(rest[0])}`);
  if (o.cutover !== undefined && (!isInt(o.cutover) || o.cutover <= 0)) throw new UsageError("--cutover must be a positive integer block number");
  if (o.freeGb !== undefined && !(o.freeGb >= 0)) throw new UsageError("--free-gb must be >= 0");
  if (!isInt(o.attempts) || o.attempts < 1 || o.attempts > 60) throw new UsageError("--attempts must be 1..60");
  if (!(o.retrySec >= 0 && o.retrySec <= 300)) throw new UsageError("--retry-sec must be 0..300");
  if (!isInt(o.batchBlocks) || o.batchBlocks < 1_000 || o.batchBlocks > 50_000) throw new UsageError("--batch-blocks must be 1000..50000");
  // Tables.
  if (o.table !== undefined) {
    const raw = o.table.trim();
    const list = raw === "all" ? [...CUTOVER_ORDER] : raw.split(",").map((s) => s.trim()).filter(Boolean);
    for (const t of list) if (!TABLE_SET.has(t)) throw new UsageError(`unknown table ${JSON.stringify(t)} (one of ${CUTOVER_ORDER.join(", ")}, or all)`);
    if (new Set(list).size !== list.length) throw new UsageError("a table is listed twice");
    o.tables = list;
  }
  if (o.plan !== undefined) {
    if (o.command !== "copyback") throw new UsageError("--plan is a copyback option");
    if (o.table !== undefined) throw new UsageError("--plan carries the tables: drop --table");
    o.planEntries = parsePlan(o.plan);
    o.tables = o.planEntries.map((p) => p.t);
  }
  if (o.cancel && o.command !== "validate") throw new UsageError("--cancel is a validate option");
  const needsTables = ["constrain", "validate", "swap", "abort", "copyback", "leafsql"];
  if (needsTables.includes(o.command) && o.tables.length === 0) throw new UsageError(`${o.command} needs --table${o.command === "copyback" ? " (or --plan)" : ""}`);
  if (o.command === "status" && o.tables.length === 0) o.tables = [...CUTOVER_ORDER];
  if (["constrain", "validate", "abort"].includes(o.command)) {
    // One table at a time, in cutover order (abort: the reverse, newest swap first).
    const order = o.command === "abort" ? [...CUTOVER_ORDER].reverse() : CUTOVER_ORDER;
    o.tables = order.filter((t) => o.tables.includes(t));
  }
  if (o.command === "swap" && o.tables.length !== 1) throw new UsageError("swap takes exactly one table per run (design §9.2 C)");
  if (o.command === "leafsql" && (o.tables.length !== 1 || !isInt(o.lo) || o.lo < 0)) throw new UsageError("leafsql takes one --table and --lo <block>");
  if (o.command === "copyback") {
    // Transactions first (amendment A3), then the order given.
    o.tables = [...o.tables.filter((t) => t === "transactions"), ...o.tables.filter((t) => t !== "transactions")];
  }
  if ((o.command === "constrain" || o.command === "swap") && o.cutover === undefined) throw new UsageError(`${o.command} needs --cutover C (from plan)`);
  if (o.phase !== undefined) {
    if (o.command !== "copyback") throw new UsageError("--phase is a copyback option");
    const list = o.phase.split(",").map((s) => s.trim()).filter(Boolean);
    for (const p of list) if (!PHASES.includes(p)) throw new UsageError(`unknown phase ${JSON.stringify(p)} (swap, suffix, rest, drop)`);
    o.phases = PHASES.filter((p) => list.includes(p));
  }
  if (o.command === "copyback" && o.write && !o.phases) throw new UsageError("copyback --write needs --phase (swap,suffix | rest | drop)");
  // Without --phase a copyback dry run is the report (paste F1): C, S, rows, ETAs and the PLAN.
  o.report = o.command === "copyback" && !o.phases;
  if (o.report) o.phases = [...PHASES];
  return o;
}

export const USAGE = `Usage: node scripts/explorer-partition-cutover.mjs <command> [options]
  status    [--table <t,..|all>]
  plan      [--cutover C]
  prune     off|on [--write]
  constrain --table <t,..|all> --cutover C [--write]
  validate  --table <t,..|all> [--cancel] [--write]
  swap      --table <t> --cutover C [--write]
  abort     --table <t,..|all> [--write]
  copyback  --table <t,..> | --plan <t@C,..> [--phase swap,suffix,rest,drop] [--write]
  leafsql   --table <t> --lo <block>
Options: --env <path>  --write  --free-gb <n>  --last-dump <path>  --xid-per-day <n>
         --attempts <n>  --retry-sec <s>  --batch-blocks <n>  --json
Dry run by default; see docs/runbooks/explorer-partitioning.md.`;

// --------------------------------- disk model -------------------------------

/**
 * Amendment A6: required_free = I_new·(R+δ+H) + I_legacy·L + B·(L+R+δ+H) + ΔD + reserve,
 * with L = (C - head) / BLOCKS_PER_DAY days and R = the base retention window.
 */
export function requiredFreeGb({ c, head, retentionDays, holdHours, opts }) {
  const L = Math.max(0, (c - head) / BLOCKS_PER_DAY);
  const R = retentionDays;
  const d = opts.bandDays;
  const H = holdHours / 24;
  const total = opts.inflowNew * (R + d + H) + opts.inflowLegacy * L + opts.background * (L + R + d + H) + opts.dumpDelta + opts.reserve;
  return {
    gb: Math.ceil(total),
    terms: { L: +L.toFixed(2), R, delta: d, H: +H.toFixed(2), I_new: opts.inflowNew, I_legacy: opts.inflowLegacy, B: opts.background, dumpDelta: opts.dumpDelta, reserve: opts.reserve },
  };
}

/** C the plan proposes: the first multiple of W at or above head + PLAN_LEAD_BLOCKS. */
export function planCutover(head, width) {
  return Math.ceil((head + PLAN_LEAD_BLOCKS) / width) * width;
}

// ------------------------------- preconditions ------------------------------

const pass = (id, detail) => ({ id, ok: true, detail });
const fail = (id, detail) => ({ id, ok: false, detail });
const skip = (id, detail) => ({ id, ok: true, skipped: true, detail });

/** Gate: 12:00-20:00Z (which is never inside 00:30-05:45Z). */
export function checkWindow(nowMs) {
  if (inWindow(nowMs, DUMP_WINDOW_UTC)) return fail("window", `${hhmm(nowMs)} is inside the 00:30-05:45Z dump window`);
  if (!inWindow(nowMs, WRITE_WINDOW_UTC)) return fail("window", `${hhmm(nowMs)} is outside 12:00-20:00Z`);
  return pass("window", `${hhmm(nowMs)} is inside 12:00-20:00Z`);
}
/**
 * Gate for abort, a rollback (review cut-5): any hour outside the 00:30-05:45Z
 * dump window, whose NOWAIT workers an ACCESS EXCLUSIVE request breaks, and
 * outside the 06:00-10:00Z heal and snapshot band, where the host snapshot can
 * freeze the guest's writes under an ACCESS EXCLUSIVE commit. A swap that
 * committed at 19:59Z can then still be reversed the same evening.
 */
export function checkRollbackWindow(nowMs) {
  if (inWindow(nowMs, DUMP_WINDOW_UTC)) return fail("window", `${hhmm(nowMs)} is inside the 00:30-05:45Z dump window`);
  if (inWindow(nowMs, HEAL_BAND_UTC)) return fail("window", `${hhmm(nowMs)} is inside the 06:00-10:00Z heal and snapshot band`);
  return pass("window", `${hhmm(nowMs)} is outside 00:30-05:45Z and 06:00-10:00Z`);
}
export function checkDump(facts) {
  if (facts.dumpSessions === null) return fail("dump", "pg_stat_activity not readable");
  return facts.dumpSessions > 0 ? fail("dump", `${facts.dumpSessions} pg_dump session(s) active`) : pass("dump", "no pg_dump session");
}
export function checkLag(facts, max = LAG_MAX_BLOCKS, id = "lag") {
  if (facts.chainHead === null) return fail(id, "chain head not readable over RPC_URL");
  if (facts.explorerLastBlock === null) return fail(id, "explorerLastBlock not set");
  const lag = facts.chainHead - facts.explorerLastBlock;
  return lag <= max ? pass(id, `explorer lag ${fmt(lag)} <= ${max}`) : fail(id, `explorer lag ${fmt(lag)} > ${max}`);
}
export function checkDex(facts) {
  if (facts.chainHead === null) return fail("dex", "chain head not readable over RPC_URL");
  if (facts.dexLastBlock === null) return fail("dex", "DEX watermark (dex_meta lastProcessedBlock) not readable");
  const lag = facts.chainHead - facts.dexLastBlock;
  return lag <= DEX_LAG_PAUSE_BLOCKS ? pass("dex", `DEX live tail lag ${fmt(lag)} <= ${DEX_LAG_PAUSE_BLOCKS}`) : fail("dex", `DEX live tail is behind: lag ${fmt(lag)} > ${DEX_LAG_PAUSE_BLOCKS}`);
}
/**
 * The app's sticky DEX live-tail gate (dexLivePriority.ts), for work this
 * script does in steps (review cut-1): closed once the DEX tail is more than
 * 500 behind, or unreadable, and open again only at <= 350. It starts open,
 * since every step's preconditions have just passed checkDex.
 */
export function makeDexGate() {
  let open = true;
  return (head, dexLast) => {
    const lag = head === null || dexLast === null || head === undefined || dexLast === undefined ? null : head - dexLast;
    if (lag === null || lag > DEX_LAG_PAUSE_BLOCKS) open = false;
    else if (lag <= DEX_LAG_RESUME_BLOCKS) open = true;
    return { open, lag };
  };
}
/** Amendment A4: monitor:roster:{explorer,api,indexer} each exist, < 90 s old, carry explorer-storage/2. */
export function checkRoster(facts, nowMs) {
  const bad = [];
  const good = [];
  for (const role of ROSTER_ROLES) {
    const r = facts.roster[role];
    if (!r) {
      bad.push(`${role}: no record`);
      continue;
    }
    if (r.unparseable) {
      bad.push(`${role}: record does not parse`);
      continue;
    }
    const age = nowMs - r.updatedAt;
    if (!isInt(r.updatedAt) || age > ROSTER_STALE_MS) bad.push(`${role}: stale (${isInt(r.updatedAt) ? Math.round(age / 1000) + " s" : "no updatedAt"})`);
    else if (age < -60_000) bad.push(`${role}: updatedAt ${Math.round(-age / 1000)} s in the future (clock skew)`);
    else if (!r.capabilities.includes(STORAGE_CAPABILITY)) bad.push(`${role}: build lacks ${STORAGE_CAPABILITY}`);
    else good.push(`${role} ${Math.round(age / 1000)} s`);
  }
  return bad.length ? fail("roster", bad.join("; ")) : pass("roster", `fresh with ${STORAGE_CAPABILITY}: ${good.join(", ")}`);
}
export function checkBootDdl(facts) {
  const s = facts.schema;
  if (s.problems.length) return fail("boot-ddl", s.problems.join("; "));
  if (!s.applied) return fail("boot-ddl", `schema_state has no row for ${SCHEMA_STATE_KEY}`);
  if (s.applied !== s.checkout) return fail("boot-ddl", `schema_state fingerprint ${s.applied.slice(0, 12)} differs from this checkout's ${s.checkout.slice(0, 12)}: deploy (the explorer applies it at boot) first`);
  return pass("boot-ddl", `partition-safe schema files, applied (${s.checkout.slice(0, 12)})`);
}
/**
 * Design §2.3 #5, and review cut-3: the manager has published within 10
 * minutes (its last finished pass, as the dashboard judges it), it is enabled,
 * and that pass reported no error. The cutover relies on it: a disabled
 * manager still publishes, but its stale-CHECK guard drops nothing and its
 * create-ahead makes no leaf.
 */
export function checkManager(facts, nowMs) {
  const at = facts.managerRecordAt;
  const rec = facts.managerRecord;
  if (!isInt(at) || !rec || typeof rec !== "object") return fail("manager", `${MANAGER_RECORD_KEY} absent: the PR-3 manager has not published`);
  const age = nowMs - at;
  if (age > MANAGER_RECORD_MAX_AGE_MS) return fail("manager", `status record ${Math.round(age / 60_000)} min old (> 10 min)`);
  if (rec.enabled !== true) {
    return fail("manager", "the partition manager is disabled (EXPLORER_PARTITION_MANAGER_ENABLED): its stale-CHECK guard drops nothing and it makes no leaf; enable it and restart the explorer first");
  }
  if (rec.lastError) return fail("manager", `the manager's last pass failed: ${String(rec.lastError).slice(0, 200)}`);
  return pass("manager", `enabled; last pass ${Math.round(age / 1000)} s ago, no error`);
}
/** Design §2.3 #6 floors: fresh (< 5 min) while pruning runs; frozen by design while the operator switch is off. */
export function checkFloors(facts, nowMs) {
  if (!(facts.env.retentionDays > 0)) return skip("floors", "retention disabled (EXPLORER_RETENTION_DAYS=0)");
  const f = facts.floors;
  if (!f) return fail("floors", `${META_RETENTION_FLOORS} absent or unreadable: PR-2's pruner has not published`);
  if (f.policy.days !== facts.env.retentionDays || f.policy.txMult !== facts.env.txMult) {
    return fail("floors", `floors computed under days=${f.policy.days}/txMult=${f.policy.txMult}, .env says ${facts.env.retentionDays}/${facts.env.txMult}`);
  }
  const age = Math.round(nowMs / 1000 - f.at);
  if (facts.pruneEnabled === false) return pass("floors", `frozen by the operator pause (last raised ${age} s ago)`);
  return age <= FLOORS_MAX_AGE_SEC ? pass("floors", `last raised ${age} s ago`) : fail("floors", `last raised ${age} s ago (> ${FLOORS_MAX_AGE_SEC} s) while pruning is on`);
}
export function checkDisk(facts, opts, c) {
  if (opts.freeGb === undefined) return fail("disk", "pass --free-gb from df of the Postgres volume");
  if (c === null) return fail("disk", "no cutover block to size the gate with");
  const head = facts.indexedHead ?? 0;
  const need = requiredFreeGb({ c, head, retentionDays: facts.env.retentionDays || 7, holdHours: facts.env.holdHours, opts });
  return opts.freeGb >= need.gb ? pass("disk", `${opts.freeGb} GB free >= required ${need.gb} GB`) : fail("disk", `${opts.freeGb} GB free < required ${need.gb} GB (A6, terms ${JSON.stringify(need.terms)})`);
}
export function checkLastDump(facts) {
  const d = facts.lastDump;
  if (!d) return fail("last-dump", "last-dump.json not readable (pass --last-dump <path>)");
  if (d.error) return fail("last-dump", d.error);
  return d.status === "ok" ? pass("last-dump", `last dump ok, finished ${d.finishedAt ?? "?"}`) : fail("last-dump", `last dump status ${JSON.stringify(d.status)}`);
}
/** Per table: plain, only its PK unique, nothing depends on it, xid age inside the budget. */
export function checkTableShape(t, tf, facts, { requireCheck = null } = {}) {
  const out = [];
  if (tf.relkind !== "r") out.push(fail(`${t}:shape`, `public.${t} is ${tf.relkind === null ? "missing" : `relkind '${tf.relkind}'`}, not a plain table`));
  else if (tf.isPartition) out.push(fail(`${t}:shape`, `public.${t} is itself a partition`));
  else out.push(pass(`${t}:shape`, "plain table"));
  if (tf.relkind === "r") {
    const uniq = tf.uniqueIndexes ?? [];
    const ok = uniq.length === 1 && uniq[0].primary;
    out.push(ok ? pass(`${t}:unique`, `only ${uniq[0].name}`) : fail(`${t}:unique`, `unique indexes ${JSON.stringify(uniq.map((u) => u.name))}, expected exactly the primary key`));
    const deps = tf.dependents ?? [];
    out.push(deps.length ? fail(`${t}:dependents`, deps.join("; ")) : pass(`${t}:dependents`, "no trigger, rule, view, publication, policy or statistics object"));
    const max = facts.freezeMaxAge;
    const rate = facts.xidPerDay;
    if (!isInt(tf.xidAge) || !isInt(max)) out.push(fail(`${t}:xid`, "age(relfrozenxid) or autovacuum_freeze_max_age not readable"));
    else if (typeof rate !== "number" || !(rate >= 0)) out.push(fail(`${t}:xid`, "xid rate unknown (pass --xid-per-day)"));
    else {
      const budget = max - 20 * rate;
      out.push(tf.xidAge < budget ? pass(`${t}:xid`, `age ${fmt(tf.xidAge)} < ${fmt(Math.floor(budget))} (freeze_max_age - 20 d x ${fmt(Math.round(rate))}/d)`) : fail(`${t}:xid`, `age(relfrozenxid) ${fmt(tf.xidAge)} >= ${fmt(Math.floor(budget))}: an anti-wraparound vacuum would land on legacy`));
    }
  }
  if (requireCheck !== null && tf.relkind === "r") {
    const k = tf.check;
    if (!k) out.push(fail(`${t}:check`, `no ${rangeName(t)} (constrain first)`));
    else if (k.c !== requireCheck.c) out.push(fail(`${t}:check`, `${rangeName(t)} is at ${fmt(k.c)}, --cutover says ${fmt(requireCheck.c)}`));
    else if (requireCheck.validated && !k.validated) out.push(fail(`${t}:check`, `${rangeName(t)} is NOT VALID (validate first)`));
    else out.push(pass(`${t}:check`, `${rangeName(t)} CHECK (block_number < ${fmt(k.c)})${k.validated ? " validated" : " NOT VALID"}`));
  }
  return out;
}
/** Amendment A8: C % W = 0 and 1M <= C - head <= 3M. */
export function checkCutoverBlock(c, facts) {
  const w = facts.width;
  const head = facts.indexedHead;
  if (c % w !== 0) return fail("cutover", `C ${fmt(c)} is not a multiple of the leaf width ${fmt(w)}`);
  if (!isInt(head)) return fail("cutover", "indexed head not readable");
  const lead = c - head;
  if (lead < MIN_LEAD_BLOCKS) return fail("cutover", `C - head = ${fmt(lead)} < ${fmt(MIN_LEAD_BLOCKS)} (take a fresh C from plan)`);
  if (lead > MAX_LEAD_BLOCKS) return fail("cutover", `C - head = ${fmt(lead)} > ${fmt(MAX_LEAD_BLOCKS)}`);
  return pass("cutover", `C ${fmt(c)} = head ${fmt(head)} + ${fmt(lead)}, a multiple of ${fmt(w)}`);
}
export function checkSwapMargin(c, facts, id = "margin") {
  if (!isInt(facts.explorerLastBlock)) return fail(id, "explorerLastBlock not set");
  const m = c - facts.explorerLastBlock;
  return m >= SWAP_MARGIN_BLOCKS ? pass(id, `C - explorerLastBlock = ${fmt(m)} >= ${fmt(SWAP_MARGIN_BLOCKS)}`) : fail(id, `C - explorerLastBlock = ${fmt(m)} < ${fmt(SWAP_MARGIN_BLOCKS)}: abort and take a fresh C`);
}
/**
 * Review cut-2: no abort while a VALIDATE of the table's CHECK runs. Its
 * ACCESS EXCLUSIVE request would queue behind the scan's SHARE UPDATE
 * EXCLUSIVE, and every reader and writer of the table behind it, for 4 s an
 * attempt, and could never be granted until the scan ends.
 */
export function checkNoValidate(t, sessions) {
  const running = (sessions ?? []).filter((s) => s.t === t);
  if (!running.length) return pass(`${t}:validate`, `no VALIDATE of ${rangeName(t)} is running`);
  const who = running.map((s) => `pid ${s.pid} (${s.app || "no application_name"}, ${s.state}, ${fmt(s.secs)} s)`).join(", ");
  return fail(`${t}:validate`, `a VALIDATE of ${rangeName(t)} is running: ${who}; stop it first: validate --table ${t} --cancel --write`);
}
export function checkOldLocks(t, tf) {
  const holders = tf.oldLockHolders ?? [];
  return holders.length ? fail(`${t}:old-locks`, `transactions older than 10 min hold locks on it: ${holders.join(", ")}`) : pass(`${t}:old-locks`, "no transaction older than 10 min holds a lock on it");
}

/** The shared gates of constrain, validate and swap (design §2.3 items 1-8). */
export function commonGates(facts, opts, nowMs, c, { lagMax = LAG_MAX_BLOCKS } = {}) {
  return [
    checkWindow(nowMs),
    checkDump(facts),
    checkLag(facts, lagMax),
    checkDex(facts),
    checkRoster(facts, nowMs),
    checkBootDdl(facts),
    checkManager(facts, nowMs),
    checkFloors(facts, nowMs),
    checkDisk(facts, opts, c),
    checkLastDump(facts),
  ];
}

// --------------------------------- SQL text ---------------------------------

/** partitionLayout.ts leafCreationStatements, mirrored: one leaf's creation, between BEGIN and COMMIT. */
export function leafStatements(t, lo, hi, width) {
  assertTable(t);
  const name = leafName(t, lo, width);
  const options = Object.entries(LEAF_RELOPTIONS).map(([k, v]) => `${k} = ${v}`).join(", ");
  const out = [`CREATE TABLE public.${name} (LIKE public.${t} INCLUDING DEFAULTS INCLUDING STORAGE INCLUDING COMPRESSION) WITH (${options})`];
  for (const ix of LEAF_INDEXES[t]) {
    const cols = ix.columns.join(", ");
    if (ix.primary) out.push(`ALTER TABLE public.${name} ADD CONSTRAINT ${name}_${ix.suffix} PRIMARY KEY (${cols})`);
    else out.push(`CREATE INDEX ${name}_${ix.suffix} ON public.${name} (${cols})${ix.where ? ` WHERE ${ix.where}` : ""}`);
  }
  out.push(`ALTER TABLE public.${t} ATTACH PARTITION public.${name} FOR VALUES FROM (${lo}) TO (${hi})`);
  return out;
}
export function constrainStatement(t, c) {
  assertTable(t);
  return `ALTER TABLE public.${t} ADD CONSTRAINT ${rangeName(t)} CHECK (block_number < ${c}) NOT VALID`;
}
export function validateStatement(t) {
  assertTable(t);
  return `ALTER TABLE public.${t} VALIDATE CONSTRAINT ${rangeName(t)}`;
}
const quoteIdent = (s) => `"${String(s).replace(/"/g, '""')}"`;
const quoteLiteral = (s) => `'${String(s).replace(/'/g, "''")}'`;
/** GRANTs that give the new parent the old table's ACL (owner's implicit rights excluded). */
export function grantStatements(t, acl) {
  const out = [];
  for (const a of acl ?? []) {
    const who = a.grantee === "PUBLIC" ? "PUBLIC" : quoteIdent(a.grantee);
    out.push(`GRANT ${a.privilege} ON public.${t} TO ${who}${a.grantable ? " WITH GRANT OPTION" : ""}`);
  }
  return out;
}
/**
 * The swap transaction's statements after LOCK and the in-lock re-check
 * (design §2.4): catalog only, so ACCESS EXCLUSIVE on the hot table lasts
 * milliseconds. The first leaves are not made here (firstLeaves).
 */
export function swapStatements(t, c, width, { floorLo, swappedAt, acl }) {
  assertTable(t);
  const legacy = legacyName(t);
  const meta = JSON.stringify({ c, lo: floorLo, swappedAt });
  return [
    `ALTER TABLE public.${t} RENAME TO ${legacy}`,
    `CREATE TABLE public.${t} (LIKE public.${legacy} INCLUDING DEFAULTS INCLUDING STORAGE INCLUDING COMPRESSION) PARTITION BY RANGE (block_number)`,
    ...grantStatements(t, acl),
    `ALTER TABLE public.${t} ATTACH PARTITION public.${legacy} FOR VALUES FROM (MINVALUE) TO (${c})`,
    `ALTER TABLE public.${legacy} SET (autovacuum_vacuum_threshold = 2000000000, autovacuum_vacuum_insert_threshold = -1)`,
    `INSERT INTO meta (key, value) VALUES (${quoteLiteral(META_LEGACY_PREFIX + t)}, ${quoteLiteral(meta)}) ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
  ];
}
/**
 * The two leaves at C the post-swap check expects, [C, C+W) and [C+W, C+2W)
 * (PR-3's note: right after a swap the head sits 1.2 M below C, so the
 * manager's create-ahead makes none yet). Each is made after the swap
 * commits, in its own transaction with the manager's exact DDL, as the
 * manager makes a leaf: SHARE UPDATE EXCLUSIVE on the parent, never ACCESS
 * EXCLUSIVE on it. The manager continues from C + 2W.
 */
export function firstLeaves(t, c, width) {
  assertTable(t);
  return [c, c + width].map((lo) => ({ name: leafName(t, lo, width), lo, hi: lo + width, statements: leafStatements(t, lo, lo + width, width) }));
}
/** Abort of a swapped table before any row >= C (design §2.9, paste E, A1). */
export function reverseSwapStatements(t) {
  assertTable(t);
  const legacy = legacyName(t);
  return [
    `ALTER TABLE public.${t} DETACH PARTITION public.${legacy}`,
    `DROP TABLE public.${t}`,
    `ALTER TABLE public.${legacy} RENAME TO ${t}`,
    `ALTER TABLE public.${t} DROP CONSTRAINT IF EXISTS ${rangeName(t)}`,
    `ALTER TABLE public.${t} RESET (autovacuum_vacuum_threshold, autovacuum_vacuum_insert_threshold)`,
    `DELETE FROM meta WHERE key = ${quoteLiteral(META_LEGACY_PREFIX + t)}`,
  ];
}
export function dropCheckStatement(t) {
  assertTable(t);
  return `ALTER TABLE ONLY public.${t} DROP CONSTRAINT IF EXISTS ${rangeName(t)}`;
}
/**
 * Copy-back phase 1 (A3): catalog only; legacy becomes plain <t> again, the
 * parent becomes <t>_tail. Pruning is paused in the same transaction (review
 * back-3), so a run whose first swap does not commit leaves the switch as it
 * found it, and "nothing changed" is true.
 */
export function copybackSwapStatements(t, record) {
  assertTable(t);
  const legacy = legacyName(t);
  return [
    `ALTER TABLE public.${t} DETACH PARTITION public.${legacy}`,
    `ALTER TABLE public.${legacy} DROP CONSTRAINT IF EXISTS ${rangeName(t)}`,
    `ALTER TABLE public.${t} RENAME TO ${tailName(t)}`,
    `ALTER TABLE public.${legacy} RENAME TO ${t}`,
    `ALTER TABLE public.${t} RESET (autovacuum_vacuum_threshold, autovacuum_vacuum_insert_threshold)`,
    `DELETE FROM meta WHERE key = ${quoteLiteral(META_LEGACY_PREFIX + t)}`,
    `INSERT INTO meta (key, value) VALUES (${quoteLiteral(META_PRUNE_ENABLED)}, '0') ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
    `INSERT INTO meta (key, value) VALUES (${quoteLiteral(META_COPYBACK_PREFIX + t)}, ${quoteLiteral(JSON.stringify(record))}) ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
  ];
}
/**
 * One copy batch from <t>_tail into plain <t>, [lo, hi) (A3): targetless DO
 * NOTHING for logs and both transfer tables (today's semantics); for
 * transactions the guarded upsert that replaces only a stale legacy copy
 * (block_number < C) and never a row the restarted explorer wrote. Copies of
 * one hash inside a batch fold to the newest first: batches run newest first,
 * so a transaction a deep reorg moved between two leaves keeps its newest copy.
 */
export function copyBatchStatement(t, c, lo, hi) {
  assertTable(t);
  if (!isInt(lo) || !isInt(hi) || !(lo < hi)) throw new Error(`bad batch [${lo}, ${hi})`);
  const cols = TABLE_COLUMNS[t].join(", ");
  const where = `block_number >= ${lo} AND block_number < ${hi}`;
  if (t !== "transactions") {
    return `INSERT INTO public.${t} (${cols}) SELECT ${cols} FROM public.${tailName(t)} WHERE ${where} ORDER BY ${COPY_ORDER[t]} ON CONFLICT DO NOTHING`;
  }
  return (
    `INSERT INTO public.transactions (${cols}) SELECT ${cols} FROM (` +
    `SELECT DISTINCT ON (hash) ${cols} FROM public.${tailName(t)} WHERE ${where} ORDER BY hash, block_number DESC` +
    `) AS d ORDER BY ${COPY_ORDER[t]} ON CONFLICT (hash) DO UPDATE SET ${TX_CONFLICT_SET} WHERE transactions.block_number < ${c}`
  );
}

// --------------------------------- catalog I/O ------------------------------

const TABLES_SQL = `SELECT t.name,
       c.oid::bigint AS oid, c.relkind::text AS relkind, c.relispartition AS is_partition,
       CASE WHEN c.relkind = 'r' THEN age(c.relfrozenxid)::bigint END AS xid_age,
       c.relrowsecurity AS rls,
       k.oid::bigint AS check_oid, k.convalidated AS check_validated,
       to_regclass('public.' || t.name || '_legacy')::oid::bigint AS legacy_oid,
       to_regclass('public.' || t.name || '_tail')::oid::bigint AS tail_oid
  FROM unnest($1::text[]) AS t(name)
  LEFT JOIN pg_class c ON c.oid = to_regclass('public.' || t.name)
  LEFT JOIN pg_constraint k ON k.conrelid = c.oid AND k.conname = t.name || '_legacy_range' AND k.contype = 'c'`;
const UNIQUE_SQL = `SELECT ic.relname AS name, x.indisprimary AS primary
  FROM pg_index x JOIN pg_class ic ON ic.oid = x.indexrelid WHERE x.indrelid = $1 AND x.indisunique ORDER BY 1`;
const DEPENDENTS_SQL = `SELECT 'trigger ' || tgname AS d FROM pg_trigger WHERE tgrelid = $1 AND NOT tgisinternal
UNION ALL SELECT 'view or rule ' || r.ev_class::regclass::text FROM pg_depend dep JOIN pg_rewrite r ON r.oid = dep.objid
   WHERE dep.classid = 'pg_rewrite'::regclass AND dep.refobjid = $1 AND r.ev_class <> $1
UNION ALL SELECT 'publication ' || p.pubname FROM pg_publication_rel pr JOIN pg_publication p ON p.oid = pr.prpubid WHERE pr.prrelid = $1
UNION ALL SELECT 'publication ' || pubname || ' (all tables)' FROM pg_publication WHERE puballtables
UNION ALL SELECT 'statistics ' || stxname FROM pg_statistic_ext WHERE stxrelid = $1
UNION ALL SELECT 'policy ' || polname FROM pg_policy WHERE polrelid = $1
UNION ALL SELECT 'foreign key ' || conname FROM pg_constraint WHERE contype = 'f' AND (conrelid = $1 OR confrelid = $1)
UNION ALL SELECT 'inherits from ' || inhparent::regclass::text FROM pg_inherits WHERE inhrelid = $1
UNION ALL SELECT 'inheritance child ' || inhrelid::regclass::text FROM pg_inherits WHERE inhparent = $1`;
const ACL_SQL = `SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END AS grantee,
       a.privilege_type AS privilege, a.is_grantable AS grantable
  FROM pg_class c, aclexplode(c.relacl) a
 WHERE c.oid = $1 AND a.grantee <> c.relowner ORDER BY 1, 2`;
/** Children with relid-0 bounds (amendment A2: never opens a child). */
const CHILDREN_SQL = `SELECT ch.oid::bigint AS oid, ch.relname AS name, ch.relkind::text AS relkind, i.inhdetachpending AS pending,
       pg_get_expr(ch.relpartbound, 0) AS bound, GREATEST(ch.reltuples, 0)::bigint AS tuples
  FROM pg_inherits i JOIN pg_class ch ON ch.oid = i.inhrelid WHERE i.inhparent = $1 ORDER BY ch.relname`;
const CHECK_DEF_SQL = `SELECT pg_get_constraintdef($1::oid) AS def`;
const OLD_LOCKS_SQL = `SELECT COALESCE(a.pid::text, 'prepared ' || l.virtualtransaction) || ' ' || COALESCE(a.application_name, '') || ' ' || l.mode AS h
  FROM pg_locks l LEFT JOIN pg_stat_activity a ON a.pid = l.pid
 WHERE l.locktype = 'relation' AND l.relation = $1
   AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
   AND ((l.pid IS NULL AND EXISTS (SELECT 1 FROM pg_prepared_xacts p WHERE p.database = current_database() AND p.prepared < now() - make_interval(secs => $2)))
        OR (l.pid <> pg_backend_pid() AND a.xact_start < now() - make_interval(secs => $2)))`;
const DUMP_SQL = `SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name LIKE 'pg\\_dump%'`;
/**
 * Sessions running (or holding, inside an open transaction) a VALIDATE of one
 * of the four cutover CHECKs, whoever started them (review cut-2). `t` is the
 * table the CHECK belongs to.
 */
const VALIDATE_SESSIONS_SQL = `SELECT a.pid, COALESCE(a.application_name, '') AS app, a.state,
       COALESCE(EXTRACT(EPOCH FROM now() - a.query_start), 0)::bigint AS secs,
       substring(lower(a.query) from 'validate\\s+constraint\\s+"?([a-z_]+)_legacy_range') AS t
  FROM pg_stat_activity a
 WHERE a.datname = current_database() AND a.pid <> pg_backend_pid() AND a.state <> 'idle'
   AND lower(a.query) ~ 'validate\\s+constraint\\s+"?(logs|token_transfers|native_transfers|transactions)_legacy_range'
 ORDER BY a.pid`;
const EXPLORER_SESSIONS_SQL = `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND application_name = ANY($1::text[])`;
const META_SQL = `SELECT key, value FROM meta WHERE key = ANY($1::text[])`;
const XID_SQL = `SELECT pg_snapshot_xmax(pg_current_snapshot())::text::bigint AS x`;

/** An executor over one pg client; tests substitute a fake with the same shape. */
async function q(db, sql, params) {
  const r = await db.query(sql, params);
  return r.rows ?? [];
}
const num = (v) => (v === null || v === undefined || v === "" ? null : Number(v));

async function readMeta(db, keys) {
  const rows = await q(db, META_SQL, [keys]);
  const m = new Map();
  for (const r of rows) m.set(r.key, r.value);
  return m;
}
function parseJson(raw) {
  if (raw === undefined || raw === null) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}
function parseFloors(raw) {
  const o = parseJson(raw);
  if (!o || typeof o !== "object") return null;
  const p = o.policy;
  if (!p || typeof p.days !== "number" || typeof p.txMult !== "number" || typeof o.at !== "number" || !o.floors) return null;
  return { policy: { days: p.days, txMult: p.txMult }, floors: o.floors, cutoffs: o.cutoffs ?? {}, at: o.at };
}
const pruneOn = (raw) => raw === undefined || raw === null || String(raw).trim() === "" || !["0", "false", "off", "no"].includes(String(raw).trim().toLowerCase());

async function readChildren(db, parentOid) {
  const rows = await q(db, CHILDREN_SQL, [parentOid]);
  return rows.map((r) => ({ oid: num(r.oid), name: r.name, relkind: r.relkind, pending: r.pending === true, bound: parseRangeBound(r.bound), boundText: r.bound, tuples: num(r.tuples) ?? 0 }));
}

/** The VALIDATEs of the cutover CHECKs that are running now (VALIDATE_SESSIONS_SQL). */
async function readValidateSessions(db) {
  const rows = await q(db, VALIDATE_SESSIONS_SQL);
  return rows.filter((r) => TABLE_SET.has(r.t)).map((r) => ({ pid: num(r.pid), app: r.app ?? "", state: r.state ?? "", secs: num(r.secs) ?? 0, t: r.t }));
}

/** Everything a decision needs, read-only. `ctx`: { env, opts, nowMs, rpcHead, dex, readSchemaFiles, lastDump, sleep }. */
export async function gatherFacts(db, ctx, tables = CUTOVER_ORDER) {
  const facts = { env: ctx.env, tables: {}, roster: {}, warnings: [] };
  const xid0 = num((await q(db, XID_SQL))[0]?.x);
  const t0 = ctx.monotonicMs();
  const dbRow = (await q(db, `SELECT current_database() AS db, current_setting('server_version') AS v, current_setting('autovacuum_freeze_max_age')::bigint AS fma`))[0];
  facts.database = dbRow.db;
  facts.serverVersion = dbRow.v;
  facts.freezeMaxAge = num(dbRow.fma);
  facts.rehearsal = String(dbRow.db).endsWith("_rehearsal");
  facts.width = PRODUCTION_WIDTH;
  const override = ctx.env.testBlocks;
  if (override > 0) {
    if (facts.rehearsal) {
      facts.width = override;
      facts.warnings.push(`leaf width override ${fmt(override)} in force (rehearsal database)`);
    } else facts.warnings.push("EXPLORER_PARTITION_TEST_BLOCKS ignored: only a database named *_rehearsal honours it");
  }

  const keys = [
    META_EXPLORER_LAST_BLOCK, META_RETENTION_FLOORS, META_STORAGE_FLOORS, META_PRUNE_ENABLED, MANAGER_RECORD_KEY,
    ...ROSTER_ROLES.map((r) => ROSTER_PREFIX + r),
    ...CUTOVER_ORDER.flatMap((t) => [META_LEGACY_PREFIX + t, META_COPYBACK_PREFIX + t]),
    ...new Set(Object.values(CONSUMER_WATERMARKS).flat()),
  ];
  const meta = await readMeta(db, keys);
  facts.meta = meta;
  facts.explorerLastBlock = num(meta.get(META_EXPLORER_LAST_BLOCK));
  facts.maxBlock = num((await q(db, `SELECT max(number)::bigint AS n FROM blocks`))[0]?.n);
  facts.indexedHead = Math.max(facts.explorerLastBlock ?? -1, facts.maxBlock ?? -1);
  if (facts.indexedHead < 0) facts.indexedHead = null;
  facts.floors = parseFloors(meta.get(META_RETENTION_FLOORS));
  facts.storageFloors = parseJson(meta.get(META_STORAGE_FLOORS)) ?? {};
  facts.pruneEnabled = pruneOn(meta.get(META_PRUNE_ENABLED));
  const mgr = parseJson(meta.get(MANAGER_RECORD_KEY));
  // Freshness is the last finished pass, as explorerStorage.ts judges it (a failed pass writes nothing).
  facts.managerRecordAt = mgr && isInt(mgr.lastPassAt) ? mgr.lastPassAt : mgr && isInt(mgr.updatedAt) ? mgr.updatedAt : null;
  facts.managerRecord = mgr && typeof mgr === "object" ? mgr : null;
  for (const role of ROSTER_ROLES) {
    const raw = meta.get(ROSTER_PREFIX + role);
    if (raw === undefined) continue;
    const r = parseJson(raw);
    facts.roster[role] = r && typeof r === "object" ? { updatedAt: r.updatedAt, capabilities: Array.isArray(r.capabilities) ? r.capabilities : [], host: r.box ?? r.host ?? null } : { unparseable: true };
  }
  facts.watermarks = {};
  for (const k of new Set(Object.values(CONSUMER_WATERMARKS).flat())) facts.watermarks[k] = num(meta.get(k));

  facts.dumpSessions = num((await q(db, DUMP_SQL))[0]?.n);
  facts.explorerSessions = num((await q(db, EXPLORER_SESSIONS_SQL, [[...EXPLORER_APP_NAMES]]))[0]?.n);
  facts.validateSessions = await readValidateSessions(db);

  const rows = await q(db, TABLES_SQL, [[...tables]]);
  for (const t of tables) {
    const r = rows.find((x) => x.name === t) ?? {};
    const tf = {
      oid: num(r.oid),
      relkind: r.relkind ?? null,
      isPartition: r.is_partition === true,
      xidAge: num(r.xid_age),
      check: null,
      legacyOid: num(r.legacy_oid),
      tailOid: num(r.tail_oid),
      legacyMeta: parseJson(meta.get(META_LEGACY_PREFIX + t)) ?? null,
      copyback: parseJson(meta.get(META_COPYBACK_PREFIX + t)) ?? null,
      children: [],
      tailChildren: [],
    };
    if (tf.relkind === "r" && r.check_oid != null) {
      // Deparsing a CHECK opens the table (AccessShareLock): bounded by the session's lock_timeout.
      const def = (await q(db, CHECK_DEF_SQL, [num(r.check_oid)]))[0]?.def ?? "";
      const lim = checkUpperLimits([def]);
      tf.check = { c: lim.length ? Math.min(...lim) : null, validated: r.check_validated === true, def };
    }
    if (tf.relkind === "r") {
      tf.uniqueIndexes = (await q(db, UNIQUE_SQL, [tf.oid])).map((u) => ({ name: u.name, primary: u.primary === true }));
      tf.dependents = (await q(db, DEPENDENTS_SQL, [tf.oid])).map((d) => d.d);
      if (r.rls === true) tf.dependents.push("row level security enabled");
      tf.acl = await q(db, ACL_SQL, [tf.oid]);
      tf.oldLockHolders = (await q(db, OLD_LOCKS_SQL, [tf.oid, OLD_LOCK_SEC])).map((x) => x.h);
    }
    if (tf.relkind === "p") {
      tf.children = await readChildren(db, tf.oid);
      tf.oldLockHolders = (await q(db, OLD_LOCKS_SQL, [tf.oid, OLD_LOCK_SEC])).map((x) => x.h);
    }
    if (tf.tailOid !== null) tf.tailChildren = await readChildren(db, tf.tailOid);
    const legacy = tf.children.find((ch) => ch.name === legacyName(t));
    tf.legacy = legacy ? { attached: !legacy.pending, pending: legacy.pending, c: legacy.bound?.hi ?? null, lo: legacy.bound?.lo ?? null, bound: legacy.boundText } : null;
    tf.leavesAtOrAboveC = tf.legacy ? tf.children.filter((ch) => !ch.pending && ch.bound && ch.bound.lo !== null && ch.bound.lo >= tf.legacy.c).length : 0;
    facts.tables[t] = tf;
  }

  // Schema files of this checkout vs schema_state (design §2.3 #4).
  const files = ctx.readSchemaFiles();
  const applied = (await q(db, `SELECT fingerprint FROM schema_state WHERE store = $1`, [SCHEMA_STATE_KEY]).catch(() => []))[0]?.fingerprint ?? null;
  facts.schema = { checkout: schemaFingerprint(files), applied, problems: bootDdlProblems(files) };

  // Chain head (RPC) and the DEX watermark.
  facts.chainHead = await ctx.rpcHead().catch(() => null);
  facts.dexLastBlock = await ctx.dexLastBlock().catch(() => null);
  facts.lastDump = ctx.readLastDump();

  // xid rate: measured over at least ten seconds unless given.
  if (ctx.opts.xidPerDay !== undefined) facts.xidPerDay = ctx.opts.xidPerDay;
  else if (ctx.measureXid) {
    const waited = ctx.monotonicMs() - t0;
    if (waited < 10_000) await ctx.sleep(10_000 - waited);
    const xid1 = num((await q(db, XID_SQL))[0]?.x);
    const dt = (ctx.monotonicMs() - t0) / 1000;
    facts.xidPerDay = xid0 !== null && xid1 !== null && dt > 0 ? ((xid1 - xid0) / dt) * 86_400 : null;
  } else facts.xidPerDay = null;
  return facts;
}

// ------------------------------------ run ------------------------------------

/** What a table's next cutover step is. */
export function nextStep(t, tf) {
  if (tf.tailOid !== null || tf.copyback) return `copy-back in progress (phase ${tf.copyback?.phase ?? "?"})`;
  if (tf.relkind === null) return "MISSING";
  if (tf.relkind === "r") {
    if (!tf.check) return "constrain";
    if (!tf.check.validated) return `validate (C=${fmt(tf.check.c)})`;
    return `swap (C=${fmt(tf.check.c)})`;
  }
  if (tf.relkind === "p") {
    if (tf.legacy?.attached) return `swapped (C=${fmt(tf.legacy.c)}, ${tf.leavesAtOrAboveC} leaves >= C)`;
    if (tf.legacy?.pending) return "legacy detach pending (manager)";
    return "partitioned; legacy retired";
  }
  return `unexpected relkind '${tf.relkind}'`;
}

class Reporter {
  constructor(deps, json) {
    this.deps = deps;
    this.json = json;
    this.doc = { lines: [], result: null };
  }
  line(s = "") {
    const text = this.deps.redact(s);
    this.doc.lines.push(text);
    if (!this.json) this.deps.out(text);
  }
  checks(list) {
    for (const c of list) this.line(`  ${c.skipped ? "SKIP" : c.ok ? "PASS" : "FAIL"}  ${c.id.padEnd(26)} ${c.detail}`);
  }
  sql(statements) {
    for (const s of statements) this.line(`    ${s};`);
  }
  finish(result) {
    this.doc.result = result;
    if (this.json) this.deps.out(this.deps.redact(JSON.stringify(this.doc)));
  }
}

const refused = (checks) => checks.filter((c) => !c.ok);
const isLockTimeout = (err) => err?.code === "55P03";
const isCancel = (err) => err?.code === "57014";

/**
 * One catalog-only change in its own transaction (design §2.4): BEGIN, SET
 * LOCAL lock_timeout 4 s and a statement backstop, LOCK, `recheck` under the
 * lock (returns a refusal string or null), the statements, COMMIT. A lock
 * timeout rolls back and retries; before every attempt the dump and the
 * window are checked again. Returns { done, attempts, lockWaitMs, heldMs }.
 */
async function lockedChange(db, rep, ctx, { label, lock, recheck, statements, statementTimeout = "30s", gate }) {
  const { attempts, retrySec } = ctx.opts;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const g = await gate();
    if (g) throw new RefusedError(`${label}: ${g}`);
    const t0 = ctx.monotonicMs();
    let tLocked = null;
    try {
      await db.query("BEGIN");
      await db.query(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT_MS}ms'`);
      await db.query(`SET LOCAL statement_timeout = '${statementTimeout}'`);
      await db.query(lock);
      tLocked = ctx.monotonicMs();
      const why = await recheck();
      if (why) {
        await db.query("ROLLBACK");
        throw new RefusedError(`${label}: ${why} (re-checked under the lock; nothing changed)`);
      }
      const list = typeof statements === "function" ? await statements() : statements;
      // Where the lock's time goes: each statement, then the COMMIT (its WAL flush).
      const steps = [];
      for (const s of list) {
        const ts = ctx.monotonicMs();
        await db.query(s);
        steps.push({ sql: s.slice(0, 70), ms: Math.round((ctx.monotonicMs() - ts) * 10) / 10 });
      }
      const tc = ctx.monotonicMs();
      await db.query("COMMIT");
      const t1 = ctx.monotonicMs();
      return { done: true, attempts: attempt, lockWaitMs: tLocked - t0, heldMs: t1 - tLocked, commitMs: t1 - tc, steps };
    } catch (err) {
      await db.query("ROLLBACK").catch(() => {});
      if (err instanceof RefusedError) throw err;
      if (isLockTimeout(err) && tLocked === null) {
        rep.line(`  ${label}: lock not granted within ${LOCK_TIMEOUT_MS} ms (attempt ${attempt}/${attempts})${attempt < attempts ? `; retrying in ${retrySec} s` : ""}`);
        if (attempt < attempts) await ctx.sleep(retrySec * 1000);
        continue;
      }
      throw err;
    }
  }
  return { done: false, attempts };
}

/**
 * Lock-time gate: no pg_dump session, and the step's window: "write"
 * 12:00-20:00Z, "rollback" outside the dump window and the heal band (abort),
 * "dump" outside the dump window only (a copy-back's swap). `extra` adds a
 * step's own check, run before every attempt too.
 */
function writeGate(db, ctx, { window = "write", extra = null } = {}) {
  return async () => {
    const now = ctx.nowMs();
    if (window === "write" || window === "rollback") {
      const w = window === "write" ? checkWindow(now) : checkRollbackWindow(now);
      if (!w.ok) return w.detail;
    } else if (inWindow(now, DUMP_WINDOW_UTC)) return `${hhmm(now)} is inside the 00:30-05:45Z dump window`;
    const n = num((await q(db, DUMP_SQL))[0]?.n);
    if (n === null) return "pg_stat_activity not readable";
    if (n > 0) return `${n} pg_dump session(s) active`;
    return extra ? await extra() : null;
  };
}

async function relFacts(db, t) {
  return (await q(db, TABLES_SQL, [[t]]))[0] ?? {};
}

// --- status / plan ---

function printFacts(rep, facts, tables, nowMs) {
  rep.line(`database ${facts.database} (PostgreSQL ${facts.serverVersion}); leaf width ${fmt(facts.width)}; now ${new Date(nowMs).toISOString()}`);
  for (const w of facts.warnings) rep.line(`  WARNING ${w}`);
  const lag = facts.chainHead !== null && facts.explorerLastBlock !== null ? facts.chainHead - facts.explorerLastBlock : null;
  const dexLag = facts.chainHead !== null && facts.dexLastBlock !== null ? facts.chainHead - facts.dexLastBlock : null;
  rep.line(`head: chain ${fmt(facts.chainHead)}, explorerLastBlock ${fmt(facts.explorerLastBlock)} (lag ${fmt(lag)}), MAX(blocks.number) ${fmt(facts.maxBlock)}; DEX lag ${fmt(dexLag)}`);
  rep.line(`pruning ${facts.pruneEnabled ? "on" : "PAUSED"}; floors ${facts.floors ? `${JSON.stringify(facts.floors.floors)} raised ${Math.round(nowMs / 1000 - facts.floors.at)} s ago` : "absent"}; storage floors ${JSON.stringify(facts.storageFloors)}`);
  const mgr = facts.managerRecord;
  const mgrState = !facts.managerRecordAt
    ? "absent"
    : `${Math.round((nowMs - facts.managerRecordAt) / 1000)} s old, ${mgr?.enabled === true ? "enabled" : "DISABLED"}${mgr?.lastError ? `, last error: ${String(mgr.lastError).slice(0, 160)}` : ""}`;
  rep.line(`pg_dump sessions ${fmt(facts.dumpSessions)}; explorer sessions ${fmt(facts.explorerSessions)}; manager record ${mgrState}`);
  rep.line(`roster: ${ROSTER_ROLES.map((r) => {
    const x = facts.roster[r];
    if (!x) return `${r} none`;
    if (x.unparseable) return `${r} unparseable`;
    return `${r} ${Math.round((nowMs - x.updatedAt) / 1000)} s${x.capabilities.includes(STORAGE_CAPABILITY) ? " +storage/2" : " WITHOUT storage/2"}`;
  }).join(", ")}`);
  rep.line(`schema: checkout ${facts.schema.checkout.slice(0, 12)}, applied ${facts.schema.applied?.slice(0, 12) ?? "none"}${facts.schema.problems.length ? `; PROBLEMS ${facts.schema.problems.join("; ")}` : ""}`);
  for (const t of tables) {
    const tf = facts.tables[t];
    const kind = tf.relkind === "p" ? "partitioned" : tf.relkind === "r" ? "plain" : tf.relkind ?? "missing";
    rep.line(`${t}: ${kind}; next: ${nextStep(t, tf)}`);
    if (tf.check) rep.line(`  ${rangeName(t)}: ${tf.check.def}${tf.check.validated ? "" : " (NOT VALID)"}`);
    for (const s of (facts.validateSessions ?? []).filter((x) => x.t === t)) {
      rep.line(`  VALIDATE running: pid ${s.pid} (${s.app || "no application_name"}, ${s.state}, ${fmt(s.secs)} s); stop it with validate --table ${t} --cancel --write`);
    }
    if (tf.relkind === "p") {
      for (const ch of tf.children) rep.line(`  leaf ${ch.name} ${ch.boundText}${ch.pending ? " DETACH PENDING" : ""} ~${fmt(ch.tuples)} rows`);
      if (tf.legacyMeta) rep.line(`  ${META_LEGACY_PREFIX}${t} = ${JSON.stringify(tf.legacyMeta)}`);
    }
    if (tf.tailOid !== null) for (const ch of tf.tailChildren) rep.line(`  copy-back ${tailName(t)} child ${ch.name} ${ch.boundText}`);
    if (tf.copyback) rep.line(`  ${META_COPYBACK_PREFIX}${t} = ${JSON.stringify(tf.copyback)}`);
  }
}

async function cmdStatus(db, rep, ctx) {
  const facts = await gatherFacts(db, { ...ctx, measureXid: false }, ctx.opts.tables);
  printFacts(rep, facts, ctx.opts.tables, ctx.nowMs());
  return { code: 0, result: { tables: Object.fromEntries(ctx.opts.tables.map((t) => [t, nextStep(t, facts.tables[t])])) } };
}

async function cmdPlan(db, rep, ctx) {
  const facts = await gatherFacts(db, { ...ctx, measureXid: false });
  const nowMs = ctx.nowMs();
  printFacts(rep, facts, CUTOVER_ORDER, nowMs);
  if (!isInt(facts.indexedHead)) {
    rep.line("REFUSED: no indexed head (explorerLastBlock and blocks are both empty)");
    return { code: 1 };
  }
  const existing = CUTOVER_ORDER.map((t) => facts.tables[t].check?.c ?? facts.tables[t].legacy?.c ?? null).filter((c) => c !== null);
  const c = ctx.opts.cutover ?? planCutover(facts.indexedHead, facts.width);
  const lead = c - facts.indexedHead;
  rep.line("");
  rep.line(`C = ${c}   (indexed head ${fmt(facts.indexedHead)} + ${fmt(lead)} = ${(lead / BLOCKS_PER_DAY).toFixed(2)} d at ${fmt(BLOCKS_PER_DAY)} blocks/day)`);
  for (const t of CUTOVER_ORDER) {
    const tf = facts.tables[t];
    if (tf.check) rep.line(`  existing ${rangeName(t)}: C = ${fmt(tf.check.c)}${tf.check.validated ? " (validated)" : " (NOT VALID)"}${tf.check.c !== c ? "  <- differs" : ""}`);
    if (tf.legacy) rep.line(`  ${t} already swapped at C = ${fmt(tf.legacy.c)}`);
  }
  if (existing.length && !existing.every((x) => x === c)) rep.line("  NOTE: a table re-run after abort takes this fresh C; tables already constrained or swapped keep theirs (A8)");
  const cut = checkCutoverBlock(c, facts);
  rep.checks([cut]);
  const need = requiredFreeGb({ c, head: facts.indexedHead, retentionDays: facts.env.retentionDays || 7, holdHours: facts.env.holdHours, opts: ctx.opts });
  rep.line(`required_free = ${need.gb} GB   (A6: I_new*(R+d+H) + I_legacy*L + B*(L+R+d+H) + dD + reserve; ${JSON.stringify(need.terms)})`);
  if (ctx.opts.freeGb !== undefined) rep.checks([checkDisk(facts, ctx.opts, c)]);
  rep.line(`daily check until the last legacy drop: free >= remaining projected growth + ${ctx.opts.reserve} GB (runbook §6)`);
  return { code: cut.ok ? 0 : 1, result: { c, lead, requiredFreeGb: need.gb, head: facts.indexedHead } };
}

// --- leafsql (paste R1) ---

/** Prints the manager's exact creation transaction for one missing leaf; never executes it. */
async function cmdLeafsql(db, rep, ctx) {
  const t = ctx.opts.tables[0];
  const facts = await gatherFacts(db, { ...ctx, measureXid: false }, [t]);
  const w = facts.width;
  const lo = ctx.opts.lo;
  const tf = facts.tables[t];
  if (lo % w !== 0) {
    rep.line(`REFUSED: --lo ${fmt(lo)} is not a multiple of the leaf width ${fmt(w)}`);
    return { code: 1 };
  }
  if (tf.relkind !== "p") {
    rep.line(`REFUSED: public.${t} is not partitioned; the manager makes no leaf for it`);
    return { code: 1 };
  }
  const name = leafName(t, lo, w);
  const clash = tf.children.find((ch) => ch.bound && (ch.bound.lo === null || ch.bound.lo < lo + w) && (ch.bound.hi === null || ch.bound.hi > lo));
  if (clash) {
    rep.line(`REFUSED: ${clash.name} (${clash.boundText}) already covers part of [${lo}, ${lo + w})`);
    return { code: 1 };
  }
  rep.line(`-- ${name} [${lo}, ${lo + w}): the partition manager's own DDL (partitionLayout.ts); paste into psql as one transaction`);
  rep.sql(["BEGIN", "SET LOCAL lock_timeout = '3s'", "SET LOCAL statement_timeout = '60s'", ...leafStatements(t, lo, lo + w, w), "COMMIT"]);
  return { code: 0, result: { leaf: name } };
}

// --- prune ---

async function cmdPrune(db, rep, ctx) {
  const value = ctx.opts.pruneValue === "on" ? "1" : "0";
  const facts = await gatherFacts(db, { ...ctx, measureXid: false });
  rep.line(`explorer:prune_enabled is ${facts.pruneEnabled ? "on" : "off"}; wanted ${ctx.opts.pruneValue}`);
  if (ctx.opts.pruneValue === "on") {
    const pending = CUTOVER_ORDER.filter((t) => facts.tables[t].copyback && facts.tables[t].copyback.phase !== "copied" && facts.tables[t].copyback.phase !== "done");
    if (pending.length) {
      rep.line(`REFUSED: copy-back incomplete for ${pending.join(", ")}; pruning stays off until its rest phase ends (A3)`);
      return { code: 1 };
    }
  }
  const sql = `INSERT INTO meta (key, value) VALUES ('${META_PRUNE_ENABLED}', '${value}') ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
  rep.sql([sql]);
  if (!ctx.opts.write) {
    rep.line("DRY RUN: nothing changed; re-run with --write");
    return { code: 0 };
  }
  await db.query(sql);
  rep.line(`explorer:prune_enabled = ${value}`);
  return { code: 0, result: { pruneEnabled: value === "1" } };
}

// --- constrain ---

async function cmdConstrain(db, rep, ctx) {
  const c = ctx.opts.cutover;
  const facts = await gatherFacts(db, { ...ctx, measureXid: true });
  const nowMs = ctx.nowMs();
  printFacts(rep, facts, ctx.opts.tables, nowMs);
  const work = [];
  const checks = [checkCutoverBlock(c, facts), ...commonGates(facts, ctx.opts, nowMs, c)];
  for (const t of ctx.opts.tables) {
    const tf = facts.tables[t];
    if (tf.relkind === "p") {
      rep.line(`${t}: already partitioned (C=${fmt(tf.legacy?.c)}); nothing to constrain`);
      continue;
    }
    if (tf.tailOid !== null) {
      checks.push(fail(`${t}:shape`, `${tailName(t)} exists: a copy-back is in progress`));
      continue;
    }
    if (tf.check) {
      if (tf.check.c === c) {
        rep.line(`${t}: ${rangeName(t)} already at C=${fmt(c)}${tf.check.validated ? " (validated)" : ""}; nothing to do`);
        continue;
      }
      checks.push(fail(`${t}:check`, `${rangeName(t)} exists at C=${fmt(tf.check.c)}, not ${fmt(c)}: abort --table ${t} first, or use its C`));
      continue;
    }
    checks.push(...checkTableShape(t, tf, facts));
    work.push(t);
  }
  rep.line("preconditions:");
  rep.checks(checks);
  const bad = refused(checks);
  if (bad.length) {
    rep.line(`REFUSED: ${bad.map((b) => b.id).join(", ")}`);
    return { code: 1, result: { refused: bad } };
  }
  rep.line(`statements (each in its own transaction: lock_timeout ${LOCK_TIMEOUT_MS} ms, up to ${ctx.opts.attempts} attempts ${ctx.opts.retrySec} s apart):`);
  for (const t of work) rep.sql([`LOCK TABLE public.${t} IN ACCESS EXCLUSIVE MODE`, constrainStatement(t, c)]);
  if (!ctx.opts.write) {
    rep.line(`DRY RUN: ${work.length} statement(s) would run; nothing changed; re-run with --write`);
    return { code: 0, result: { tables: work } };
  }
  const timings = {};
  for (const t of work) {
    const r = await lockedChange(db, rep, ctx, {
      label: `constrain ${t}`,
      lock: `LOCK TABLE public.${t} IN ACCESS EXCLUSIVE MODE`,
      gate: writeGate(db, ctx),
      recheck: async () => {
        const f = await relFacts(db, t);
        if (f.relkind !== "r" || f.is_partition) return `public.${t} is no longer a plain table`;
        if (f.check_oid != null) return `${rangeName(t)} appeared meanwhile`;
        return null;
      },
      statements: [constrainStatement(t, c)],
    });
    if (!r.done) {
      rep.line(`FAILED: constrain ${t}: the lock was not granted in ${r.attempts} attempts; nothing changed for it`);
      return { code: 1, result: { timings } };
    }
    timings[t] = r;
    rep.line(`constrained ${t}: CHECK (block_number < ${c}) NOT VALID (lock wait ${r.lockWaitMs} ms, held ${r.heldMs} ms, attempt ${r.attempts})`);
  }
  return { code: 0, result: { timings } };
}

// --- validate ---

async function explorerLag(db, ctx) {
  const head = await ctx.rpcHead().catch(() => null);
  const last = num((await q(db, `SELECT value FROM meta WHERE key = $1`, [META_EXPLORER_LAST_BLOCK]))[0]?.value);
  return head === null || last === null ? null : head - last;
}

/** The chain head, the explorer's lag and the DEX watermark, read once (the step gates). */
async function readLags(db, ctx) {
  const head = await ctx.rpcHead().catch(() => null);
  const last = num((await q(db, `SELECT value FROM meta WHERE key = $1`, [META_EXPLORER_LAST_BLOCK]))[0]?.value);
  const dexLast = await ctx.dexLastBlock().catch(() => null);
  return { head, explorerLag: head === null || last === null ? null : head - last, dexLast };
}

/**
 * validate --cancel (review cut-2): stops this script's running VALIDATEs of
 * the given tables with pg_cancel_backend, which is how B is stopped. Killing
 * the script does not stop a scan: the server reads on until it ends, unless
 * client_connection_check_interval ends it (Linux; validate sets it). A
 * cancelled VALIDATE rolls back at once and its CHECK stays NOT VALID.
 */
async function cmdValidateCancel(db, rep, ctx) {
  const tables = ctx.opts.tables;
  const list = (await readValidateSessions(db)).filter((s) => tables.includes(s.t));
  if (list.length === 0) {
    rep.line(`no VALIDATE of ${tables.map(rangeName).join(", ")} is running; nothing to cancel`);
    return { code: 0, result: { cancelled: [] } };
  }
  const ours = list.filter((s) => s.app === CUTOVER_APP_NAME && s.state === "active");
  for (const s of list) {
    const mine = ours.includes(s);
    rep.line(`  ${s.t}: VALIDATE pid ${s.pid} (${s.app || "no application_name"}, ${s.state}, ${fmt(s.secs)} s)${mine ? "" : ": not an active session of this script, left alone (SELECT pg_cancel_backend(<pid>) if it is yours)"}`);
  }
  if (!ctx.opts.write) {
    rep.line(`DRY RUN: ${ours.length} VALIDATE(s) would be cancelled with pg_cancel_backend; nothing changed; re-run with --write`);
    return { code: 0, result: { wouldCancel: ours.map((s) => s.pid) } };
  }
  for (const s of ours) {
    const sent = (await q(db, `SELECT pg_cancel_backend($1) AS ok`, [s.pid]))[0]?.ok === true;
    rep.line(`  cancel sent to pid ${s.pid} (${s.t})${sent ? "" : ": not signalled (it may have just ended)"}`);
  }
  const by = ctx.monotonicMs() + CANCEL_WAIT_MS;
  let left = ours;
  while (left.length > 0 && ctx.monotonicMs() < by) {
    await ctx.sleep(1_000);
    const still = (await readValidateSessions(db)).map((s) => s.pid);
    left = left.filter((s) => still.includes(s.pid));
  }
  if (left.length > 0) {
    rep.line(`FAILED: still running after ${CANCEL_WAIT_MS / 1000} s: ${left.map((s) => `pid ${s.pid} (${s.t})`).join(", ")}; look at pg_stat_activity`);
    return { code: 1, result: { cancelled: ours.filter((s) => !left.includes(s)).map((s) => s.pid), left: left.map((s) => s.pid) } };
  }
  rep.line(`cancelled ${ours.length} VALIDATE(s): ${[...new Set(ours.map((s) => rangeName(s.t)))].join(", ")} stay NOT VALID; validate again later, or abort`);
  return { code: 0, result: { cancelled: ours.map((s) => s.pid) } };
}

async function cmdValidate(db, rep, ctx) {
  if (ctx.opts.cancel) return cmdValidateCancel(db, rep, ctx);
  const facts = await gatherFacts(db, { ...ctx, measureXid: true });
  const nowMs = ctx.nowMs();
  printFacts(rep, facts, ctx.opts.tables, nowMs);
  const work = [];
  const checks = [...commonGates(facts, ctx.opts, nowMs, null)];
  for (const t of ctx.opts.tables) {
    const tf = facts.tables[t];
    if (tf.relkind === "p") {
      rep.line(`${t}: already partitioned; nothing to validate`);
      continue;
    }
    if (tf.check?.validated) {
      rep.line(`${t}: ${rangeName(t)} already validated (C=${fmt(tf.check.c)})`);
      continue;
    }
    checks.push(...checkTableShape(t, tf, facts, { requireCheck: { c: tf.check?.c ?? null, validated: false } }));
    // A CHECK its swap would refuse is not worth a scan; and nearer C the manager's stale-CHECK
    // guard (< 150,000) asks for ACCESS EXCLUSIVE behind it, every tick (review cut-2).
    if (tf.check) checks.push(checkSwapMargin(tf.check.c, facts, `${t}:margin`));
    if ((facts.validateSessions ?? []).some((s) => s.t === t)) {
      checks.push(fail(`${t}:validate`, `a VALIDATE of ${rangeName(t)} is already running (status shows it; validate --table ${t} --cancel --write stops it)`));
    }
    work.push(t);
  }
  // The disk gate needs C: the tables' CHECK (they share it unless a re-run after abort moved one).
  const cs = work.map((t) => facts.tables[t].check?.c).filter(isInt);
  const diskIdx = checks.findIndex((x) => x.id === "disk");
  if (diskIdx >= 0) checks[diskIdx] = checkDisk(facts, ctx.opts, cs.length ? Math.max(...cs) : null);
  rep.line("preconditions:");
  rep.checks(checks);
  const bad = refused(checks);
  if (bad.length) {
    rep.line(`REFUSED: ${bad.map((b) => b.id).join(", ")}`);
    return { code: 1, result: { refused: bad } };
  }
  rep.line(
    `statements (SHARE UPDATE EXCLUSIVE; one sequential heap read each; a table starts only at explorer lag <= ${LAG_VALIDATE_START_BLOCKS}, ` +
      `with no pg_dump session and the DEX live tail inside its gate (it closes above ${DEX_LAG_PAUSE_BLOCKS} and reopens at <= ${DEX_LAG_RESUME_BLOCKS}); ` +
      `a scan cancels itself after ${LAG_VALIDATE_CANCEL_MS / 60_000} min above ${fmt(LAG_VALIDATE_CANCEL_BLOCKS)} explorer lag; validate --cancel --write stops it):`,
  );
  rep.sql([`SET client_connection_check_interval = '${CLIENT_CHECK_INTERVAL}'`]);
  for (const t of work) rep.sql(["SET lock_timeout = '30s'", "SET statement_timeout = '3h'", validateStatement(t)]);
  if (!ctx.opts.write) {
    rep.line(`DRY RUN: ${work.length} table(s) would be validated; nothing changed; re-run with --write`);
    return { code: 0, result: { tables: work } };
  }
  const timings = {};
  // Review cut-2: should this process die mid-scan, the server ends the VALIDATE
  // within the interval instead of reading on with nobody watching its lag.
  try {
    await db.query(`SET client_connection_check_interval = '${CLIENT_CHECK_INTERVAL}'`);
    rep.line(`  client_connection_check_interval = ${CLIENT_CHECK_INTERVAL}: should this script die, the server ends its scan within that`);
  } catch (err) {
    if (err?.code !== "22023") throw err;
    rep.line("  note: this server's platform rejects client_connection_check_interval (22023): if this script dies, its VALIDATE reads on; validate --cancel --write stops it");
  }
  const monitor = await ctx.connect();
  const dexGate = makeDexGate();
  try {
    const pid = num((await q(db, `SELECT pg_backend_pid() AS p`))[0]?.p);
    for (const t of work) {
      // Start gate, per table: inside 12:00-20:00Z (else refuse), then no pg_dump
      // session, explorer lag <= 150 and the DEX live tail inside the app's sticky
      // gate (review cut-1), waited for up to 30 minutes together. A dump that
      // starts once a VALIDATE runs does not stop it: SHARE UPDATE EXCLUSIVE and
      // pg_dump's ACCESS SHARE are compatible.
      const startBy = ctx.monotonicMs() + 30 * 60_000;
      for (;;) {
        const w = checkWindow(ctx.nowMs());
        if (!w.ok) throw new RefusedError(`validate ${t}: ${w.detail}`);
        const dumping = num((await q(db, DUMP_SQL))[0]?.n);
        const lags = await readLags(db, ctx);
        const dex = dexGate(lags.head, lags.dexLast);
        const lagOk = lags.explorerLag !== null && lags.explorerLag <= LAG_VALIDATE_START_BLOCKS;
        if (dumping === 0 && lagOk && dex.open) break;
        const why =
          dumping !== 0
            ? `${fmt(dumping)} pg_dump session(s)`
            : !lagOk
              ? `explorer lag ${fmt(lags.explorerLag)} > ${LAG_VALIDATE_START_BLOCKS}`
              : `DEX live tail lag ${fmt(dex.lag)}: its gate closed above ${DEX_LAG_PAUSE_BLOCKS} and reopens at <= ${DEX_LAG_RESUME_BLOCKS}`;
        if (ctx.monotonicMs() > startBy) {
          rep.line(`FAILED: validate ${t}: not started in 30 minutes (${why}); re-run later`);
          return { code: 1, result: { timings } };
        }
        rep.line(`  validate ${t}: waiting (${why})`);
        await ctx.sleep(10_000);
      }
      const size = (await q(db, `SELECT pg_size_pretty(pg_relation_size(to_regclass($1))) AS s`, [`public.${t}`]).catch(() => [{ s: "?" }]))[0]?.s;
      const started = ctx.monotonicMs();
      rep.line(`started ${t} at ${new Date(ctx.nowMs()).toISOString()} (heap ${size})`);
      let cancelled = false;
      let highSince = null;
      let stop = false;
      const pollMs = ctx.validatePollMs ?? 10_000;
      const watch = (async () => {
        while (!stop) {
          // Short slices, so a VALIDATE that finished is not held up by the poll interval.
          for (let slept = 0; slept < pollMs && !stop; slept += 500) await ctx.sleep(Math.min(500, pollMs - slept));
          if (stop) break;
          const lag = await explorerLag(monitor, ctx).catch(() => null);
          if (lag === null) continue; // unknown: neither starts nor resets the clock
          if (lag > LAG_VALIDATE_CANCEL_BLOCKS) {
            highSince ??= ctx.monotonicMs();
            if (ctx.monotonicMs() - highSince >= LAG_VALIDATE_CANCEL_MS) {
              cancelled = true;
              await q(monitor, `SELECT pg_cancel_backend($1)`, [pid]).catch(() => {});
              break;
            }
          } else highSince = null;
        }
      })();
      let attempt = 0;
      let scanMs = null;
      try {
        for (;;) {
          attempt += 1;
          try {
            await db.query("SET lock_timeout = '30s'");
            await db.query("SET statement_timeout = '3h'");
            const t0 = ctx.monotonicMs();
            await db.query(validateStatement(t));
            scanMs = ctx.monotonicMs() - t0;
            break;
          } catch (err) {
            if (isLockTimeout(err) && attempt < 5) {
              rep.line(`  validate ${t}: SHARE UPDATE EXCLUSIVE not granted in 30 s (attempt ${attempt}/5); retrying`);
              continue;
            }
            throw err;
          }
        }
      } catch (err) {
        if (isCancel(err) && cancelled) {
          rep.line(`cancelled-for-lag ${t}: explorer lag stayed above ${LAG_VALIDATE_CANCEL_BLOCKS} for ${LAG_VALIDATE_CANCEL_MS / 60_000} min; ${rangeName(t)} stays NOT VALID; re-run validate later`);
          return { code: 1, result: { timings, cancelled: t } };
        }
        if (isCancel(err)) {
          // validate --cancel, a pg_cancel_backend by hand, or the 3 h statement timeout.
          rep.line(`cancelled ${t}: ${err.message}; ${rangeName(t)} stays NOT VALID and the tables after it were not started; validate again later, or abort`);
          return { code: 1, result: { timings, cancelled: t, by: "operator" } };
        }
        throw err;
      } finally {
        stop = true;
        await db.query("RESET lock_timeout").catch(() => {});
        await db.query("RESET statement_timeout").catch(() => {});
      }
      await watch.catch(() => {});
      // ms is the VALIDATE statement itself (the successful attempt); totalMs adds lock retries.
      const totalMs = ctx.monotonicMs() - started;
      timings[t] = { ms: scanMs, totalMs, attempts: attempt, heap: size };
      rep.line(`validated ${t} in ${(scanMs / 1000).toFixed(1)} s (heap ${size}${attempt > 1 ? `, ${attempt} attempts, ${(totalMs / 1000).toFixed(1)} s in all` : ""})`);
    }
  } finally {
    await monitor.end().catch(() => {});
  }
  return { code: 0, result: { timings } };
}

// --- swap ---

async function postSwapChecks(db, rep, ctx, t, c) {
  const out = [];
  const f = await relFacts(db, t);
  out.push(f.relkind === "p" ? pass(`${t}:relkind`, "public parent is partitioned") : fail(`${t}:relkind`, `relkind '${f.relkind}'`));
  const children = f.oid ? await readChildren(db, num(f.oid)) : [];
  const legacy = children.find((ch) => ch.name === legacyName(t));
  out.push(
    legacy && legacy.bound && legacy.bound.lo === null && legacy.bound.hi === c && !legacy.pending
      ? pass(`${t}:legacy-bound`, `${legacyName(t)} ${legacy.boundText}`)
      : fail(`${t}:legacy-bound`, `${legacyName(t)} bound ${legacy?.boundText ?? "missing"}, expected FROM (MINVALUE) TO ('${c}')`),
  );
  const above = children.filter((ch) => !ch.pending && ch.bound && ch.bound.lo !== null && ch.bound.lo >= c);
  out.push(above.length >= 2 ? pass(`${t}:leaves`, `${above.length} leaves >= C: ${above.map((x) => x.name).join(", ")}`) : fail(`${t}:leaves`, `${above.length} leaves >= C`));
  // explorerLastBlock advances within 60 s.
  const read = async () => num((await q(db, `SELECT value FROM meta WHERE key = $1`, [META_EXPLORER_LAST_BLOCK]))[0]?.value);
  const before = await read();
  let after = before;
  const by = ctx.monotonicMs() + 60_000;
  while (ctx.monotonicMs() < by) {
    await ctx.sleep(5_000);
    after = await read();
    if (after !== null && before !== null && after > before) break;
  }
  out.push(after !== null && before !== null && after > before ? pass(`${t}:tail`, `explorerLastBlock ${fmt(before)} -> ${fmt(after)}`) : fail(`${t}:tail`, `explorerLastBlock did not advance in 60 s (${fmt(before)})`));
  // Amendment A4: parent statistics, so a pre-PR-1 build reads an estimate, never an exact count.
  if (ctx.opts.write) {
    const t0 = ctx.monotonicMs();
    try {
      await db.query("SET statement_timeout = '30min'");
      await db.query("SET lock_timeout = '60s'");
      await db.query(`ANALYZE public.${t}`);
      const tuples = num((await q(db, `SELECT reltuples::bigint AS n FROM pg_class WHERE oid = to_regclass($1)`, [`public.${t}`]))[0]?.n);
      out.push(tuples !== null && tuples >= 0 ? pass(`${t}:analyze`, `ANALYZE public.${t} in ${((ctx.monotonicMs() - t0) / 1000).toFixed(1)} s; parent reltuples ${fmt(tuples)}`) : fail(`${t}:analyze`, `parent reltuples ${tuples}`));
    } catch (err) {
      out.push(fail(`${t}:analyze`, `ANALYZE failed: ${err.message}`));
    } finally {
      await db.query("RESET statement_timeout").catch(() => {});
      await db.query("RESET lock_timeout").catch(() => {});
    }
  }
  return out;
}

async function cmdSwap(db, rep, ctx) {
  const t = ctx.opts.tables[0];
  const c = ctx.opts.cutover;
  const facts = await gatherFacts(db, { ...ctx, measureXid: true }, [t]);
  const nowMs = ctx.nowMs();
  printFacts(rep, facts, [t], nowMs);
  const tf = facts.tables[t];
  if (tf.relkind === "p" && tf.legacy?.attached) {
    if (tf.legacy.c !== c) {
      rep.line(`REFUSED: ${t} is already swapped at C=${fmt(tf.legacy.c)}, not ${fmt(c)}`);
      return { code: 1 };
    }
    // A re-run (say after a crash between the swap and its leaves) makes any first leaf still missing.
    rep.line(`${t}: already swapped at C=${fmt(c)}; making any missing first leaf, then the post-swap checks`);
    const leaves = await ensureFirstLeaves(db, rep, ctx, t, c, facts.width);
    if (!leaves.ok) return { code: 1, result: { leaves } };
    const post = await postSwapChecks(db, rep, ctx, t, c);
    rep.checks(post);
    return { code: refused(post).length ? 1 : 0, result: { leaves, post } };
  }
  const checks = [...commonGates(facts, ctx.opts, nowMs, c)];
  if (tf.tailOid !== null) checks.push(fail(`${t}:shape`, `${tailName(t)} exists: a copy-back is in progress`));
  if (tf.legacyOid !== null && tf.relkind !== "p") checks.push(fail(`${t}:shape`, `a relation named ${legacyName(t)} already exists`));
  checks.push(...checkTableShape(t, tf, facts, { requireCheck: { c, validated: true } }));
  checks.push(checkSwapMargin(c, facts), checkOldLocks(t, tf));
  if (c % facts.width === 0) {
    const names = [leafName(t, c, facts.width), leafName(t, c + facts.width, facts.width)];
    const taken = (await q(db, `SELECT n FROM unnest($1::text[]) AS n WHERE to_regclass('public.' || n) IS NOT NULL`, [names])).map((r) => r.n);
    checks.push(taken.length ? fail(`${t}:leaf-names`, `relations already named ${taken.join(", ")}`) : pass(`${t}:leaf-names`, `${names.join(", ")} are free`));
  } else checks.push(fail(`${t}:leaf-names`, `C ${fmt(c)} is not a multiple of the leaf width ${fmt(facts.width)}`));
  rep.line("preconditions:");
  rep.checks(checks);
  const bad = refused(checks);
  if (bad.length) {
    rep.line(`REFUSED: ${bad.map((b) => b.id).join(", ")}`);
    return { code: 1, result: { refused: bad } };
  }
  const floorLo = isInt(facts.floors?.floors?.[t]) ? facts.floors.floors[t] : 0;
  const plan = { floorLo, swappedAt: Math.floor(nowMs / 1000), acl: tf.acl ?? [] };
  rep.line(`statements (one transaction: lock_timeout ${LOCK_TIMEOUT_MS} ms, statement_timeout 30 s, up to ${ctx.opts.attempts} attempts):`);
  rep.sql(["BEGIN", `LOCK TABLE public.${t} IN ACCESS EXCLUSIVE MODE`, ...swapStatements(t, c, facts.width, plan), "COMMIT"]);
  rep.line("then the first two leaves, each in its own transaction (the manager's DDL; SHARE UPDATE EXCLUSIVE on the parent):");
  for (const leaf of firstLeaves(t, c, facts.width)) rep.sql(["BEGIN", "SET LOCAL lock_timeout = '3s'", "SET LOCAL statement_timeout = '60s'", ...leaf.statements, "COMMIT"]);
  rep.line(`then the post-swap checks and ANALYZE public.${t}`);
  if (!ctx.opts.write) {
    rep.line("DRY RUN: nothing changed; re-run with --write");
    return { code: 0 };
  }
  const r = await lockedChange(db, rep, ctx, {
    label: `swap ${t}`,
    lock: `LOCK TABLE public.${t} IN ACCESS EXCLUSIVE MODE`,
    gate: writeGate(db, ctx),
    recheck: async () => {
      const f = await relFacts(db, t);
      if (f.relkind !== "r" || f.is_partition) return `public.${t} is no longer a plain table`;
      if (f.check_oid == null || f.check_validated !== true) return `${rangeName(t)} is not validated`;
      const def = (await q(db, CHECK_DEF_SQL, [num(f.check_oid)]))[0]?.def ?? "";
      const lim = checkUpperLimits([def]);
      if (!lim.length || Math.min(...lim) !== c) return `${rangeName(t)} is not at ${c}`;
      if (f.legacy_oid != null || f.tail_oid != null) return `${legacyName(t)} or ${tailName(t)} exists`;
      // Re-read the floor under the lock for the legacy key.
      const floors = parseFloors((await q(db, `SELECT value FROM meta WHERE key = $1`, [META_RETENTION_FLOORS]))[0]?.value);
      if (isInt(floors?.floors?.[t])) plan.floorLo = floors.floors[t];
      return null;
    },
    statements: () => swapStatements(t, c, facts.width, plan),
  });
  if (!r.done) {
    rep.line(`FAILED: swap ${t}: the lock was not granted in ${r.attempts} attempts; nothing changed`);
    return { code: 1 };
  }
  rep.line(`swapped ${t} at C=${c} (lock wait ${r.lockWaitMs} ms, held ${r.heldMs} ms, attempt ${r.attempts}); ${legacyName(t)} holds [MINVALUE, ${c})`);
  const leaves = await ensureFirstLeaves(db, rep, ctx, t, c, facts.width);
  if (!leaves.ok) {
    rep.line(`FAILED: ${t} is swapped but a first leaf is missing; re-run this swap (it makes the missing leaf), or the manager makes it ahead of the head`);
    return { code: 1, result: { swap: r, leaves } };
  }
  rep.line("post-swap checks:");
  const post = await postSwapChecks(db, rep, ctx, t, c);
  rep.checks(post);
  return { code: refused(post).length ? 1 : 0, result: { swap: r, leaves, post } };
}

/**
 * Make [C, C+W) and [C+W, C+2W) unless attached already, each in its own
 * transaction (firstLeaves). Lock waits retry like the swap; a leaf the
 * manager made meanwhile (42P07 on its name) is accepted once the catalog
 * shows it attached with the expected bound.
 */
async function ensureFirstLeaves(db, rep, ctx, t, c, width) {
  const made = [];
  for (const leaf of firstLeaves(t, c, width)) {
    const attached = async () => {
      const f = await relFacts(db, t);
      const children = f.oid ? await readChildren(db, num(f.oid)) : [];
      return children.some((ch) => ch.name === leaf.name && !ch.pending && ch.bound?.lo === leaf.lo && ch.bound?.hi === leaf.hi);
    };
    if (await attached()) {
      made.push({ leaf: leaf.name, existed: true });
      continue;
    }
    let done = false;
    for (let attempt = 1; attempt <= ctx.opts.attempts && !done; attempt++) {
      const t0 = ctx.monotonicMs();
      try {
        await db.query("BEGIN");
        await db.query("SET LOCAL lock_timeout = '3s'");
        await db.query("SET LOCAL statement_timeout = '60s'");
        for (const s of leaf.statements) await db.query(s);
        await db.query("COMMIT");
        made.push({ leaf: leaf.name, ms: Math.round(ctx.monotonicMs() - t0), attempts: attempt });
        rep.line(`  made ${leaf.name} [${fmt(leaf.lo)}, ${fmt(leaf.hi)}) in ${Math.round(ctx.monotonicMs() - t0)} ms`);
        done = true;
      } catch (err) {
        await db.query("ROLLBACK").catch(() => {});
        if (err?.code === "42P07" && (await attached())) {
          made.push({ leaf: leaf.name, existed: true, race: true });
          done = true;
        } else if (isLockTimeout(err) && attempt < ctx.opts.attempts) {
          rep.line(`  ${leaf.name}: lock not granted within 3 s (attempt ${attempt}); retrying in ${ctx.opts.retrySec} s`);
          await ctx.sleep(ctx.opts.retrySec * 1000);
        } else {
          rep.line(`  ${leaf.name}: ${err.message}${err.code ? ` (SQLSTATE ${err.code})` : ""}`);
          return { ok: false, made };
        }
      }
    }
    if (!done) return { ok: false, made };
  }
  return { ok: true, made };
}

// --- abort ---

async function cmdAbort(db, rep, ctx) {
  const facts = await gatherFacts(db, { ...ctx, measureXid: false });
  const nowMs = ctx.nowMs();
  printFacts(rep, facts, ctx.opts.tables, nowMs);
  // A rollback runs at any hour outside the dump window and the heal band (review cut-5).
  const checks = [checkRollbackWindow(nowMs), checkDump(facts)];
  const plan = [];
  for (const t of ctx.opts.tables) {
    const tf = facts.tables[t];
    if (tf.tailOid !== null || tf.copyback) {
      checks.push(fail(`${t}:state`, "a copy-back is in progress; abort does not apply (finish the copy-back)"));
      continue;
    }
    if (tf.relkind === "r") {
      if (!tf.check) {
        rep.line(`${t}: plain without ${rangeName(t)}; nothing to abort`);
        continue;
      }
      checks.push(checkNoValidate(t, facts.validateSessions));
      plan.push({ t, kind: "drop-check" });
      continue;
    }
    if (tf.relkind === "p") {
      if (!tf.legacy?.attached) {
        checks.push(fail(`${t}:state`, `${legacyName(t)} is not attached: forward only (design §2.9)`));
        continue;
      }
      const pending = tf.children.filter((ch) => ch.pending);
      if (pending.length) {
        checks.push(fail(`${t}:state`, `detach pending on ${pending.map((p) => p.name).join(", ")}`));
        continue;
      }
      const above = facts.indexedHead !== null && facts.indexedHead >= tf.legacy.c;
      if (above) {
        checks.push(fail(`${t}:state`, `head ${fmt(facts.indexedHead)} >= C ${fmt(tf.legacy.c)}: rows may exist at or above C; use copyback (pastes F1-F3)`));
        continue;
      }
      plan.push({ t, kind: "reverse-swap", c: tf.legacy.c });
      continue;
    }
    checks.push(fail(`${t}:state`, `public.${t} is ${tf.relkind ?? "missing"}`));
  }
  rep.line("preconditions:");
  rep.checks(checks);
  const bad = refused(checks);
  if (bad.length) {
    rep.line(`REFUSED: ${bad.map((b) => b.id).join(", ")}`);
    return { code: 1, result: { refused: bad } };
  }
  rep.line("statements (each table in its own transaction, lock_timeout 4 s):");
  for (const p of plan) {
    if (p.kind === "drop-check") rep.sql([`LOCK TABLE ONLY public.${p.t} IN ACCESS EXCLUSIVE MODE`, dropCheckStatement(p.t)]);
    else rep.sql([`LOCK TABLE public.${p.t} IN ACCESS EXCLUSIVE MODE`, `-- refuse if SELECT EXISTS (SELECT 1 FROM public.${p.t} WHERE block_number >= ${p.c})`, ...reverseSwapStatements(p.t)]);
  }
  if (!ctx.opts.write) {
    rep.line("DRY RUN: nothing changed; re-run with --write (then: pm2 restart nest-explorer, A7)");
    return { code: 0, result: { plan } };
  }
  const timings = {};
  for (const p of plan) {
    const t = p.t;
    if (p.kind === "drop-check") {
      const r = await lockedChange(db, rep, ctx, {
        label: `abort ${t}`,
        lock: `LOCK TABLE ONLY public.${t} IN ACCESS EXCLUSIVE MODE`,
        // Before every attempt: a VALIDATE that started meanwhile refuses at once (review cut-2).
        gate: writeGate(db, ctx, {
          window: "rollback",
          extra: async () => {
            const v = checkNoValidate(t, await readValidateSessions(db));
            return v.ok ? null : v.detail;
          },
        }),
        recheck: async () => {
          const f = await relFacts(db, t);
          return f.relkind === "r" && !f.is_partition ? null : `public.${t} is no longer a plain table`;
        },
        statements: [dropCheckStatement(t)],
      });
      if (!r.done) {
        rep.line(`FAILED: abort ${t}: lock not granted in ${r.attempts} attempts; nothing changed`);
        return { code: 1, result: { timings } };
      }
      timings[t] = r;
      rep.line(`aborted ${t}: ${rangeName(t)} dropped (lock wait ${r.lockWaitMs} ms, held ${r.heldMs} ms)`);
    } else {
      const r = await lockedChange(db, rep, ctx, {
        label: `abort ${t}`,
        lock: `LOCK TABLE public.${t} IN ACCESS EXCLUSIVE MODE`,
        statementTimeout: "60s",
        gate: writeGate(db, ctx, { window: "rollback" }),
        recheck: async () => {
          const f = await relFacts(db, t);
          if (f.relkind !== "p") return `public.${t} is no longer partitioned`;
          const children = await readChildren(db, num(f.oid));
          const legacy = children.find((ch) => ch.name === legacyName(t));
          if (!legacy || legacy.pending || legacy.bound?.lo !== null || legacy.bound?.hi !== p.c) return `${legacyName(t)} is not attached at [MINVALUE, ${p.c})`;
          if (children.some((ch) => ch.pending)) return "a child is detach-pending";
          if (children.some((ch) => ch.relkind !== "r")) return "a child is not a plain leaf";
          const rows = (await q(db, `SELECT EXISTS (SELECT 1 FROM public.${t} WHERE block_number >= $1) AS x`, [p.c]))[0]?.x === true;
          if (rows) return `rows at or above C=${p.c} exist: use copyback (pastes F1-F3)`;
          return null;
        },
        statements: reverseSwapStatements(t),
      });
      if (!r.done) {
        rep.line(`FAILED: abort ${t}: lock not granted in ${r.attempts} attempts; nothing changed`);
        return { code: 1, result: { timings } };
      }
      timings[t] = r;
      rep.line(`aborted ${t}: reverse-swapped to the plain table (lock wait ${r.lockWaitMs} ms, held ${r.heldMs} ms); the pruner drains it again`);
    }
  }
  rep.line("next: pm2 restart nest-explorer (A7), then status");
  return { code: 0, result: { timings } };
}

// --- copyback ---

/**
 * S = max(C, the lowest forward watermark of t that is present) (A3). Every
 * present watermark counts (review back-9): the script reads each one once,
 * and one read cannot tell a consumer that is catching up from one that has
 * stopped. A moving consumer left out would read [its watermark, S) before the
 * rest phase copies it, and pass those blocks for good. A watermark that is
 * absent is left out: its consumer has never run.
 */
export function suffixStart(t, c, watermarks, tailMax) {
  const used = [];
  const ignored = [];
  for (const k of CONSUMER_WATERMARKS[t]) {
    const wm = watermarks[k];
    if (!isInt(wm)) {
      ignored.push(`${k} absent`);
      continue;
    }
    used.push([k, wm]);
  }
  const low = used.length ? Math.min(...used.map(([, v]) => v)) : (tailMax ?? c - 1) + 1;
  return { s: Math.max(c, low), used, ignored };
}

/**
 * The highest block_number at or above C of a history parent or its tail. The
 * predicate prunes the read to the leaves at or above C, whose keys lead with
 * block_number: never a scan of legacy (whose logs indexes do not).
 */
async function extentOf(db, rel, c) {
  if (!/^(logs|token_transfers|native_transfers|transactions)(_tail)?$/.test(rel)) throw new Error(`not a history relation: ${rel}`);
  const r = (await q(db, `SELECT max(block_number)::bigint AS hi FROM public.${rel} WHERE block_number >= $1`, [c]))[0] ?? {};
  return { hi: num(r.hi) };
}

async function countRange(db, rel, lo, hi) {
  try {
    await db.query("SET statement_timeout = '30s'");
    const r = (await q(db, `SELECT count(*)::bigint AS n FROM public.${rel} WHERE block_number >= $1 AND block_number < $2`, [lo, hi]))[0];
    return num(r?.n);
  } catch {
    return null;
  } finally {
    await db.query("RESET statement_timeout").catch(() => {});
  }
}

async function blockTsAtOrBelow(db, n) {
  return num((await q(db, `SELECT ts FROM blocks WHERE number <= $1 ORDER BY number DESC LIMIT 1`, [n]))[0]?.ts);
}

async function readCopyback(db, t) {
  return parseJson((await q(db, `SELECT value FROM meta WHERE key = $1`, [META_COPYBACK_PREFIX + t]))[0]?.value) ?? null;
}
async function writeCopyback(db, t, record) {
  await db.query(`INSERT INTO meta (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = excluded.value`, [META_COPYBACK_PREFIX + t, JSON.stringify(record)]);
}
/** Every copy-back record, by table. */
async function readAllCopybacks(db) {
  const out = {};
  for (const r of await q(db, META_SQL, [CUTOVER_ORDER.map((t) => META_COPYBACK_PREFIX + t)])) {
    const rec = parseJson(r.value);
    if (rec && typeof rec === "object") out[String(r.key).slice(META_COPYBACK_PREFIX.length)] = rec;
  }
  return out;
}

/** After `pm2 stop nest-explorer` its sessions end within a few seconds: wait for that, bounded (review book-2). */
async function waitExplorerStopped(db, ctx) {
  const by = ctx.monotonicMs() + EXPLORER_STOP_WAIT_MS;
  for (;;) {
    const n = num((await q(db, EXPLORER_SESSIONS_SQL, [[...EXPLORER_APP_NAMES]]))[0]?.n);
    if (n === 0 || ctx.monotonicMs() >= by) return n;
    await ctx.sleep(1_000);
  }
}

/** Copy [lo, hi) newest first in batches, recording `field` after each (resumable). */
async function copyRange(db, rep, ctx, t, rec, { lo, hi, field, gated }) {
  const batch = ctx.opts.batchBlocks;
  let next = isInt(rec[field]) ? Math.min(rec[field], hi) : hi;
  let rows = 0;
  const t0 = ctx.monotonicMs();
  let active = true;
  const dexGate = makeDexGate();
  while (next > lo) {
    if (gated) {
      // The explorer's sticky 500 / 150 gate, the app's sticky DEX gate (500 / 350), and a pause while a dump runs.
      for (;;) {
        const lags = await readLags(db, ctx).catch(() => ({ head: null, explorerLag: null, dexLast: null }));
        const lag = lags.explorerLag;
        const dex = dexGate(lags.head, lags.dexLast);
        const dump = num((await q(db, DUMP_SQL))[0]?.n) > 0;
        if (lag === null || lag > LAG_MAX_BLOCKS) active = false;
        else if (!active && lag <= LAG_VALIDATE_START_BLOCKS) active = true;
        if (active && dex.open && !dump) break;
        rep.line(`  copy ${t}: paused (explorer lag ${fmt(lag)}, DEX lag ${fmt(dex.lag)}${dex.open ? "" : ", DEX gate closed"}, dump ${dump ? "running" : "none"})`);
        await ctx.sleep(10_000);
      }
    }
    const from = Math.max(lo, next - batch);
    const to = next;
    const tb = ctx.monotonicMs();
    const r = await db.query(copyBatchStatement(t, rec.c, from, to));
    rows += r.rowCount ?? 0;
    next = from;
    rec[field] = next;
    rec.updatedAt = Math.floor(ctx.nowMs() / 1000);
    await writeCopyback(db, t, rec);
    rep.line(`  copy ${t} [${fmt(from)}, ${fmt(to)}): ${fmt(r.rowCount ?? 0)} rows in ${Math.round(ctx.monotonicMs() - tb)} ms`);
  }
  return { rows, ms: ctx.monotonicMs() - t0 };
}

/**
 * The exit code of a copyback run with --phase swap or suffix (review book-2).
 * 11 while any table is swapped back with its suffix not copied, whoever left
 * it so: the explorer must stay stopped, and the line printed says how to
 * resume. Otherwise 10 when this run changed nothing, 1 when a table of the
 * run failed or was refused, 0 when all is done. When the records cannot be
 * read, 11 if this run may have swapped a table, or one was swapped before.
 */
async function swapRunExit(db, rep, facts, { tables, mayHaveChanged, changed, failed }) {
  let records = null;
  try {
    records = await readAllCopybacks(db);
  } catch (err) {
    rep.line(`  the copy-back records could not be read: ${err.message}`);
  }
  if (records === null) {
    const before = CUTOVER_ORDER.some((t) => facts.tables[t]?.copyback?.phase === "swapped");
    if (mayHaveChanged || before) {
      rep.line("EXPLORER MUST STAY STOPPED: the copy-back state could not be read and a table may be swapped back without its suffix; once the database answers, run the copyback report (paste F1): it shows each table's phase");
      return EXIT_COPYBACK_SWAPPED;
    }
    return changed ? 1 : EXIT_COPYBACK_NOTHING;
  }
  // In the run's own order (the PLAN's), then any other table, so the resume line repeats the PLAN.
  const order = [...tables, ...CUTOVER_ORDER.filter((t) => !tables.includes(t))];
  const swapped = order.filter((t) => records[t]?.phase === "swapped");
  if (swapped.length > 0) {
    const plan = formatPlan(swapped.map((t) => ({ t, c: records[t].c })));
    rep.line(`EXPLORER MUST STAY STOPPED: ${swapped.join(", ")} ${swapped.length > 1 ? "are" : "is"} swapped back and the suffix is not copied yet; consumers restarted now would pass the missing rows.`);
    rep.line(`  resume: run paste F2 again with the same PLAN (it skips what is done), or, with the explorer stopped: node scripts/explorer-partition-cutover.mjs copyback --plan ${plan} --phase suffix --write`);
    return EXIT_COPYBACK_SWAPPED;
  }
  if (failed.length > 0) {
    rep.line(`no table is left swapped back without its suffix: the explorer may restart. Not rolled back: ${failed.join(", ")}`);
    return changed ? 1 : EXIT_COPYBACK_NOTHING;
  }
  return 0;
}

async function cmdCopyback(db, rep, ctx) {
  const phases = ctx.opts.phases;
  const write = ctx.opts.write;
  const facts = await gatherFacts(db, { ...ctx, measureXid: false });
  const nowMs = ctx.nowMs();
  printFacts(rep, facts, ctx.opts.tables, nowMs);
  const tables = ctx.opts.tables;
  const head = facts.indexedHead;
  const summary = {};
  const planC = ctx.opts.planEntries ? Object.fromEntries(ctx.opts.planEntries.map((p) => [p.t, p.c])) : null;
  const swapOrSuffix = phases.includes("swap") || phases.includes("suffix");

  // Dry-run report: C, S, rows >= C, rows >= S, ETAs.
  for (const t of tables) {
    const tf = facts.tables[t];
    const c = tf.legacy?.c ?? tf.copyback?.c ?? null;
    if (c === null) {
      rep.line(`${t}: not swapped (no legacy leaf and no copy-back record)`);
      continue;
    }
    const tailRel = tf.relkind === "p" ? t : tailName(t);
    const ext = tf.relkind === "p" || tf.tailOid !== null ? await extentOf(db, tailRel, c).catch(() => ({})) : {};
    // How far behind the head each watermark is in chain time: shown, never a reason to leave one out (back-9).
    const ageOf = {};
    const headTs = await blockTsAtOrBelow(db, head ?? 0);
    for (const k of CONSUMER_WATERMARKS[t]) {
      const wm = facts.watermarks[k];
      if (isInt(wm) && isInt(headTs)) {
        const ts = await blockTsAtOrBelow(db, wm);
        if (isInt(ts)) ageOf[k] = headTs - ts;
      }
    }
    const sInfo = tf.copyback?.s !== undefined ? { s: tf.copyback.s, used: [["recorded at phase swap", tf.copyback.s]], ignored: [] } : suffixStart(t, c, facts.watermarks, ext.hi ?? null);
    const hi = (ext.hi ?? c) + 1;
    // Fresh leaves are rarely analyzed (their analyze threshold is 500,000 rows):
    // an exact count bounded at 30 s, else the leaves' catalog estimate.
    const exactC = await countRange(db, tailRel, c, hi);
    const catalogC = (tf.relkind === "p" ? tf.children : tf.tailChildren).filter((ch) => ch.bound?.lo !== null && ch.bound?.lo >= c).reduce((s, ch) => s + ch.tuples, 0);
    const est = exactC ?? catalogC;
    const suffixRows = sInfo.s < hi ? await countRange(db, tailRel, sInfo.s, hi) : 0;
    const rate = COPY_ROWS_PER_SEC[t];
    summary[t] = { c, s: sInfo.s, rowsAtOrAboveC: est, rowsAtOrAboveS: suffixRows };
    const usedText = sInfo.used.map(([k, v]) => `${k}=${fmt(v)}${isInt(ageOf[k]) ? ` (${(ageOf[k] / 3600).toFixed(1)} h behind the head in chain time)` : ""}`).join(", ");
    rep.line(`${t}: C=${fmt(c)}, head - C = ${fmt(head !== null ? head - c : null)} (limit ${fmt(COPYBACK_MAX_PAST_C)})`);
    rep.line(`  S = ${fmt(sInfo.s)}  (watermarks used: ${usedText || "none"}; left out: ${sInfo.ignored.join(", ") || "none"})`);
    rep.line(`  rows >= C ${exactC !== null ? fmt(est) : `~${fmt(est)} (catalog estimate)`}; rows >= S ${fmt(suffixRows)}; ETA suffix ~${suffixRows === null ? "?" : Math.ceil(suffixRows / rate)} s (explorer stopped), rest ~${Math.ceil(Math.max(0, est - (suffixRows ?? 0)) / rate)} s in the background (at ${fmt(rate)} rows/s, a planning rate; runbook §12)`);
    rep.line(`  cost: until phase rest ends, user-facing reads of ${t} miss rows in [C, S) = [${fmt(c)}, ${fmt(sInfo.s)})`);
  }

  // Preconditions per phase.
  const checks = [];
  if (planC) {
    // Reviews book-1, back-5: the act runs on exactly the tables the report showed, at their C.
    for (const t of tables) {
      const c = summary[t]?.c ?? null;
      checks.push(c !== null && c === planC[t] ? pass(`${t}:plan`, `C=${fmt(c)} as planned`) : fail(`${t}:plan`, `the plan says C=${fmt(planC[t])}, the table's C is ${c === null ? "none (not swapped)" : fmt(c)}: run the copyback report again`));
    }
  }
  if (phases.includes("swap") || phases.includes("drop")) checks.push(checkDump(facts));
  if (phases.includes("swap")) {
    if (inWindow(nowMs, DUMP_WINDOW_UTC)) checks.push(fail("window", `${hhmm(nowMs)} is inside the 00:30-05:45Z dump window`));
    else checks.push(pass("window", `${hhmm(nowMs)} is outside the dump window`));
  }
  if (phases.includes("drop")) checks.push(checkWindow(nowMs));
  // The explorer is stopped for swap and suffix. A dry run cannot see a stop that has not
  // happened yet, so it only reports this gate; --write waits for the sessions (review book-2).
  let explorerCheck = -1;
  if (swapOrSuffix) {
    const n = facts.explorerSessions;
    if (n === 0) checks.push(pass("explorer-stopped", "no nest-explorer session in this database"));
    else if (!write && !ctx.opts.report) checks.push(skip("explorer-stopped", `${fmt(n)} nest-explorer session(s) now: --write needs none (pm2 stop nest-explorer first; it waits up to ${EXPLORER_STOP_WAIT_MS / 1000} s for them to end)`));
    else {
      explorerCheck = checks.length;
      checks.push(fail("explorer-stopped", `${fmt(n)} nest-explorer session(s): pm2 stop nest-explorer first`));
    }
  }
  for (const t of tables) {
    const tf = facts.tables[t];
    const cb = tf.copyback;
    if (phases.includes("swap") && !cb) {
      if (tf.relkind !== "p" || !tf.legacy?.attached) checks.push(fail(`${t}:legacy`, `${legacyName(t)} is not attached (no legacy to copy back into)`));
      else if (tf.children.some((ch) => ch.pending)) checks.push(fail(`${t}:legacy`, "a child is detach-pending"));
      else if (head !== null && head - tf.legacy.c > COPYBACK_MAX_PAST_C) checks.push(fail(`${t}:age`, `head - C = ${fmt(head - tf.legacy.c)} > ${fmt(COPYBACK_MAX_PAST_C)}: forward only`));
      else checks.push(pass(`${t}:legacy`, `${legacyName(t)} attached at [MINVALUE, ${fmt(tf.legacy.c)})`));
    }
    // suffix, rest and drop skip a table that is not swapped back (reported when they run).
    if (cb && phases.includes("rest") && !phases.includes("suffix") && cb.phase === "swapped") checks.push(fail(`${t}:phase`, "the suffix is not copied yet: run --phase suffix"));
    if (cb && phases.includes("drop") && !(cb.phase === "copied" || cb.phase === "done") && !phases.includes("rest")) checks.push(fail(`${t}:phase`, `rest not finished (phase ${cb.phase})`));
  }
  if (ctx.opts.report) {
    rep.line("what each phase will check when it runs (explorer stopped for swap and suffix):");
    rep.checks(checks.map((c) => ({ ...c, ok: true, skipped: !c.ok, detail: c.ok ? c.detail : `would refuse now: ${c.detail}` })));
    const planned = tables.filter((t) => summary[t]).map((t) => ({ t, c: summary[t].c }));
    if (planned.length > 0) {
      rep.line(`PLAN=${formatPlan(planned)}`);
      rep.line("  the act pastes (F2, F3) take this PLAN value: they act on exactly these tables and refuse if a table's C differs");
    } else rep.line("no PLAN: none of these tables is swapped or being copied back");
    rep.line("REPORT ONLY: nothing changed. Phases: --phase swap,suffix (explorer stopped), then --phase rest, later --phase drop");
    return { code: 0, result: { summary, plan: planned.length ? formatPlan(planned) : null } };
  }
  rep.line("preconditions:");
  if (write && explorerCheck >= 0) {
    const n = await waitExplorerStopped(db, ctx);
    checks[explorerCheck] = n === 0 ? pass("explorer-stopped", "the nest-explorer sessions ended") : fail("explorer-stopped", `${fmt(n)} nest-explorer session(s) still connected after ${EXPLORER_STOP_WAIT_MS / 1000} s: pm2 stop nest-explorer first`);
  }
  rep.checks(checks);
  const bad = refused(checks);
  if (bad.length) {
    rep.line(`REFUSED: ${bad.map((b) => b.id).join(", ")}`);
    if (write && swapOrSuffix) return { code: await swapRunExit(db, rep, facts, { tables, mayHaveChanged: false, changed: false, failed: tables }), result: { refused: bad, summary } };
    return { code: 1, result: { refused: bad, summary } };
  }
  rep.line(`phases: ${phases.join(", ")}`);
  for (const t of tables) {
    const c = summary[t]?.c;
    if (c === undefined) continue;
    if (phases.includes("swap")) rep.sql(["-- phase swap: one transaction per table, which also pauses pruning", `LOCK TABLE public.${t} IN ACCESS EXCLUSIVE MODE`, ...copybackSwapStatements(t, { c, s: summary[t].s, phase: "swapped" })]);
    if (phases.includes("suffix")) rep.sql([`-- phase suffix (explorer stopped), newest first in batches of ${fmt(ctx.opts.batchBlocks)} blocks:`, copyBatchStatement(t, c, Math.max(summary[t].s, 0), Math.max(summary[t].s, 0) + ctx.opts.batchBlocks)]);
    if (phases.includes("rest")) rep.sql([`-- phase rest: [C, S) newest first, gated by explorer and DEX lag, then prune on`]);
    if (phases.includes("drop")) rep.sql([`DROP TABLE public.${tailName(t)}`]);
  }
  if (!write) {
    rep.line("DRY RUN: nothing changed");
    return { code: 0, result: { summary } };
  }

  const timings = {};
  if (swapOrSuffix) {
    let changed = false;
    let mayHaveChanged = false;
    const failed = [];
    try {
      // Phase 1: one catalog-only transaction per table, pruning paused inside it (back-3).
      // The first table refused or not granted its lock ends the phase; the suffix of the
      // tables already swapped back is still copied, so the explorer can restart.
      if (phases.includes("swap")) {
        for (const t of tables) {
          const existing = await readCopyback(db, t);
          if (existing) {
            rep.line(`${t}: already swapped back (phase ${existing.phase})`);
            continue;
          }
          const c = summary[t].c;
          const rec = { c, s: summary[t].s, phase: "swapped", suffixNext: null, restNext: null, startedAt: Math.floor(ctx.nowMs() / 1000) };
          let r;
          try {
            mayHaveChanged = true;
            r = await lockedChange(db, rep, ctx, {
              label: `copyback swap ${t}`,
              lock: `LOCK TABLE public.${t} IN ACCESS EXCLUSIVE MODE`,
              statementTimeout: "60s",
              gate: writeGate(db, ctx, { window: "dump" }),
              recheck: async () => {
                const f = await relFacts(db, t);
                if (f.relkind !== "p") return `public.${t} is not partitioned`;
                if (f.tail_oid != null) return `${tailName(t)} exists`;
                const children = await readChildren(db, num(f.oid));
                const legacy = children.find((ch) => ch.name === legacyName(t));
                if (!legacy || legacy.pending || legacy.bound?.lo !== null || legacy.bound?.hi !== c) return `${legacyName(t)} is not attached at [MINVALUE, ${c})`;
                if (children.some((ch) => ch.pending)) return "a child is detach-pending";
                const n = num((await q(db, EXPLORER_SESSIONS_SQL, [[...EXPLORER_APP_NAMES]]))[0]?.n);
                if (n > 0) return "an explorer session is connected";
                return null;
              },
              statements: copybackSwapStatements(t, rec),
            });
          } catch (err) {
            if (!(err instanceof RefusedError)) throw err;
            rep.line(`REFUSED: ${err.message}`);
            failed.push(t);
            break;
          }
          if (!r.done) {
            rep.line(`FAILED: copyback swap ${t}: lock not granted in ${r.attempts} attempts; nothing changed for it`);
            failed.push(t);
            break;
          }
          changed = true;
          timings[`${t}:swap`] = r;
          rep.line(`${t}: swapped back (lock wait ${r.lockWaitMs} ms, held ${r.heldMs} ms): plain public.${t} is the legacy table again; rows >= ${fmt(c)} sit in ${tailName(t)}; pruning paused`);
        }
      }
      // Phase 2: rows >= S, explorer stopped.
      if (phases.includes("suffix")) {
        for (const t of tables) {
          const rec = await readCopyback(db, t);
          if (!rec) {
            rep.line(`${t}: not swapped back; no suffix to copy`);
            continue;
          }
          if (rec.phase !== "swapped") {
            rep.line(`${t}: suffix already copied (phase ${rec.phase})`);
            continue;
          }
          const ext = await extentOf(db, tailName(t), rec.c);
          const hi = (ext.hi ?? rec.s - 1) + 1;
          mayHaveChanged = true;
          const r = await copyRange(db, rep, ctx, t, rec, { lo: rec.s, hi: Math.max(hi, rec.s), field: "suffixNext", gated: false });
          rec.phase = "suffix";
          rec.restNext = rec.s;
          await writeCopyback(db, t, rec);
          changed = true;
          timings[`${t}:suffix`] = r;
          rep.line(`${t}: suffix [${fmt(rec.s)}, ${fmt(hi)}) copied: ${fmt(r.rows)} rows in ${(r.ms / 1000).toFixed(1)} s`);
        }
      }
    } catch (err) {
      rep.line(`FAILED: ${err?.message ?? err}${err?.code ? ` (SQLSTATE ${err.code})` : ""}`);
      return { code: await swapRunExit(db, rep, facts, { tables, mayHaveChanged, changed, failed: [...failed, "(error)"] }), result: { timings, summary } };
    }
    const code = await swapRunExit(db, rep, facts, { tables, mayHaveChanged, changed, failed });
    if (code !== 0) return { code, result: { timings, summary } };
  }
  // Phase 4: [C, S), newest first, gated; then prune on.
  if (phases.includes("rest")) {
    let any = false;
    for (const t of tables) {
      const rec = await readCopyback(db, t);
      if (!rec) {
        rep.line(`${t}: not swapped back; nothing to copy`);
        continue;
      }
      any = true;
      if (rec.phase === "copied" || rec.phase === "done") {
        rep.line(`${t}: rest already copied`);
        continue;
      }
      if (rec.phase !== "suffix") throw new RefusedError(`${t}: phase ${rec.phase}: copy the suffix first`);
      const r = await copyRange(db, rep, ctx, t, rec, { lo: rec.c, hi: rec.s, field: "restNext", gated: true });
      rec.phase = "copied";
      await writeCopyback(db, t, rec);
      timings[`${t}:rest`] = r;
      rep.line(`${t}: rest [${fmt(rec.c)}, ${fmt(rec.s)}) copied: ${fmt(r.rows)} rows in ${(r.ms / 1000).toFixed(1)} s`);
    }
    if (any) {
      const others = Object.values(await readAllCopybacks(db)).filter((x) => x.phase !== "copied" && x.phase !== "done");
      if (others.length === 0) {
        await db.query(`INSERT INTO meta (key, value) VALUES ('${META_PRUNE_ENABLED}', '1') ON CONFLICT (key) DO UPDATE SET value = excluded.value`);
        rep.line("pruning resumed (explorer:prune_enabled = 1)");
      } else rep.line(`pruning stays paused: ${others.length} copy-back(s) still copying`);
    } else rep.line("no table of this run is being copied back: nothing to copy, and the prune switch is left as it is");
  }
  // Drop the tail (12:00-20:00Z, no dump).
  if (phases.includes("drop")) {
    for (const t of tables) {
      const rec = await readCopyback(db, t);
      const exists = num((await q(db, `SELECT to_regclass($1)::oid::bigint AS o`, [`public.${tailName(t)}`]))[0]?.o) !== null;
      if (!rec && !exists) {
        rep.line(`${t}: no copy-back record and no ${tailName(t)}; nothing to drop`);
        continue;
      }
      if (!rec || (rec.phase !== "copied" && rec.phase !== "done")) throw new RefusedError(`${t}: rest not finished`);
      if (exists) {
        const r = await lockedChange(db, rep, ctx, {
          label: `drop ${tailName(t)}`,
          lock: `LOCK TABLE public.${tailName(t)} IN ACCESS EXCLUSIVE MODE`,
          gate: writeGate(db, ctx),
          recheck: async () => {
            const f = await relFacts(db, t);
            return f.relkind === "r" ? null : `public.${t} is not the plain table`;
          },
          statements: [`DROP TABLE public.${tailName(t)}`, `DELETE FROM meta WHERE key = ${quoteLiteral(META_COPYBACK_PREFIX + t)}`],
        });
        if (!r.done) {
          rep.line(`FAILED: drop ${tailName(t)}: lock not granted; retry later`);
          return { code: 1, result: { timings } };
        }
        timings[`${t}:drop`] = r;
        rep.line(`${t}: ${tailName(t)} dropped; copy-back complete`);
      } else {
        await db.query(`DELETE FROM meta WHERE key = $1`, [META_COPYBACK_PREFIX + t]);
        rep.line(`${t}: ${tailName(t)} already gone; record cleared`);
      }
    }
  }
  return { code: 0, result: { timings, summary } };
}

// ------------------------------------ main -----------------------------------

/** Environment values the script reads, with the app's defaults (config/env.ts). */
export function readEnv(file, processEnv) {
  let parsed = {};
  let fileFound = false;
  if (file && fs.existsSync(file)) {
    parsed = dotenv.parse(fs.readFileSync(file));
    fileFound = true;
  }
  const get = (k) => {
    const v = processEnv[k] ?? parsed[k];
    return v === undefined ? undefined : String(v).trim();
  };
  const int = (k, d) => {
    const v = get(k);
    if (v === undefined || v === "") return d;
    if (!/^-?\d+$/.test(v)) throw new UsageError(`${k} must be an integer`);
    return Number(v);
  };
  const float = (k, d) => {
    const v = get(k);
    if (v === undefined || v === "") return d;
    const n = Number(v);
    if (!Number.isFinite(n)) throw new UsageError(`${k} must be a number`);
    return n;
  };
  return {
    fileFound,
    explorerBackend: (get("EXPLORER_DB_BACKEND") ?? "sqlite").toLowerCase(),
    explorerUrl: get("EXPLORER_DATABASE_URL"),
    dexBackend: (get("DEX_DB_BACKEND") ?? "sqlite").toLowerCase(),
    dexUrl: get("DEX_DATABASE_URL"),
    rpcUrl: get("RPC_URL"),
    retentionDays: Math.max(0, int("EXPLORER_RETENTION_DAYS", 0)),
    txMult: Math.max(1, float("EXPLORER_TX_RETENTION_MULTIPLIER", 2)),
    holdHours: Math.max(0, int("EXPLORER_PARTITION_CONSUMER_HOLD_HOURS", 72)),
    testBlocks: Math.max(0, int("EXPLORER_PARTITION_TEST_BLOCKS", 0)),
  };
}

function defaultDeps() {
  return {
    out: (s) => process.stdout.write(s + "\n"),
    err: (s) => process.stderr.write(s + "\n"),
    nowMs: () => Date.now(),
    monotonicMs: () => performance.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    processEnv: process.env,
    connect: async (url) => {
      const client = new pg.Client({ connectionString: url, application_name: "nest-explorer-cutover" });
      await client.connect();
      await client.query("SET statement_timeout = '60s'");
      await client.query("SET lock_timeout = '2s'");
      return client;
    },
    fetchJson: async (url, body) => {
      const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    },
    readFile: (p) => fs.readFileSync(p, "utf8"),
    schemaDir: path.join(__dirname, "..", "db", "postgres"),
  };
}

/** Run one command; returns the exit code. `deps` replaces I/O in tests. */
export async function main(argv, depsIn = {}) {
  const deps = { ...defaultDeps(), ...depsIn };
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    if (err instanceof UsageError) {
      deps.err(`ERROR: ${err.message}\n\n${USAGE}`);
      return 2;
    }
    throw err;
  }
  if (opts.help) {
    deps.out(USAGE);
    return 0;
  }
  let env;
  try {
    env = readEnv(opts.env, deps.processEnv);
  } catch (err) {
    deps.err(`ERROR: ${err.message}`);
    return 2;
  }
  deps.redact = makeRedactor([env.explorerUrl, env.dexUrl, env.rpcUrl]);
  const rep = new Reporter(deps, opts.json);
  if (env.explorerBackend !== "postgres" || !env.explorerUrl) {
    rep.line("REFUSED: EXPLORER_DB_BACKEND=postgres and EXPLORER_DATABASE_URL are required (the cutover is Postgres-only)");
    rep.finish({ code: 1 });
    return 1;
  }
  let db;
  let dex = null;
  try {
    db = await deps.connect(env.explorerUrl);
    const sameDb = env.dexUrl && env.dexUrl === env.explorerUrl;
    const ctx = {
      env,
      opts,
      nowMs: deps.nowMs,
      monotonicMs: deps.monotonicMs,
      sleep: deps.sleep,
      validatePollMs: depsIn.validatePollMs,
      connect: () => deps.connect(env.explorerUrl),
      rpcHead: async () => {
        if (!env.rpcUrl) throw new Error("RPC_URL not set");
        const r = await deps.fetchJson(env.rpcUrl, { jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] });
        if (!r || typeof r.result !== "string") throw new Error("bad eth_blockNumber answer");
        return Number(BigInt(r.result));
      },
      dexLastBlock: async () => {
        if (env.dexBackend !== "postgres" || !env.dexUrl) throw new Error("DEX meta is not on Postgres");
        if (!sameDb && !dex) dex = await deps.connect(env.dexUrl);
        const r = (await q(sameDb ? db : dex, `SELECT value FROM dex_meta WHERE key = $1`, [DEX_META_LAST_BLOCK]))[0];
        return num(r?.value);
      },
      readSchemaFiles: () => SCHEMA_FILES.map((name) => ({ name, sql: deps.readFile(path.join(deps.schemaDir, name)) })),
      readLastDump: () => {
        try {
          const o = JSON.parse(deps.readFile(opts.lastDump));
          return { status: o.status, finishedAt: o.finishedAt ?? null };
        } catch (err) {
          return { error: `last-dump.json not readable at ${opts.lastDump}: ${err.code ?? err.message}` };
        }
      },
    };
    const run = { status: cmdStatus, plan: cmdPlan, prune: cmdPrune, constrain: cmdConstrain, validate: cmdValidate, swap: cmdSwap, abort: cmdAbort, copyback: cmdCopyback, leafsql: cmdLeafsql }[opts.command];
    const r = await run(db, rep, ctx);
    rep.finish({ code: r.code, ...(r.result ?? {}) });
    return r.code;
  } catch (err) {
    if (err instanceof RefusedError) {
      rep.line(`REFUSED: ${err.message}`);
      rep.finish({ code: 1, refused: err.message });
      return 1;
    }
    rep.line(`FAILED: ${err?.message ?? err}${err?.code ? ` (SQLSTATE ${err.code})` : ""}`);
    rep.finish({ code: 1, error: err?.message ?? String(err) });
    return 1;
  } finally {
    await db?.end().catch(() => {});
    await dex?.end().catch(() => {});
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      process.stderr.write(`FAILED: ${err?.message ?? err}\n`);
      process.exit(1);
    },
  );
}

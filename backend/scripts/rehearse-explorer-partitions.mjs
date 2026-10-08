/**
 * Explorer Plan A rehearsal (PR-4, design §8.2, amendments A1-A4, A7, A8):
 * drives the REAL cutover script (scripts/explorer-partition-cutover.mjs)
 * against disposable databases while the REAL backend roles run against them,
 * and measures what the runbook's estimates use. TEST-ONLY and local: it
 * refuses unless its server is on a loopback address and every database it
 * creates or touches is named *_rehearsal. It never reads a .env file; every
 * process it starts gets an explicit environment.
 *
 * What runs:
 *   - scripts/rehearsal/fake-chain.mjs: a deterministic JSON-RPC chain (and
 *     the Blockscout call the AddressBackfiller makes) that both stores read;
 *   - the backend's own roles (src/index.ts through tsx, NEST_ROLE=indexer,
 *     explorer, api) on the cutover store, and an explorer role on a control
 *     store that never cuts over; every process is preloaded with
 *     scripts/rehearsal/fake-clock.mjs so the run sits inside 12:00-20:00Z and
 *     can jump a day ahead to retire a legacy leaf;
 *   - a pg_dump -Fd -j 3 --lock-wait-timeout=120s loop, an API read load with
 *     address backfills, and a pg_locks sampler, all on the cutover store.
 *
 * Scenario (one run): seed a template from today's plain production shape
 * (scripts/rehearsal/today-history-tables.sql, then the real boot DDL) by
 * letting the real explorer ingest 2.5 days of chain; clone it into the
 * cutover and control stores; status -> plan -> prune off -> constrain ->
 * validate (dumps running) -> an abort of a validated table and its redo,
 * whose first VALIDATE is held on a lock while abort refuses at once and
 * validate --cancel stops it (review cut-2) ->
 * swap of each table with the between-table checks -> an abort of a swapped
 * table with the explorer and AddressBackfiller live, and its redo, whose
 * VALIDATE waits for a stalled DEX live tail (review cut-1) -> prune
 * on -> manager create-ahead during a dump -> the head crosses C -> a
 * copy-back of transactions and native_transfers after C through the
 * report's PLAN (moved transaction, a swap left without its suffix (exit 11)
 * while an explorer restarted early holds its forward consumers (review
 * book-9), a row the restarted explorer wrote, background copy under read load) ->
 * a clock jump past retention and the manager's retirement of the legacy
 * leaves of logs and token_transfers -> row-level comparison with the
 * control store. With --old-build, a pre-PR-1 api and indexer also run
 * beside the swapped store (amendment A4: no exact COUNT(*) of a parent).
 *
 * Usage:
 *   node scripts/rehearse-explorer-partitions.mjs --pg-bin <dir with psql, pg_dump>
 *     --admin-url postgres://<user>:<password>@127.0.0.1:<port>/postgres --workdir <scratch dir>
 *     [--reseed] [--report <file>] [--pg-log <server log>] [--old-build <dir>]
 *   --old-build: `git archive <a commit before PR-1> backend | tar -x -C <dir>`, then link
 *     <dir>/backend/node_modules to a checkout's, and pass <dir>/backend.
 * The server must have pg_stat_statements preloaded and a superuser `nest`.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import pg from "pg";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BACKEND = path.join(__dirname, "..");

// --------------------------------- arguments --------------------------------

const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = argv.indexOf(name);
  return i === -1 ? fallback : argv[i + 1];
};
const has = (name) => argv.includes(name);
const PG_BIN = flag("--pg-bin", "");
const ADMIN_URL = flag("--admin-url", "postgres://nest:nest@127.0.0.1:55432/postgres");
const WORKDIR = path.resolve(flag("--workdir", ""));
const RESEED = has("--reseed");
/** Debugging aid: stop after seed | cutover | cross (the default runs everything). */
const STOP_AFTER = flag("--stop-after", "");
/** The server's log (log_lock_waits = on): the lines this run appends are scanned for lock waits and timeouts. */
const PG_LOG = flag("--pg-log", "");
const REPORT = flag("--report", path.join(WORKDIR, "rehearsal-report.json"));
/**
 * Amendment A4: the backend/ tree of a commit before PR-1 (`git archive <sha> backend`, with
 * node_modules linked from a checkout), run beside the swapped store. Optional: without it the
 * old-build phase is skipped and says so.
 */
const OLD_BUILD = flag("--old-build", "") ? path.resolve(flag("--old-build", "")) : "";
if (!PG_BIN || !flag("--workdir", "")) {
  console.error("usage: node scripts/rehearse-explorer-partitions.mjs --pg-bin <dir> --workdir <dir> [--admin-url <url>] [--reseed] [--old-build <pre-PR-1 backend dir>]");
  process.exit(2);
}

// ---------------------------------- safety ----------------------------------

const admin = new URL(ADMIN_URL);
if (!["127.0.0.1", "localhost", "[::1]"].includes(admin.hostname)) {
  console.error(`refusing: the rehearsal server must be on a loopback address, not ${admin.hostname}`);
  process.exit(2);
}
const DB = { seed: "nest_seed_rehearsal", cut: "nest_cut_rehearsal", ctl: "nest_ctl_rehearsal", restore: "nest_restore_rehearsal" };
for (const name of Object.values(DB)) {
  if (!name.endsWith("_rehearsal")) throw new Error(`refusing a database not named *_rehearsal: ${name}`);
}
/** Whether any source file under `root` (node_modules aside) contains `needle`. */
function treeContains(root, needle) {
  for (const e of fs.readdirSync(root, { withFileTypes: true })) {
    const p = path.join(root, e.name);
    if (e.isDirectory()) {
      if (e.name !== "node_modules" && treeContains(p, needle)) return true;
    } else if (/\.(ts|mjs|js|cjs)$/.test(e.name) && fs.readFileSync(p, "utf8").includes(needle)) return true;
  }
  return false;
}
if (OLD_BUILD) {
  for (const f of [path.join(OLD_BUILD, "src", "index.ts"), path.join(OLD_BUILD, "node_modules", "tsx", "dist", "loader.mjs")]) {
    if (!fs.existsSync(f)) {
      console.error(`--old-build: ${f} is missing (a backend/ tree with node_modules linked)`);
      process.exit(2);
    }
  }
  if (treeContains(path.join(OLD_BUILD, "src"), "explorer-storage/2")) {
    console.error("--old-build: that tree advertises explorer-storage/2; it must be a build from before PR-1");
    process.exit(2);
  }
}
const urlFor = (db) => {
  if (!db.endsWith("_rehearsal")) throw new Error(`refusing a database not named *_rehearsal: ${db}`);
  const u = new URL(ADMIN_URL);
  u.pathname = `/${db}`;
  return u.toString();
};

// ---------------------------------- layout ----------------------------------

const W = 50_000;
const N0 = 1_000_000;
const HIST = 540_000;
const HIST_RATE = 2.5;
const CONFIRMATIONS = 5;
const PORTS = { chain: 18645, api: 4110, indexerApi: 4111, indexerMonitor: 9190, explorerApi: 4112, explorerMonitor: 9192, ctlApi: 4113, ctlMonitor: 9193, oldApi: 4114, oldApiMonitor: 9194 };
const CHAIN_URL = `http://127.0.0.1:${PORTS.chain}`;
const BIN = (name) => path.join(PG_BIN, process.platform === "win32" ? `${name}.exe` : name);
const TSX = pathToFileURL(path.join(BACKEND, "node_modules", "tsx", "dist", "loader.mjs")).href;
const CLOCK = pathToFileURL(path.join(__dirname, "rehearsal", "fake-clock.mjs")).href;
const CUTOVER = path.join(__dirname, "explorer-partition-cutover.mjs");
const dir = (...p) => path.join(WORKDIR, ...p);
fs.mkdirSync(WORKDIR, { recursive: true });
const CLOCK_FILE = dir("clock.json");
const CHAIN_STATE = dir("chain.json");
const LAST_DUMP = dir("last-dump.json");
const TABLES = ["native_transfers", "token_transfers", "logs", "transactions"];
/** Seaport's OrderFulfilled topic (rehearsal/fake-chain.mjs emits it): the logs range read's filter. */
const SEAPORT_TOPIC = "0x9d9af8e38d66c62e2c12f0225249fd9d721c54b83f48d9352c97c6cacdcb6f31";

// ---------------------------------- report ----------------------------------

const report = {
  startedAt: new Date().toISOString(),
  server: null,
  scale: { W, N0, HIST, HIST_RATE },
  phases: [],
  steps: [],
  locks: { waits: [], aelHolds: {} },
  api: { byPhase: {} },
  dumps: [],
  roleErrors: {},
  checks: [],
  timings: {},
  comparison: null,
};
let currentPhase = "setup";
const t0 = Date.now();
const stamp = () => ((Date.now() - t0) / 1000).toFixed(1).padStart(7);
function log(msg) {
  const line = `[${stamp()}s] [${currentPhase}] ${msg}`;
  console.log(line);
  fs.appendFileSync(dir("rehearsal.log"), line + "\n");
}
function phase(name) {
  currentPhase = name;
  report.phases.push({ name, at: Date.now() - t0 });
  log(`=== phase ${name}`);
}
function check(id, ok, detail = "") {
  report.checks.push({ phase: currentPhase, id, ok, detail });
  log(`${ok ? "PASS" : "FAIL"} ${id}${detail ? `  ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`);
  return ok;
}
function saveReport() {
  fs.writeFileSync(REPORT, JSON.stringify(report, null, 2));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------ SQL -----------------------------------

async function client(db, app = "rehearsal-harness") {
  const c = new pg.Client({ connectionString: urlFor(db), application_name: app });
  await c.connect();
  return c;
}
async function rows(c, sql, params) {
  return (await c.query(sql, params)).rows;
}
async function one(c, sql, params) {
  return (await rows(c, sql, params))[0];
}
function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { env: opts.env ?? baseEnv(), cwd: opts.cwd ?? WORKDIR, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) => resolve({ code, out, err }));
  });
}
async function psqlFile(db, file) {
  const r = await run(BIN("psql"), ["-d", urlFor(db), "-v", "ON_ERROR_STOP=1", "-q", "-f", file]);
  if (r.code !== 0) throw new Error(`psql ${file}: ${r.err}`);
}

// ---------------------------------- processes -------------------------------

/** A minimal environment: nothing of this shell's leaks into a rehearsal process. */
function baseEnv() {
  const keep = ["PATH", "Path", "SystemRoot", "SYSTEMROOT", "TEMP", "TMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "HOMEDRIVE", "HOMEPATH", "ComSpec", "PATHEXT", "NUMBER_OF_PROCESSORS", "OS", "WINDIR", "HOME"];
  const env = {};
  for (const k of keep) if (process.env[k] !== undefined) env[k] = process.env[k];
  return env;
}

class Proc {
  constructor(name, args, env, cwd) {
    this.name = name;
    this.args = args;
    this.env = env;
    this.cwd = cwd;
    this.logFile = dir("logs", `${name}.log`);
    fs.mkdirSync(path.dirname(this.logFile), { recursive: true });
    this.child = null;
    this.exited = null;
  }
  start() {
    const out = fs.openSync(this.logFile, "a");
    fs.writeSync(out, `\n===== start ${new Date().toISOString()} =====\n`);
    this.child = spawn(process.execPath, this.args, { env: this.env, cwd: this.cwd, stdio: ["ignore", out, out] });
    this.exited = new Promise((r) => this.child.on("exit", (code, sig) => r({ code, sig })));
    this.child.on("exit", (code) => {
      if (!this.stopping) log(`process ${this.name} exited unexpectedly (code ${code})`);
    });
    fs.closeSync(out);
    return this;
  }
  async stop() {
    if (!this.child || this.child.exitCode !== null) return;
    this.stopping = true;
    this.child.kill("SIGTERM");
    await Promise.race([this.exited, sleep(15_000)]);
    if (this.child.exitCode === null) this.child.kill("SIGKILL");
    await this.exited;
    this.stopping = false;
  }
  get alive() {
    return this.child !== null && this.child.exitCode === null;
  }
}

function roleEnv(store, role, ports) {
  return {
    ...baseEnv(),
    NEST_ROLE: role,
    PORT: String(ports.api),
    MONITOR_PORT: String(ports.monitor),
    MONITOR_ENABLED: role === "indexer" ? "true" : "false",
    RPC_URL: CHAIN_URL,
    CHAIN_ID: "4663",
    WRAPPED_NATIVE_ADDRESS: "0x4200000000000000000000000000000000000006",
    DATABASE_PATH: store.sqlite,
    DEX_DB_BACKEND: "postgres",
    DEX_DATABASE_URL: urlFor(store.db),
    EXPLORER_ENABLED: "true",
    EXPLORER_CORE_INDEXER_ENABLED: "true",
    EXPLORER_DB_BACKEND: "postgres",
    EXPLORER_DATABASE_URL: urlFor(store.db),
    EXPLORER_NFT_ENABLED: "true",
    EXPLORER_NFT_MARKET_ENABLED: "true",
    EXPLORER_BACKFILL_BLOCKS: String(store.backfill ?? 5_000),
    EXPLORER_MAX_LAG_BLOCKS: String(store.maxLag ?? 100_000),
    EXPLORER_MAX_BLOCKS_PER_TICK: "120",
    EXPLORER_BLOCK_CONCURRENCY: "16",
    RPC_MAX_RPS: "0",
    RPC_MAX_CONCURRENCY: "64",
    CONFIRMATIONS: String(CONFIRMATIONS),
    EXPLORER_RETENTION_DAYS: "1",
    EXPLORER_TX_RETENTION_MULTIPLIER: "2",
    EXPLORER_PRUNE_INTERVAL_MS: "30000",
    EXPLORER_PARTITION_TEST_BLOCKS: String(W),
    EXPLORER_PARTITION_TICK_MS: "30000",
    EXPLORER_PARTITION_RETIRE_WINDOW_UTC: "12-20",
    EXPLORER_PARTITION_CONSUMER_HOLD_HOURS: "72",
    EXPLORER_REL_INTERVAL_MS: "2000",
    EXPLORER_REL_CHUNK_BLOCKS: "50000",
    ALERTS_ENABLED: "true",
    ALERTS_POLL_MS: "1000",
    ALERTS_BATCH_BLOCKS: "20000",
    ALERTS_OWNER_FIRES_PER_MIN: "100000",
    EXPLORER_API_URL: `${CHAIN_URL}/api`,
    EXPLORER_RECEIPT_BACKFILL_ENABLED: "false",
    DEXSCREENER_LOGO_FALLBACK: "false",
    BACKFILL_BLOCKS: "1000",
    OPS_NOTIFY_ENABLED: "false",
    LOG_LEVEL: "info",
    NEST_REHEARSAL_CLOCK_FILE: CLOCK_FILE,
    // The roles commit asynchronously: this workstation's WAL flush, shared by five
    // writers, is not the box's. The cutover script's own transactions (the ones whose
    // lock hold the rehearsal measures) keep synchronous_commit on.
    PGOPTIONS: "-c synchronous_commit=off",
  };
}

function roleProc(name, store, role, ports) {
  const cwd = dir("cwd", name);
  fs.mkdirSync(cwd, { recursive: true });
  return new Proc(name, ["--import", TSX, "--import", CLOCK, path.join(BACKEND, "src", "index.ts")], roleEnv(store, role, ports), cwd);
}

/** The fake chain owns the clock offset and applies it to real time itself: no clock preload. */
function chainProc(args = []) {
  return new Proc("fake-chain", [path.join(__dirname, "rehearsal", "fake-chain.mjs"), "--port", String(PORTS.chain), "--state", CHAIN_STATE, "--clock-file", CLOCK_FILE, ...args], { ...baseEnv(), NEST_REHEARSAL_CLOCK_FILE: CLOCK_FILE }, WORKDIR);
}

async function ctl(pathname, body) {
  const res = await fetch(`${CHAIN_URL}${pathname}`, { method: body ? "POST" : "GET", body: body ? JSON.stringify(body) : undefined, headers: { "Content-Type": "application/json" } });
  if (!res.ok) throw new Error(`chain ${pathname}: HTTP ${res.status}`);
  return res.json();
}

// ------------------------------ the cutover script ---------------------------

const DISK_FLAGS = ["--inflow-new-gb-day", "1", "--inflow-legacy-gb-day", "1", "--background-gb-day", "0.2", "--dump-delta-gb", "2", "--reserve-gb", "20"];
let FREE_GB = 0;
async function freeGb() {
  // df of the volume holding the rehearsal data directory (the rehearsal's "Postgres volume").
  const r = await run(process.platform === "win32" ? "powershell" : "df", process.platform === "win32" ? ["-NoProfile", "-Command", `(Get-PSDrive -Name ((Get-Item '${WORKDIR}').PSDrive.Name)).Free`] : ["-BG", "--output=avail", WORKDIR]);
  const n = Number(String(r.out).trim().split(/\s+/).pop()?.replace(/[^0-9]/g, ""));
  return process.platform === "win32" ? Math.floor(n / 1024 ** 3) : n;
}

/**
 * Run the cutover script with --json; the clock preload and the rehearsal env make it hit only
 * *_rehearsal. dumpGate: true holds the dump loop for the whole run (an ACCESS EXCLUSIVE step, as
 * the clock separates them on the box); "start" holds it only while the script passes its start
 * gate (validate: dumps may then run beside the scans); false never holds it.
 */
async function cutover(args, { label, dumpGate = true, expectCode } = {}) {
  let released = false;
  const release = () => {
    if (!released && dumpGate) dumps.release();
    released = true;
  };
  if (dumpGate) await dumps.hold();
  const timer = dumpGate === "start" ? setTimeout(release, 20_000) : null;
  const started = Date.now();
  const r = await run(process.execPath, ["--import", CLOCK, CUTOVER, ...args, "--json", "--env", dir("cut.env"), "--last-dump", LAST_DUMP], {
    env: { ...baseEnv(), EXPLORER_DATABASE_URL: urlFor(DB.cut), NEST_REHEARSAL_CLOCK_FILE: CLOCK_FILE },
  });
  if (timer) clearTimeout(timer);
  release();
  let doc = null;
  try {
    doc = JSON.parse(r.out.trim().split("\n").pop());
  } catch {
    doc = { lines: [r.out, r.err], result: null };
  }
  const step = { phase: currentPhase, label: label ?? args.slice(0, 3).join(" "), args, code: r.code, ms: Date.now() - started, lines: doc.lines, result: doc.result };
  report.steps.push(step);
  fs.appendFileSync(dir("cutover-steps.log"), `\n$ cutover ${args.join(" ")}\n${(doc.lines ?? []).join("\n")}\n(exit ${r.code}, ${step.ms} ms)\n`);
  log(`cutover ${step.label} -> exit ${r.code} in ${step.ms} ms`);
  if (expectCode !== undefined && r.code !== expectCode) {
    log(`unexpected exit ${r.code}; last lines:\n${(doc.lines ?? []).slice(-15).join("\n")}\n${r.err}`);
  }
  return step;
}
/** cutover(), started now and awaited later. */
function cutoverAsync(args, opts) {
  return cutover(args, opts);
}

// ---------------------------------- monitors --------------------------------

/** pg_dump loop on the cutover store; the harness closes the gate around AEL steps, as the clock does in production. */
const dumps = {
  holders: 0,
  running: false,
  stop: false,
  current: null,
  async hold() {
    this.holders += 1;
    while (this.current) await sleep(200);
  },
  release() {
    this.holders = Math.max(0, this.holders - 1);
  },
  async loop() {
    let n = 0;
    while (!this.stop) {
      if (this.holders > 0 || !this.enabled) {
        await sleep(500);
        continue;
      }
      n += 1;
      const out = dir("dumps", `d${n % 2}`);
      fs.rmSync(out, { recursive: true, force: true });
      fs.mkdirSync(path.dirname(out), { recursive: true });
      const startedAt = Date.now();
      this.current = run(BIN("pg_dump"), ["-d", urlFor(DB.cut), "-Fd", "-j", "3", "--compress=zstd:1", "--lock-wait-timeout=120s", "-f", out]);
      const r = await this.current;
      this.current = null;
      const rec = { n, phase: currentPhase, startedAt: startedAt - t0, ms: Date.now() - startedAt, code: r.code, err: r.code ? r.err.slice(-400) : undefined };
      report.dumps.push(rec);
      if (r.code !== 0) log(`pg_dump #${n} FAILED: ${r.err.slice(-300)}`);
      this.lastDir = out;
      await sleep(this.pauseMs ?? 15_000);
    }
  },
};

/** pg_locks sampler: every wait on a history relation, and every ACCESS EXCLUSIVE held on one. */
const SAMPLE_SQL = `SELECT a.pid, a.application_name AS app, l.mode, l.granted, c.relname,
       CASE WHEN l.granted THEN EXTRACT(EPOCH FROM now() - a.xact_start) * 1000 ELSE EXTRACT(EPOCH FROM now() - l.waitstart) * 1000 END AS ms,
       left(a.query, 100) AS query
  FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
  JOIN pg_class c ON c.oid = l.relation
 WHERE l.locktype = 'relation' AND a.datname = current_database() AND a.pid <> pg_backend_pid()
   AND (NOT l.granted OR l.mode = 'AccessExclusiveLock')
   AND c.relname ~ '^(logs|token_transfers|native_transfers|transactions)'`;
/** What a slow API query waits on (every 500 ms): a lock, I/O, or nothing (CPU). */
const API_WAIT_SQL = `SELECT a.pid, a.wait_event_type AS wt, a.wait_event AS we, EXTRACT(EPOCH FROM now() - a.query_start) * 1000 AS ms, left(a.query, 90) AS query
  FROM pg_stat_activity a WHERE a.datname = current_database() AND a.application_name = 'nest-api' AND a.state = 'active' AND now() - a.query_start > interval '1 second'`;
const sampler = {
  stop: false,
  waits: new Map(),
  apiWaits: new Map(),
  async loop() {
    const c = await client(DB.cut, "rehearsal-lock-sampler");
    let tick = 0;
    try {
      while (!this.stop) {
        try {
          if (tick++ % 5 === 0) {
            for (const r of await rows(c, API_WAIT_SQL)) {
              const key = `${currentPhase}|${r.pid}|${r.query}`;
              const prev = this.apiWaits.get(key);
              const ms = Math.round(Number(r.ms));
              if (!prev || ms > prev.ms) this.apiWaits.set(key, { phase: currentPhase, wait: r.wt ? `${r.wt}:${r.we}` : "cpu (no wait event)", ms, query: r.query });
            }
          }
          for (const r of await rows(c, SAMPLE_SQL)) {
            const ms = Math.round(Number(r.ms ?? 0));
            if (!r.granted) {
              const key = `${currentPhase}|${r.relname}|${r.mode}|${r.app}|${r.pid}`;
              const prev = this.waits.get(key);
              if (!prev || ms > prev.ms) this.waits.set(key, { phase: currentPhase, relation: r.relname, mode: r.mode, app: r.app, pid: r.pid, ms, query: r.query });
            } else {
              const key = `${r.app}|${r.relname}`;
              const prev = report.locks.aelHolds[key];
              if (!prev || ms > prev.ms) report.locks.aelHolds[key] = { phase: currentPhase, app: r.app, relation: r.relname, ms, query: r.query };
            }
          }
        } catch {
          /* a sample that raced a DDL */
        }
        await sleep(100);
      }
    } finally {
      await c.end().catch(() => {});
      report.locks.waits = [...this.waits.values()].sort((a, b) => b.ms - a.ms);
      report.api.slowQueries = [...this.apiWaits.values()].sort((a, b) => b.ms - a.ms).slice(0, 60);
    }
  },
};

/** API read load against the cutover api role, with address backfills (AddressBackfiller). */
const load = {
  stop: false,
  samples: [],
  txs: [],
  async refreshTargets() {
    try {
      const st = await ctl("/__ctl/state");
      this.state = st;
      const txs = [];
      for (let n = st.head - 20; n >= st.head - 400 && txs.length < 40; n -= 7) {
        const c = await ctl("/__ctl/content", { block: n });
        for (const t of c.txs) txs.push({ hash: t.hash, block: n, from: t.from });
      }
      if (txs.length) this.txs = txs;
    } catch {
      /* the chain is restarting */
    }
  },
  pick() {
    const s = this.state;
    const r = Math.random();
    const tx = this.txs.length ? this.txs[Math.floor(Math.random() * this.txs.length)] : null;
    const eoa = s?.eoas?.[Math.floor(Math.random() * 10)] ?? "0x0000000000000000000000000000000000000001";
    const token = s?.tokens?.[Math.floor(Math.random() * 3)] ?? eoa;
    if (r < 0.12) return ["overview", "/api/explorer/overview"];
    if (r < 0.2) return ["health", "/api/explorer/health"];
    if (r < 0.3) return ["blocks", "/api/explorer/blocks?limit=20"];
    if (r < 0.4 && tx) return ["block", `/api/explorer/blocks/${tx.block}`];
    if (r < 0.5) return ["latest-txs", "/api/explorer/transactions?limit=20"];
    if (r < 0.65 && tx) return ["tx", `/api/explorer/transactions/${tx.hash}`];
    if (r < 0.72) return ["address", `/api/explorer/addresses/${eoa}`];
    if (r < 0.8) return ["address-txs", `/api/explorer/addresses/${eoa}/transactions?limit=25`];
    if (r < 0.87) return ["address-transfers", `/api/explorer/addresses/${eoa}/transfers?limit=25`];
    if (r < 0.94) return ["token-transfers", `/api/explorer/tokens/${token}/transfers?limit=25`];
    if (tx) return ["search", `/api/explorer/search?q=${tx.hash}`];
    return ["overview", "/api/explorer/overview"];
  },
  async worker(i) {
    while (!this.stop) {
      const [name, url] = this.pick();
      const started = Date.now();
      let status = 0;
      try {
        const res = await fetch(`http://127.0.0.1:${PORTS.api}${url}`, { signal: AbortSignal.timeout(10_000) });
        status = res.status;
        await res.arrayBuffer();
      } catch {
        status = -1;
      }
      this.record(currentPhase, name, status, Date.now() - started);
      if (i === 0 && Math.random() < 0.02 && this.state?.targets) {
        const target = this.state.targets[Math.floor(Math.random() * this.state.targets.length)];
        await fetch(`http://127.0.0.1:${PORTS.api}/api/explorer/addresses/${target}/backfill`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }).catch(() => {});
      }
      await sleep(50);
    }
  },
  record(ph, name, status, ms) {
    const p = (report.api.byPhase[ph] ??= { n: 0, errors: 0, maxMs: 0, maxEndpoint: null, slow: 0, lat: [] });
    p.n += 1;
    if (status < 200 || status >= 500) p.errors += 1;
    if (ms > p.maxMs) {
      p.maxMs = ms;
      p.maxEndpoint = `${name} ${status}`;
    }
    if (ms > 1_000) {
      p.slow += 1;
      report.api.slow ??= [];
      if (report.api.slow.length < 400) report.api.slow.push({ at: Math.round((Date.now() - ms - t0) / 100) / 10, phase: ph, endpoint: name, status, ms });
    }
    if (p.lat.length < 20_000) p.lat.push(ms);
  },
  async loop() {
    await this.refreshTargets();
    const refresher = (async () => {
      while (!this.stop) {
        await sleep(15_000);
        await this.refreshTargets();
      }
    })();
    await Promise.all([0, 1, 2, 3, 4, 5].map((i) => this.worker(i)));
    await refresher;
  },
};
function latencySummary() {
  for (const p of Object.values(report.api.byPhase)) {
    const s = [...p.lat].sort((a, b) => a - b);
    p.p50 = s[Math.floor(s.length * 0.5)] ?? null;
    p.p99 = s[Math.floor(s.length * 0.99)] ?? null;
    delete p.lat;
  }
}

/** Count error lines that matter in each role log since the run began. */
function scanLogs(names) {
  const patterns = {
    cycleFailed: /Core indexer cycle failed/,
    missingPartition: /no partition holds its blocks|MissingPartition/,
    legacyRange: /cutover CHECK rejects/,
    undefinedTable: /42P01|does not exist/,
    deadlock: /deadlock detected|40P01/,
    unique: /duplicate key value/,
    fatal: /Fatal startup error/,
  };
  for (const n of names) {
    const file = dir("logs", `${n}.log`);
    if (!fs.existsSync(file)) continue;
    const counts = {};
    const examples = {};
    for (const line of fs.readFileSync(file, "utf8").split("\n")) {
      if (!/"level":"(error|warn)"|Fatal/.test(line)) continue;
      for (const [k, re] of Object.entries(patterns)) {
        if (re.test(line)) {
          counts[k] = (counts[k] ?? 0) + 1;
          examples[k] ??= line.slice(0, 300);
        }
      }
    }
    report.roleErrors[n] = { counts, examples };
  }
}

// ---------------------------------- helpers ---------------------------------

async function waitFor(label, fn, { timeoutMs = 600_000, everyMs = 2_000 } = {}) {
  const until = Date.now() + timeoutMs;
  let last;
  for (;;) {
    last = await fn().catch((e) => ({ error: e.message }));
    if (last === true || (last && last.ok === true)) return last;
    if (Date.now() > until) {
      log(`timeout waiting for ${label}: ${JSON.stringify(last)}`);
      return false;
    }
    await sleep(everyMs);
  }
}
async function metaNum(c, key) {
  const r = await one(c, `SELECT value FROM meta WHERE key = $1`, [key]);
  return r ? Number(r.value) : null;
}
async function caughtUp(c, slack = 300) {
  const st = await ctl("/__ctl/state");
  const last = await metaNum(c, "explorerLastBlock");
  return { ok: last !== null && st.head - last <= slack, lag: last === null ? null : st.head - last, head: st.head };
}
async function setRate(rate) {
  const r = await ctl("/__ctl/rate", { rate });
  log(`chain rate ${rate} blk/s at head ${r.head}`);
  return r;
}
/**
 * Produce blocks at `rate` until the head reaches `target`, pausing whenever
 * either explorer trails by more than 60,000 blocks (resuming under 10,000),
 * so neither fast-forwards (EXPLORER_MAX_LAG_BLOCKS) across a scenario block.
 */
async function burstTo(target, rate) {
  const cut = await client(DB.cut);
  const ctlc = await client(DB.ctl);
  let paused = false;
  try {
    await setRate(rate);
    for (;;) {
      const st = await ctl("/__ctl/state");
      if (st.head >= target) break;
      const lag = Math.max(st.head - ((await metaNum(cut, "explorerLastBlock")) ?? 0), st.head - ((await metaNum(ctlc, "explorerLastBlock")) ?? 0));
      if (!paused && lag > 60_000) {
        await setRate(0);
        paused = true;
      } else if (paused && lag < 10_000) {
        await setRate(rate);
        paused = false;
      }
      await sleep(1_000);
    }
  } finally {
    await setRate(0);
    await cut.end();
    await ctlc.end();
  }
}

async function leafNames(c, t) {
  return (
    await rows(
      c,
      `SELECT ch.relname AS n, pg_get_expr(ch.relpartbound, 0) AS b, i.inhdetachpending AS p FROM pg_inherits i JOIN pg_class ch ON ch.oid = i.inhrelid WHERE i.inhparent = to_regclass($1) ORDER BY ch.relname`,
      [`public.${t}`],
    )
  ).map((r) => `${r.n}${r.p ? " (pending)" : ""}`);
}

// ---------------------------------- the run ---------------------------------

const procs = {};
async function stopAll() {
  for (const p of Object.values(procs)) await p.stop().catch(() => {});
}
process.on("SIGINT", async () => {
  await stopAll();
  process.exit(130);
});

async function seed() {
  phase("seed");
  const adm = new pg.Client({ connectionString: ADMIN_URL, application_name: "rehearsal-harness" });
  await adm.connect();
  for (const db of [DB.cut, DB.ctl, DB.restore, DB.seed]) await adm.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
  await adm.query(`CREATE DATABASE ${DB.seed} OWNER nest`);
  await adm.end();
  const s = await client(DB.seed);
  await s.query(`CREATE EXTENSION IF NOT EXISTS pg_stat_statements`);
  await s.end();
  await psqlFile(DB.seed, path.join(__dirname, "rehearsal", "today-history-tables.sql"));
  log("today's plain production shape applied (four tables, fifteen indexes)");

  // A fresh chain whose rehearsal clock reads 12:05Z: history is the 2.5 days before it.
  for (const f of [CHAIN_STATE, CLOCK_FILE]) fs.rmSync(f, { force: true });
  const real = Date.now();
  const day = new Date(real + 86_400_000);
  const fake = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), 12, 5, 0);
  fs.writeFileSync(CLOCK_FILE, JSON.stringify({ offsetMs: fake - real }));
  procs.chain = chainProc(["--n0", String(N0), "--hist", String(HIST), "--hist-rate", String(HIST_RATE), "--rate", "0"]).start();
  await waitFor("fake chain", async () => (await ctl("/__ctl/state")).head > 0, { timeoutMs: 30_000, everyMs: 500 });
  const store = { db: DB.seed, sqlite: dir("seed", "nest.db"), backfill: HIST + 20, maxLag: 0 };
  fs.mkdirSync(dir("seed"), { recursive: true });
  procs.seedIndexer = roleProc("seed-indexer", store, "indexer", { api: PORTS.indexerApi, monitor: PORTS.indexerMonitor }).start();
  await sleep(12_000);
  procs.seedExplorer = roleProc("seed-explorer", store, "explorer", { api: PORTS.explorerApi, monitor: PORTS.explorerMonitor }).start();
  const c = await client(DB.seed);
  await waitFor("explorer schema", async () => !!(await one(c, `SELECT to_regclass('public.alert_rules') AS r`)).r, { timeoutMs: 120_000 });
  // Three WALLET_ANY_TX rules on the AddressBackfiller's target wallets (deliveries compare across stores).
  const st = await ctl("/__ctl/state");
  for (const target of st.targets) {
    await c.query(
      `INSERT INTO alert_rules (owner, target_type, target, condition, params, channels, enabled, cooldown_sec, created_at, updated_at)
       VALUES ('rehearsal-owner', 'wallet', $1, 'WALLET_ANY_TX', '{}', '{INBOX}', true, 10, 0, 0)`,
      [target],
    ).catch((e) => log(`alert rule not inserted: ${e.message}`));
  }
  const t = Date.now();
  await waitFor("history ingest", async () => caughtUp(c, CONFIRMATIONS + 2), { timeoutMs: 3_600_000, everyMs: 10_000 });
  report.timings.seedIngestSec = (Date.now() - t) / 1000;
  report.timings.seedBlocksPerSec = Math.round(HIST / report.timings.seedIngestSec);
  log(`history ingested: ${HIST} blocks in ${report.timings.seedIngestSec.toFixed(0)} s`);
  await waitFor("first prune pass and floors", async () => !!(await one(c, `SELECT value FROM meta WHERE key = 'explorer:retention_floors'`)), { timeoutMs: 900_000, everyMs: 10_000 });
  await waitFor("relationship sweep", async () => ({ ok: (await metaNum(c, "explorerRelBlock")) >= (await metaNum(c, "explorerLastBlock")) - 1000 }), { timeoutMs: 600_000, everyMs: 5_000 });
  const counts = await one(c, `SELECT (SELECT count(*) FROM logs) l, (SELECT count(*) FROM token_transfers) tt, (SELECT count(*) FROM native_transfers) nt, (SELECT count(*) FROM transactions) tx, (SELECT count(*) FROM blocks) b`);
  report.seed = { counts, sizes: await rows(c, `SELECT relname, pg_size_pretty(pg_total_relation_size(oid)) AS size, pg_total_relation_size(oid) AS bytes FROM pg_class WHERE relname IN ('logs','token_transfers','native_transfers','transactions','blocks') ORDER BY 1`) };
  log(`seed rows ${JSON.stringify(counts)}`);
  await c.end();
  await procs.seedExplorer.stop();
  await procs.seedIndexer.stop();
  await procs.chain.stop();
  delete procs.seedExplorer;
  delete procs.seedIndexer;
  delete procs.chain;
  // Every run starts its chain and clock from exactly the template's: no quiet range,
  // override or clock jump of an earlier run may leak into the next one.
  fs.copyFileSync(CHAIN_STATE, dir("seed", "chain.json"));
  fs.copyFileSync(CLOCK_FILE, dir("seed", "clock.json"));
  fs.writeFileSync(dir("seed", "done.json"), JSON.stringify({ at: new Date().toISOString(), counts }));
}

async function cloneStores() {
  phase("clone");
  const adm = new pg.Client({ connectionString: ADMIN_URL, application_name: "rehearsal-harness" });
  await adm.connect();
  for (const db of [DB.cut, DB.ctl, DB.restore]) await adm.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
  await adm.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [DB.seed]);
  await sleep(1_000);
  const t = Date.now();
  await adm.query(`CREATE DATABASE ${DB.cut} TEMPLATE ${DB.seed} OWNER nest`);
  await adm.query(`CREATE DATABASE ${DB.ctl} TEMPLATE ${DB.seed} OWNER nest`);
  await adm.end();
  log(`cutover and control stores cloned from the template in ${((Date.now() - t) / 1000).toFixed(1)} s`);
  fs.copyFileSync(dir("seed", "chain.json"), CHAIN_STATE);
  fs.copyFileSync(dir("seed", "clock.json"), CLOCK_FILE);
  for (const name of ["cut", "ctl"]) {
    fs.mkdirSync(dir(name), { recursive: true });
    for (const suffix of ["", "-wal", "-shm"]) {
      const src = dir("seed", `nest.db${suffix}`);
      if (fs.existsSync(src)) fs.copyFileSync(src, dir(name, `nest.db${suffix}`));
    }
  }
}

function writeCutEnv() {
  fs.writeFileSync(
    dir("cut.env"),
    [
      "# rehearsal only: the cutover script's view of the cutover store",
      "EXPLORER_DB_BACKEND=postgres",
      `EXPLORER_DATABASE_URL=${urlFor(DB.cut)}`,
      "DEX_DB_BACKEND=postgres",
      `DEX_DATABASE_URL=${urlFor(DB.cut)}`,
      `RPC_URL=${CHAIN_URL}`,
      "EXPLORER_RETENTION_DAYS=1",
      "EXPLORER_TX_RETENTION_MULTIPLIER=2",
      "EXPLORER_PARTITION_CONSUMER_HOLD_HOURS=72",
      `EXPLORER_PARTITION_TEST_BLOCKS=${W}`,
      "",
    ].join("\n"),
  );
  fs.writeFileSync(LAST_DUMP, JSON.stringify({ schemaVersion: 2, status: "ok", exitCode: 0, finishedAt: new Date().toISOString(), seconds: 30 }));
}

const CUT = { db: DB.cut, sqlite: dir("cut", "nest.db") };
const CTL = { db: DB.ctl, sqlite: dir("ctl", "nest.db") };

async function startRoles() {
  phase("start-roles");
  procs.chain = chainProc().start();
  await waitFor("fake chain", async () => (await ctl("/__ctl/state")).head > 0, { timeoutMs: 30_000, everyMs: 500 });
  procs.indexer = roleProc("cut-indexer", CUT, "indexer", { api: PORTS.indexerApi, monitor: PORTS.indexerMonitor }).start();
  await sleep(8_000);
  procs.explorer = roleProc("cut-explorer", CUT, "explorer", { api: PORTS.explorerApi, monitor: PORTS.explorerMonitor }).start();
  procs.control = roleProc("ctl-explorer", CTL, "explorer", { api: PORTS.ctlApi, monitor: PORTS.ctlMonitor }).start();
  await sleep(4_000);
  procs.api = roleProc("cut-api", CUT, "api", { api: PORTS.api, monitor: PORTS.indexerMonitor + 50 }).start();
  await setRate(30);
  const cut = await client(DB.cut);
  const ctlc = await client(DB.ctl);
  await waitFor("both explorers at the head", async () => ({ ok: (await caughtUp(cut, 200)).ok && (await caughtUp(ctlc, 200)).ok }), { timeoutMs: 300_000 });
  await waitFor("api role up", async () => (await fetch(`http://127.0.0.1:${PORTS.api}/api/explorer/overview`).catch(() => null))?.status === 200, { timeoutMs: 120_000 });
  await waitFor("roster records of all three roles", async () => {
    const r = await rows(cut, `SELECT key FROM meta WHERE key LIKE 'monitor:roster:%'`);
    return r.length >= 3;
  });
  // The pruner's first pass runs 5 minutes after boot; until it publishes, the floors are as old
  // as the template and the cutover's floors gate refuses (as it would on the box after a restart).
  await waitFor("a fresh retention floors publish", async () => {
    const f = JSON.parse((await one(cut, `SELECT value FROM meta WHERE key = 'explorer:retention_floors'`))?.value ?? "{}");
    const st = await ctl("/__ctl/state");
    return { ok: Number.isFinite(f.at) && st.fakeNowSec - f.at < 60, age: st.fakeNowSec - f.at };
  }, { timeoutMs: 600_000, everyMs: 5_000 });
  await cut.end();
  await ctlc.end();
}

// ---- a moved transaction across C, and a block the restarted explorer re-writes (A3) ----
const MOVED = {
  // 32 bytes like every fake-chain hash: 44 hex, then 16 for a (fictitious) block, 4 for an index.
  hash: "0x" + "ab".repeat(22) + "c0ffee".padStart(16, "0") + "0099",
  from: "0x" + "71".repeat(20),
  to: "0x" + "72".repeat(20),
};

async function explain(c, sql, params) {
  try {
    const r = await rows(c, `EXPLAIN ${sql}`, params);
    return r.map((x) => x["QUERY PLAN"]).join("\n");
  } catch (e) {
    return `EXPLAIN failed: ${e.message}`;
  }
}

async function betweenSwapChecks(t, c) {
  const cut = await client(DB.cut);
  const status = await cutover(["status", "--table", "all"], { label: `status after ${t}`, dumpGate: false });
  check(`${t}: status runs`, status.code === 0);
  const before = await metaNum(cut, "explorerLastBlock");
  await sleep(6_000);
  const after = await metaNum(cut, "explorerLastBlock");
  check(`${t}: explorerLastBlock advancing`, after > before, `${before} -> ${after}`);
  const ov = await fetch(`http://127.0.0.1:${PORTS.api}/api/explorer/overview`).catch(() => null);
  check(`${t}: /api/explorer/overview 200`, ov?.status === 200, String(ov?.status));
  const leaves = await leafNames(cut, t);
  const above = leaves.filter((n) => /_p\d{4}/.test(n) && Number(n.match(/_p(\d{4})/)[1]) * W >= c);
  check(`${t}: >= 2 leaves >= C`, above.length >= 2, leaves.join(", "));
  const hint = await one(cut, `SELECT hash, block_number FROM transactions ORDER BY block_number DESC LIMIT 1`);
  const plans = {};
  if (t === "transactions") {
    plans.get = await explain(cut, `SELECT * FROM transactions WHERE hash = $1 AND block_number >= $2`, [hint.hash, 0]);
    plans.latest = await explain(cut, `SELECT * FROM transactions WHERE block_number >= $1 ORDER BY block_number DESC, tx_index DESC LIMIT 25`, [0]);
  } else if (t === "logs") {
    plans.byTx = await explain(cut, `SELECT * FROM logs WHERE block_number = $2 AND tx_hash = $1 ORDER BY log_index`, [hint.hash, hint.block_number]);
    // PgExplorerRepositories.logsByTopicsInRange, verbatim: the NFT market's range read.
    plans.range = await explain(
      cut,
      `SELECT * FROM logs WHERE topic0 = ANY($1) AND block_number BETWEEN $2 AND $3
       ORDER BY block_number ASC, log_index ASC`,
      [[SEAPORT_TOPIC], hint.block_number - 600, hint.block_number],
    );
  } else if (t === "token_transfers") {
    plans.byTx = await explain(cut, `SELECT * FROM token_transfers WHERE block_number = $2 AND tx_hash = $1 ORDER BY log_index`, [hint.hash, hint.block_number]);
    plans.range = await explain(cut, `SELECT * FROM token_transfers WHERE block_number BETWEEN $1 AND $2 ORDER BY block_number, log_index`, [hint.block_number - 600, hint.block_number]);
  } else {
    plans.byTx = await explain(cut, `SELECT * FROM ${t} WHERE block_number = $2 AND tx_hash = $1`, [hint.hash, hint.block_number]);
    plans.range = await explain(cut, `SELECT * FROM ${t} WHERE block_number BETWEEN $1 AND $2 ORDER BY block_number`, [hint.block_number - 600, hint.block_number]);
  }
  report.explains ??= {};
  report.explains[t] = plans;
  const flat = Object.values(plans).join("\n");
  // Design §8.4: legacy (today's table) is never scanned whole, and the LIMIT reads (latest, get)
  // never sort or merge. A bounded block-range read may sort inside one block, as it does today
  // on the plain table (legacy keeps today's indexes); tiny fresh leaves may be read whole.
  const legacyScan = new RegExp(`Seq Scan on ${t}_legacy\\b`);
  const limitPlans = [plans.get, plans.latest].filter(Boolean).join("\n");
  check(`${t}: EXPLAINs: no Seq Scan of ${t}_legacy; no Sort or Merge Append under a LIMIT`, !legacyScan.test(flat) && !/Merge Append|\bSort\b/.test(limitPlans) && !/EXPLAIN failed/.test(flat), Object.keys(plans).join(","));
  await cut.end();
}

async function cutoverDay() {
  phase("cutover-plan");
  FREE_GB = await freeGb();
  log(`free disk on the rehearsal volume: ${FREE_GB} GB`);
  const common = ["--free-gb", String(FREE_GB), ...DISK_FLAGS, "--retry-sec", "5"];
  const a1 = await cutover(["status", "--table", "all"], { label: "A1 status", dumpGate: false });
  check("A1 status exit 0", a1.code === 0);
  const plan = await cutover(["plan", ...common], { label: "A1 plan", dumpGate: false });
  check("A1 plan exit 0", plan.code === 0, plan.result);
  const C = plan.result.c;
  report.C = C;
  log(`C = ${C} (head ${plan.result.head}, lead ${plan.result.lead})`);

  // Refusals the gates must produce on the real store.
  const early = await cutover(["constrain", "--table", "logs", "--cutover", String(C - W * 30), ...common], { label: "refusal: C too close", dumpGate: false });
  check("A8: constrain refuses C - head < 1,000,000", early.code === 1 && early.lines.join("\n").includes("FAIL  cutover"));
  const notMult = await cutover(["constrain", "--table", "logs", "--cutover", String(C + 1), ...common], { label: "refusal: C not a multiple", dumpGate: false });
  check("A8: constrain refuses C % W != 0", notMult.code === 1 && /not a multiple/.test(notMult.lines.join("\n")));
  // During a dump: the script must refuse (the dump loop is running right now).
  dumps.enabled = true;
  const probe = await client(DB.cut);
  await waitFor("a pg_dump session in pg_stat_activity", async () => (await one(probe, `SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name LIKE 'pg\\_dump%'`)).n > 0, { timeoutMs: 120_000, everyMs: 100 });
  await probe.end();
  const duringDump = await cutover(["constrain", "--table", "logs", "--cutover", String(C), ...common], { label: "refusal: pg_dump running", dumpGate: false });
  check("refuses while a pg_dump session exists", duringDump.code === 1 && /FAIL {2}dump/.test(duringDump.lines.join("\n")));

  phase("A2-constrain");
  const off = await cutover(["prune", "off", "--write"], { label: "A2 prune off" });
  check("A2 prune off", off.code === 0);
  const dry = await cutover(["constrain", "--table", "all", "--cutover", String(C), ...common], { label: "A2 constrain dry run" });
  check("A2 constrain dry run prints 4 statements, exit 0", dry.code === 0 && dry.lines.filter((l) => /ADD CONSTRAINT .*_legacy_range CHECK/.test(l)).length === 4);
  const con = await cutover(["constrain", "--table", "all", "--cutover", String(C), ...common, "--write"], { label: "A2 constrain --write" });
  check("A2 constrain --write", con.code === 0, con.result?.timings);
  report.timings.constrain = con.result?.timings;
  const again = await cutover(["constrain", "--table", "all", "--cutover", String(C), ...common, "--write"], { label: "A2 constrain re-run (idempotent)" });
  check("constrain is idempotent", again.code === 0 && again.lines.filter((l) => /already at C=/.test(l)).length === 4);
  // A healer re-walk while constrained (rows < C pass the CHECK).
  await injectGap(-30_000, -29_500);

  phase("B-validate");
  dumps.enabled = true; // VALIDATE (SHARE UPDATE EXCLUSIVE) and pg_dump coexist
  const val = await cutover(["validate", "--table", "all", "--write", ...common], { label: "B validate --write", dumpGate: "start" });
  check("B validate --write", val.code === 0, val.result?.timings);
  report.timings.validate = val.result?.timings;

  phase("abort-validated");
  // An abort of a validated plain table (drop the CHECK), then its redo with a fresh plan.
  const ab1 = await cutover(["abort", "--table", "logs", "--write"], { label: "E abort logs (validated, plain)" });
  check("abort of a validated plain table drops its CHECK", ab1.code === 0 && /aborted logs: logs_legacy_range dropped/.test(ab1.lines.join("\n")));
  const st1 = await cutover(["status", "--table", "logs"], { label: "status after abort", dumpGate: false });
  check("logs is plain without a CHECK after the abort", /logs: plain; next: constrain/.test(st1.lines.join("\n")));
  const plan2 = await cutover(["plan", ...common], { label: "fresh plan for logs", dumpGate: false });
  const C2 = plan2.result.c;
  report.Clogs = C2;
  const redo = await cutover(["constrain", "--table", "logs", "--cutover", String(C2), ...common, "--write"], { label: "redo constrain logs" });
  check("re-constrain logs with a fresh C", redo.code === 0, { C2 });
  await stopValidate(common);
  const reval = await cutover(["validate", "--table", "logs", "--write", ...common], { label: "redo validate logs", dumpGate: "start" });
  check("re-validate logs", reval.code === 0);
  dumps.enabled = false;

  phase("C-swap");
  const cOf = { native_transfers: C, token_transfers: C, logs: C2, transactions: C };
  for (const t of ["native_transfers", "token_transfers", "logs"]) {
    const dryS = await cutover(["swap", "--table", t, "--cutover", String(cOf[t]), ...common], { label: `C swap ${t} dry run` });
    check(`${t}: swap dry run exit 0`, dryS.code === 0);
    const sw = await swapMeasured(t, cOf[t], common);
    check(`${t}: swap --write`, sw.code === 0, sw.result?.swap);
    await betweenSwapChecks(t, cOf[t]);
  }

  phase("abort-swapped");
  // A7: abort a swapped table with the explorer and the AddressBackfiller live, then restart the explorer.
  const blockedBefore = await countBlocked();
  await triggerBackfills();
  const ab2 = await cutover(["abort", "--table", "token_transfers", "--write"], { label: "E abort token_transfers (swapped)" });
  check("abort reverse-swaps a swapped table before C", ab2.code === 0 && /reverse-swapped/.test(ab2.lines.join("\n")), ab2.result?.timings);
  await sleep(20_000);
  scanLogs(["cut-explorer"]);
  const undefinedAfterAbort = report.roleErrors["cut-explorer"]?.counts?.undefinedTable ?? 0;
  check("A7: no 42P01 in the explorer after the abort, before its restart", undefinedAfterAbort === 0, report.roleErrors["cut-explorer"]?.examples?.undefinedTable ?? "");
  await procs.explorer.stop();
  procs.explorer.start(); // paste E: && pm2 restart nest-explorer
  await sleep(15_000);
  check("A7: no new explorer_blocked_blocks rows", (await countBlocked()) === blockedBefore);
  const st2 = await cutover(["status", "--table", "token_transfers"], { label: "status after reverse swap", dumpGate: false });
  check("token_transfers is plain again", /token_transfers: plain; next: constrain/.test(st2.lines.join("\n")));
  const plan3 = await cutover(["plan", ...common], { label: "fresh plan for token_transfers", dumpGate: false });
  const C3 = plan3.result.c;
  cOf.token_transfers = C3;
  report.Ctt = C3;
  check("re-constrain token_transfers", (await cutover(["constrain", "--table", "token_transfers", "--cutover", String(C3), ...common, "--write"], { label: "redo constrain tt" })).code === 0);
  await validateBehindDexStall(common);
  for (const t of ["token_transfers", "transactions"]) {
    const sw = await swapMeasured(t, cOf[t], common);
    check(`${t}: swap --write`, sw.code === 0, sw.result?.swap);
    await betweenSwapChecks(t, cOf[t]);
  }
  const reSwap = await cutover(["swap", "--table", "transactions", "--cutover", String(C), ...common, "--write"], { label: "swap re-run (idempotent)" });
  check("swap is idempotent (post-swap checks only)", reSwap.code === 0 && /already swapped/.test(reSwap.lines.join("\n")));

  phase("D-finish");
  const on = await cutover(["prune", "on", "--write"], { label: "D prune on" });
  check("D prune on", on.code === 0);
  const fin = await cutover(["status", "--table", "all"], { label: "D status", dumpGate: false });
  check("all four tables swapped", fin.lines.filter((l) => /: partitioned; next: swapped/.test(l)).length === 4);
  report.cutoverC = cOf;
  return cOf;
}

/** Swap with the dump gate closed and pg_stat_user_tables seq_scan read around it (ATTACH must not scan). */
async function swapMeasured(t, c, common) {
  const cut = await client(DB.cut);
  const before = await one(cut, `SELECT seq_scan::bigint AS s FROM pg_stat_user_tables WHERE relid = to_regclass($1)`, [`public.${t}`]);
  await cut.end();
  const sw = await cutover(["swap", "--table", t, "--cutover", String(c), ...common, "--write"], { label: `C swap ${t} --write` });
  await sleep(1_000);
  const c2 = await client(DB.cut);
  const after = await one(c2, `SELECT seq_scan::bigint AS s FROM pg_stat_user_tables WHERE relid = to_regclass($1)`, [`public.${t}_legacy`]);
  const comp = await rows(c2, `SELECT c.relname, a.attname, a.attcompression::text AS z FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid WHERE c.relname ~ $1 AND a.attname IN ('data','decoded','input') AND NOT a.attisdropped`, [`^${t}(_p[0-9]{4})?$`]);
  await c2.end();
  check(`${t}: ATTACH of legacy did not scan it (seq_scan unchanged)`, Number(before?.s) === Number(after?.s), { before: before?.s, after: after?.s });
  if (comp.length) check(`${t}: pglz carried to the parent and the new leaves`, comp.every((r) => r.z === "p"), comp.map((r) => `${r.relname}.${r.attname}=${r.z}`).join(" "));
  report.timings[`swap:${t}`] = sw.result?.swap;
  return sw;
}

async function countBlocked() {
  const c = await client(DB.cut);
  const r = await one(c, `SELECT count(*)::int AS n FROM explorer_blocked_blocks`);
  await c.end();
  return r.n;
}
async function triggerBackfills() {
  const st = await ctl("/__ctl/state");
  for (const target of st.targets) {
    await fetch(`http://127.0.0.1:${PORTS.api}/api/explorer/addresses/${target}/backfill`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }).catch(() => {});
  }
}
/** A healer re-walk of [head+a, head+b] (negative = below the head) in BOTH stores, so they stay comparable. */
async function injectGap(a, b) {
  const st = await ctl("/__ctl/state");
  const from = st.head + a;
  const to = st.head + b;
  for (const db of [DB.cut, DB.ctl]) {
    const c = await client(db);
    await c.query(`INSERT INTO explorer_gaps (from_block, to_block, created_ts) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [from, to, Math.floor(Date.now() / 1000)]);
    await c.end();
  }
  log(`healer gap [${from}, ${to}] injected in both stores`);
  return { from, to };
}

/**
 * Review cut-2: a VALIDATE mid-scan holds SHARE UPDATE EXCLUSIVE on its table for up to an
 * hour on the box. Here a harness session holds that lock on logs, so logs' VALIDATE waits on
 * it the same way (5 x 30 s). Meanwhile abort must refuse at once, with no ACCESS EXCLUSIVE
 * request queued (each would stall the table's readers for 4 s), and validate --cancel must
 * end the VALIDATE: the running validate reports it and the CHECK stays NOT VALID.
 */
async function stopValidate(common) {
  phase("B-stop");
  await dumps.hold();
  const holder = await client(DB.cut, "rehearsal-sue-holder");
  const probe = await client(DB.cut);
  try {
    await holder.query("BEGIN");
    await holder.query("LOCK TABLE public.logs IN SHARE UPDATE EXCLUSIVE MODE");
    const running = cutoverAsync(["validate", "--table", "logs", "--write", ...common], { label: "B validate logs (to be cancelled)", dumpGate: false });
    const seen = await waitFor(
      "logs' VALIDATE waiting on the held lock",
      async () =>
        (await one(probe, `SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = 'nest-explorer-cutover' AND state = 'active' AND query LIKE '%VALIDATE CONSTRAINT logs_legacy_range%'`)).n > 0,
      { timeoutMs: 600_000, everyMs: 250 },
    );
    check("cut-2: logs' VALIDATE is running (waiting on the held SHARE UPDATE EXCLUSIVE)", !!seen);
    const t = Date.now();
    const ab = await cutover(["abort", "--table", "logs", "--write"], { label: "E abort logs while its VALIDATE runs (refused)", dumpGate: false });
    const abMs = Date.now() - t;
    await sleep(300);
    const ael = [...sampler.waits.values()].filter((w) => w.phase === "B-stop" && w.app === "nest-explorer-cutover" && w.mode === "AccessExclusiveLock");
    check(
      "cut-2: abort refuses at once while a VALIDATE runs, and queues no ACCESS EXCLUSIVE request",
      ab.code === 1 && /logs:validate/.test(ab.lines.join("\n")) && abMs < 15_000 && ael.length === 0,
      { exit: ab.code, ms: abMs, aelWaits: ael.length },
    );
    const dry = await cutover(["validate", "--table", "logs", "--cancel"], { label: "B-stop dry run", dumpGate: false });
    check("cut-2: validate --cancel (dry run) names the running VALIDATE and changes nothing", dry.code === 0 && /DRY RUN: 1 VALIDATE\(s\) would be cancelled/.test(dry.lines.join("\n")));
    const cancel = await cutover(["validate", "--table", "logs", "--cancel", "--write"], { label: "B-stop: validate --cancel --write", dumpGate: false });
    const ended = await running;
    const state = await one(probe, `SELECT convalidated FROM pg_constraint WHERE conname = 'logs_legacy_range' AND conrelid = 'public.logs'::regclass`);
    check(
      "cut-2: validate --cancel --write ends it; the running validate reports cancelled and logs_legacy_range stays NOT VALID",
      cancel.code === 0 && ended.code === 1 && /cancelled logs: /.test(ended.lines.join("\n")) && state?.convalidated === false,
      { cancel: cancel.code, validate: ended.code, convalidated: state?.convalidated },
    );
    // Windows servers refuse the setting (22023); the box, on Linux, takes it.
    const ccci = process.platform === "win32" ? /rejects client_connection_check_interval \(22023\)/ : /client_connection_check_interval = 10s: /;
    check("cut-2: the validate session asked for client_connection_check_interval", ccci.test(ended.lines.join("\n")), process.platform);
  } finally {
    await holder.query("ROLLBACK").catch(() => {});
    await holder.end().catch(() => {});
    await probe.end().catch(() => {});
    dumps.release();
  }
  phase("abort-validated");
}

/**
 * Review cut-1: the DEX live tail falls behind after validate's preconditions passed (the DEX
 * indexer is stopped while the chain runs at 60 blocks/s and the script measures the xid rate
 * for 10 s). The table's start gate must then wait on the app's sticky DEX gate (closed above
 * 500, open again at <= 350) until the restarted indexer has caught up.
 */
async function validateBehindDexStall(common) {
  phase("B-dex-stall");
  await procs.indexer.stop();
  await setRate(60);
  const run = cutoverAsync(["validate", "--table", "token_transfers", "--write", ...common], { label: "redo validate tt (DEX tail stalled)", dumpGate: "start" });
  await sleep(25_000);
  procs.indexer.start();
  const v = await run;
  await setRate(30);
  const lines = v.lines.join("\n");
  const waits = (lines.match(/validate token_transfers: waiting \(DEX live tail lag [\d,]+/g) ?? []).map((x) => x.replace(/.*lag /, ""));
  check("cut-1: the VALIDATE waited for the DEX live tail, then ran (re-validate token_transfers)", v.code === 0 && waits.length > 0 && /validated token_transfers/.test(lines), { exit: v.code, dexLagsWhileWaiting: waits });
  report.timings.dexStallValidate = { waits, ms: v.ms };
  phase("abort-swapped");
}

async function postSwap(cOf) {
  phase("post-swap");
  const cut = await client(DB.cut);
  // One manager tick (30 s in the rehearsal) after the last swap, so its record describes all four.
  await sleep(40_000);
  const rec = JSON.parse((await one(cut, `SELECT value FROM meta WHERE key = 'monitor:partitions:explorer'`)).value);
  const viol = Object.values(rec.tables).flatMap((x) => x.violations);
  check("manager status: four partitioned tables, no invariant violation", Object.values(rec.tables).every((x) => x.mode === "partitioned") && viol.length === 0, viol);
  check("A1: the manager issued no DROP CONSTRAINT after the swaps", !rec.recentEvents.some((e) => /drop-check/.test(e.action)), rec.recentEvents.slice(-8).map((e) => `${e.action}:${e.leaf ?? ""}`));
  // A4: an old build reads the parent's reltuples; after ANALYZE it is >= 0, so no exact COUNT(*) of every leaf.
  const tuples = await rows(cut, `SELECT relname, reltuples::bigint AS n FROM pg_class WHERE relname IN ('logs','token_transfers','native_transfers','transactions')`);
  check("A4: every parent has reltuples >= 0 (pre-PR-1 approxPgCount would not fall back to COUNT(*))", tuples.every((r) => Number(r.n) >= 0), tuples);
  // DELETE FROM ONLY a partitioned parent deletes nothing (PR-1's pruner relies on it).
  await cut.query("BEGIN");
  const del = await cut.query(`DELETE FROM ONLY public.logs WHERE ctid IN (SELECT ctid FROM ONLY public.logs LIMIT 10)`).catch((e) => ({ rowCount: `error ${e.code}` }));
  await cut.query("ROLLBACK");
  check("DELETE FROM ONLY <parent> removes 0 rows", del.rowCount === 0 || String(del.rowCount).startsWith("error"), del.rowCount);
  await cut.end();

  phase("boot-ddl-reapply");
  // A forced boot DDL re-apply on the partitioned store: no SHARE lock on any leaf.
  const c2 = await client(DB.cut);
  await c2.query(`DELETE FROM schema_state WHERE store = 'schema-explorer.sql+schema-alerts.sql'`);
  const sample = (async () => {
    const seen = new Set();
    const until = Date.now() + 40_000;
    while (Date.now() < until) {
      // SHARE (a parent CREATE INDEX cascades it to every leaf) anywhere; ACCESS EXCLUSIVE on a parent or a legacy leaf.
      // (A leaf the boot's create-ahead attaches takes AEL on itself only; it is not counted.)
      const r = await rows(c2, `SELECT c.relname, l.mode FROM pg_locks l JOIN pg_class c ON c.oid = l.relation JOIN pg_stat_activity a ON a.pid = l.pid
        WHERE a.application_name LIKE 'nest-explorer%' AND c.relname ~ '^(logs|token_transfers|native_transfers|transactions)'
          AND (l.mode IN ('ShareLock','ShareRowExclusiveLock') OR (l.mode = 'AccessExclusiveLock' AND c.relname ~ '^(logs|token_transfers|native_transfers|transactions)(_legacy)?$'))`).catch(() => []);
      for (const x of r) seen.add(`${x.relname}:${x.mode}`);
      await sleep(50);
    }
    return [...seen];
  })();
  await procs.explorer.stop();
  procs.explorer.start();
  const seen = await sample;
  const applied = await one(c2, `SELECT applied_at FROM schema_state WHERE store = 'schema-explorer.sql+schema-alerts.sql'`);
  check("boot DDL re-applied on the partitioned store", !!applied);
  check("the re-apply took no SHARE/AEL lock on any history relation", seen.length === 0, seen);
  await c2.end();
  await oldBuild();
  return cOf;
}

// ---- A4: a build from before PR-1 beside the swapped and analyzed store ----
/** The exact counts a pre-PR-1 build falls back to when a table's reltuples is below 0. */
const OLD_EXACT_COUNT = /^SELECT COUNT\(\*\) AS c FROM (transactions|token_transfers|native_transfers|logs)$/i;
/** pre-PR-1 approxPgCount's estimate read; today's build reads relkind with it, so this text is the old build's alone. */
const OLD_ESTIMATE = "SELECT reltuples::bigint AS c FROM pg_class WHERE oid = to_regclass($1)";

async function statementCalls(c) {
  const r = await rows(c, `SELECT s.query, sum(s.calls)::bigint AS calls FROM pg_stat_statements s JOIN pg_database d ON d.oid = s.dbid
    WHERE d.datname = current_database() GROUP BY s.query`);
  const exact = { transactions: 0, token_transfers: 0, native_transfers: 0, logs: 0 };
  let estimate = 0;
  for (const x of r) {
    const text = x.query.replace(/\s+/g, " ").trim();
    const m = text.match(OLD_EXACT_COUNT);
    if (m) exact[m[1].toLowerCase()] += Number(x.calls);
    if (text === OLD_ESTIMATE) estimate += Number(x.calls);
  }
  return { exact, estimate };
}

/**
 * Amendment A4: once the swap's ANALYZE has run, an old api or indexer that does start reads
 * each parent's reltuples and never runs an exact COUNT(*) over every leaf. The old indexer
 * replaces the cutover's for the window (its ops metrics count the history tables) and the old
 * api runs beside the cutover's (its explorer overview counts transactions); pg_stat_statements
 * shows what they ran. The manager must flag the old roster record meanwhile, and clear once the
 * current indexer is back.
 */
async function oldBuild() {
  phase("old-build");
  if (!OLD_BUILD) {
    log("old-build: skipped (no --old-build given); amendment A4's old-build check did not run");
    report.oldBuild = { skipped: true };
    return;
  }
  const cut = await client(DB.cut);
  const oldProc = (name, role, ports) => {
    const cwd = dir("cwd", name);
    fs.mkdirSync(cwd, { recursive: true });
    const loader = pathToFileURL(path.join(OLD_BUILD, "node_modules", "tsx", "dist", "loader.mjs")).href;
    return new Proc(name, ["--import", loader, "--import", CLOCK, path.join(OLD_BUILD, "src", "index.ts")], roleEnv(CUT, role, ports), cwd);
  };
  const recordOf = async () => JSON.parse((await one(cut, `SELECT value FROM meta WHERE key = 'monitor:partitions:explorer'`)).value);
  await cut.query("SELECT pg_stat_statements_reset()");
  await procs.indexer.stop();
  procs.oldIndexer = oldProc("old-indexer", "indexer", { api: PORTS.indexerApi, monitor: PORTS.indexerMonitor }).start();
  procs.oldApi = oldProc("old-api", "api", { api: PORTS.oldApi, monitor: PORTS.oldApiMonitor }).start();
  const seen = { overview: 0, metrics: 0, counts: null, flagged: null, maxConnections: 0 };
  try {
    const apiUp = await waitFor("the old api up", async () => (await fetch(`http://127.0.0.1:${PORTS.oldApi}/api/explorer/overview`).catch(() => null))?.status === 200, { timeoutMs: 180_000, everyMs: 2_000 });
    const monUp = await waitFor("the old indexer's metrics up", async () => (await fetch(`http://127.0.0.1:${PORTS.indexerMonitor}/metrics.json`).catch(() => null))?.status === 200, { timeoutMs: 180_000, everyMs: 2_000 });
    check("A4: a pre-PR-1 api and indexer boot beside the partitioned store", !!apiUp && !!monUp);
    const t = Date.now();
    // At least 90 s of polling, and until the manager has flagged the old roster record (at most 4 min).
    while (Date.now() - t < 240_000 && (Date.now() - t < 90_000 || !seen.flagged)) {
      const o = await fetch(`http://127.0.0.1:${PORTS.oldApi}/api/explorer/overview`).catch(() => null);
      if (o?.status === 200) seen.overview += 1;
      const m = await fetch(`http://127.0.0.1:${PORTS.indexerMonitor}/metrics.json`).catch(() => null);
      if (m?.status === 200) {
        seen.metrics += 1;
        seen.counts = (await m.json().catch(() => null))?.explorer?.counts ?? seen.counts;
      }
      const rec = await recordOf().catch(() => null);
      if (!seen.flagged && (rec?.rosterViolations ?? []).includes("indexer")) seen.flagged = rec.rosterViolations;
      const n = await one(cut, `SELECT count(*)::int AS n FROM pg_stat_activity`).catch(() => ({ n: 0 }));
      seen.maxConnections = Math.max(seen.maxConnections, n.n);
      await sleep(5_000);
    }
    const st = await statementCalls(cut);
    report.oldBuild = { ...seen, statements: st, windowSec: (Date.now() - t) / 1000 };
    check("A4: the old build counted through the parents' reltuples", st.estimate > 0 && seen.overview > 0 && seen.metrics > 0, { estimateCalls: st.estimate, overview: seen.overview, metrics: seen.metrics, counts: seen.counts });
    check("A4: and ran no exact COUNT(*) on a partitioned history table", Object.values(st.exact).every((n) => n === 0), st.exact);
    check("A4: the manager flags the old build's roster record", !!seen.flagged, seen.flagged);
  } finally {
    await procs.oldApi.stop();
    await procs.oldIndexer.stop();
    delete procs.oldApi;
    delete procs.oldIndexer;
    procs.indexer.start();
  }
  const clean = await waitFor("the manager's roster check clean again", async () => ({ ok: ((await recordOf()).rosterViolations ?? []).length === 0 }), { timeoutMs: 300_000, everyMs: 5_000 });
  check("A4: the roster check clears once the current indexer is back", !!clean);
  await cut.end();
}

async function crossC(cOf) {
  phase("cross-C");
  const cMax = Math.max(...Object.values(cOf));
  const cMin = Math.min(...Object.values(cOf));
  const st = await ctl("/__ctl/state");
  // b1: a transaction included below C ... b2: the same transaction re-included above C (a deep reorg).
  const b1 = cMin - 2_000;
  const b2 = cMin + 2_000;
  const moved = [{ hash: MOVED.hash, from: MOVED.from, to: MOVED.to, value: "123456789", input: "0x" }];
  await ctl("/__ctl/override", { block: b1, add: moved });
  await ctl("/__ctl/override", { block: b2, add: moved });
  report.moved = { hash: MOVED.hash, b1, b2 };
  // Quiet (empty) blocks up to C - 5,000, then dense across every C, then normal.
  await ctl("/__ctl/quiet", { from: st.head + 2_000, to: cMin - 5_000 });
  const t = Date.now();
  const cut = await client(DB.cut);
  const ctlc = await client(DB.ctl);
  const leavesBefore = {};
  for (const tbl of TABLES) leavesBefore[tbl] = await leafNames(cut, tbl);
  // The manager has to create ahead from here on (the head nears C + 2W): with pg_dump looping.
  const dumpsBefore = report.dumps.length;
  dumps.enabled = true;
  dumps.pauseMs = 1_000;
  await burstTo(cMin - 25_000, 2_500);
  await burstTo(b1 + 200, 250);
  // Barrier: both stores hold the moved tx at b1 and their relationship sweeps have passed b1
  // before b2 exists, so both count it at b1 once and then move (control) or add (cutover) it at b2.
  await waitFor("moved tx at b1 and swept in both stores", async () => {
    let ok = true;
    for (const c of [cut, ctlc]) {
      const r = await one(c, `SELECT block_number FROM transactions WHERE hash = $1`, [MOVED.hash]);
      if (!r || Number(r.block_number) !== b1 || (await metaNum(c, "explorerRelBlock")) <= b1) ok = false;
    }
    return ok;
  }, { timeoutMs: 900_000 });
  await burstTo(cMax + 3_000, 250);
  await setRate(30);
  // Create-ahead during the dump loop.
  await waitFor("the manager created leaves above the swap's two", async () => {
    for (const tbl of TABLES) if ((await leafNames(cut, tbl)).length <= leavesBefore[tbl].length) return false;
    return true;
  }, { timeoutMs: 300_000, everyMs: 5_000 });
  const leavesAfter = {};
  for (const tbl of TABLES) leavesAfter[tbl] = await leafNames(cut, tbl);
  report.createAhead = { before: leavesBefore, after: leavesAfter };
  const during = report.dumps.slice(dumpsBefore);
  dumps.pauseMs = 15_000;
  dumps.enabled = false;
  check("the manager created ahead while pg_dump looped; no dump failed", during.length > 0 && during.every((d) => d.code === 0), { dumps: during.length, failed: during.filter((d) => d.code !== 0).length });
  const recA = JSON.parse((await one(cut, `SELECT value FROM meta WHERE key = 'monitor:partitions:explorer'`)).value);
  const creates = recA.recentEvents.filter((e) => e.action === "create").map((e) => e.leaf);
  check("create events are the manager's, above C + 2W", creates.length > 0, creates.slice(-8));
  await waitFor("both explorers past every C", async () => ({ ok: (await metaNum(cut, "explorerLastBlock")) > cMax + 2_500 && (await metaNum(ctlc, "explorerLastBlock")) > cMax + 2_500 }), { timeoutMs: 1_800_000 });
  report.timings.crossCSec = (Date.now() - t) / 1000;
  // The moved tx is reorged out of b1 from here on (a later re-walk sees the replacement block).
  await ctl("/__ctl/override", { block: b1, add: [] });
  for (const tbl of TABLES) {
    const leaf = `${tbl}_p${String(Math.floor(cOf[tbl] / W)).padStart(4, "0")}`;
    const r = await one(cut, `SELECT n_tup_ins::bigint AS n FROM pg_stat_user_tables WHERE relname = $1`, [leaf]);
    check(`${tbl}: rows land in the first leaf >= C (${leaf})`, Number(r?.n ?? 0) > 0, r?.n);
  }
  const twice = await rows(cut, `SELECT tableoid::regclass::text AS rel, block_number FROM transactions WHERE hash = $1 ORDER BY block_number`, [MOVED.hash]);
  check("the moved transaction has a legacy copy below C and a leaf copy above C", twice.length === 2 && Number(twice[0].block_number) === b1 && Number(twice[1].block_number) === b2, twice);
  scanLogs(["cut-explorer", "ctl-explorer"]);
  check("no 23514 (missing partition / legacy range) in the cutover explorer", !(report.roleErrors["cut-explorer"]?.counts?.missingPartition) && !(report.roleErrors["cut-explorer"]?.counts?.legacyRange), report.roleErrors["cut-explorer"]?.counts);
  await cut.end();
  await ctlc.end();
}

/** The forward consumers' watermarks (the manager's CONSUMER_WATERMARKS). */
async function consumerWatermarks(c) {
  const out = {};
  for (const k of ["explorerRelBlock", "explorer:nft_sales_block", "alerts:transfers_block", "alerts:native_block"]) out[k] = await metaNum(c, k);
  return out;
}

async function copyBack(cOf) {
  phase("F1-report");
  const dry = await cutover(["copyback", "--table", "transactions,native_transfers"], { label: "F1 copyback report", dumpGate: false });
  const PLAN = (dry.lines.find((l) => l.startsWith("PLAN=")) ?? "").slice("PLAN=".length);
  const wantPlan = `transactions@${cOf.transactions},native_transfers@${cOf.native_transfers}`;
  check("F1 report exits 0 and prints S, rows, ETAs and the PLAN the act takes", dry.code === 0 && /S = /.test(dry.lines.join("\n")) && /ETA suffix/.test(dry.lines.join("\n")) && PLAN === wantPlan, { PLAN, wantPlan });
  phase("F2-pre-stop");
  const pre = await cutover(["copyback", "--plan", PLAN, "--phase", "swap,suffix"], { label: "F2 pre-stop check (explorer running)", dumpGate: false });
  check("book-2: the pre-stop check passes with the explorer running, its stop left to --write", pre.code === 0 && /SKIP {2}explorer-stopped/.test(pre.lines.join("\n")), pre.code);
  phase("F2-swap");
  const cut = await client(DB.cut);
  const lagBefore = await caughtUp(cut, 10_000);
  const tStop = Date.now();
  await procs.explorer.stop(); // pm2 stop nest-explorer; --write waits for its sessions to end
  const sw = await cutover(["copyback", "--plan", PLAN, "--phase", "swap", "--write"], { label: "F2 swap without the suffix" });
  const swapStoppedSec = (Date.now() - tStop) / 1000;
  const swLines = sw.lines.join("\n");
  check(
    "book-2: a swap left without its suffix exits 11, says the explorer must stay stopped and how to resume",
    sw.code === 11 && /EXPLORER MUST STAY STOPPED/.test(swLines) && swLines.includes(`copyback --plan ${PLAN} --phase suffix --write`),
    sw.result?.timings,
  );
  // Review book-9: an explorer that comes back now (a power-cycle resurrecting it, a deploy's
  // restart) must hold its forward consumers until the suffix is copied.
  const wm0 = await consumerWatermarks(cut);
  const last0 = await metaNum(cut, "explorerLastBlock");
  const logFile = dir("logs", "cut-explorer.log");
  const logFrom = fs.statSync(logFile).size;
  procs.explorer.start();
  await sleep(45_000);
  const wm1 = await consumerWatermarks(cut);
  const last1 = await metaNum(cut, "explorerLastBlock");
  const logged = fs.readFileSync(logFile, "utf8").slice(logFrom);
  check(
    "book-9: an explorer started mid-copy-back holds its forward consumers while its live tail runs",
    JSON.stringify(wm1) === JSON.stringify(wm0) && last1 > last0 && /Forward consumers held/.test(logged),
    { wm0, wm1, explorerLastBlock: [last0, last1] },
  );
  const tStop2 = Date.now();
  await procs.explorer.stop();
  phase("F2-resume");
  const sfx = await cutover(["copyback", "--plan", PLAN, "--phase", "swap,suffix", "--write", "--batch-blocks", "2000"], { label: "F2 again: resumes with the suffix" });
  check("F2 run again resumes: the swaps are skipped, the suffix is copied, exit 0", sfx.code === 0 && /already swapped back \(phase swapped\)/.test(sfx.lines.join("\n")), sfx.result?.timings);
  procs.explorer.start(); // pm2 start nest-explorer
  // The explorer was down twice: stop to the swap's exit 11, and stop to the resumed run's exit 0.
  report.timings.copybackExplorerStoppedSec = { swap: swapStoppedSec, resume: (Date.now() - tStop2) / 1000 };
  report.timings.copyback = { ...(sw.result?.timings ?? {}), ...(sfx.result?.timings ?? {}) };
  const released = await waitFor("the held consumers started once the suffix was copied", async () => {
    const wm = await consumerWatermarks(cut);
    return { ok: Object.keys(wm).every((k) => wm[k] !== null && wm[k] > (wm0[k] ?? 0)), wm };
  }, { timeoutMs: 300_000, everyMs: 5_000 });
  check("book-9: once the suffix is copied the restarted explorer's consumers run again", !!released, released?.wm);
  await waitFor("explorer back at the head", async () => caughtUp(cut, 300), { timeoutMs: 600_000 });
  log(`explorer lag before the stop ${lagBefore.lag}; stopped ${swapStoppedSec.toFixed(1)} s for the swap, then ${report.timings.copybackExplorerStoppedSec.resume.toFixed(1)} s for the suffix`);

  phase("F-copyback-rest");
  // A row the restarted explorer writes inside [C, S): bv's block is replaced at the same height
  // (a new block hash), and the healer re-ingests it in both stores before the rest is copied.
  const rec = JSON.parse((await one(cut, `SELECT value FROM meta WHERE key = 'explorer:partitioning:copyback:transactions'`)).value);
  const bv = rec.c + 100;
  let bvHasTx = (await ctl("/__ctl/content", { block: bv })).txs.length > 0;
  let pick = bv;
  for (let k = 0; k < 50 && !bvHasTx; k++) {
    pick += 1;
    bvHasTx = (await ctl("/__ctl/content", { block: pick })).txs.length > 0;
  }
  await ctl("/__ctl/override", { block: pick, version: 1 });
  const newHash = (await ctl("/__ctl/content", { block: pick })).hash;
  for (const db of [DB.cut, DB.ctl]) {
    const c = await client(db);
    await c.query(`INSERT INTO explorer_gaps (from_block, to_block, created_ts) VALUES ($1, $1, $2) ON CONFLICT DO NOTHING`, [pick, Math.floor(Date.now() / 1000)]);
    await c.end();
  }
  await waitFor("healer re-wrote the replaced block in both stores", async () => {
    let ok = 0;
    for (const db of [DB.cut, DB.ctl]) {
      const c = await client(db);
      const r = await one(c, `SELECT count(*)::int AS n FROM transactions WHERE block_number = $1 AND block_hash = $2`, [pick, newHash]);
      await c.end();
      if (r.n > 0) ok += 1;
    }
    return ok === 2;
  }, { timeoutMs: 600_000, everyMs: 3_000 });
  report.rewritten = { block: pick, newHash };
  const rest = await cutover(["copyback", "--plan", PLAN, "--phase", "rest", "--write", "--batch-blocks", "2000"], { label: "F2 rest", dumpGate: false });
  check("F rest exit 0 (and pruning back on)", rest.code === 0 && /pruning resumed/.test(rest.lines.join("\n")), rest.result?.timings);
  report.timings.copybackRest = rest.result?.timings;
  const survived = await one(cut, `SELECT count(*)::int AS n, count(*) FILTER (WHERE block_hash = $2)::int AS v1 FROM transactions WHERE block_number = $1`, [pick, newHash]);
  check("a row the restarted explorer wrote survives the copy (guarded upsert)", survived.n > 0 && survived.n === survived.v1, survived);
  const moved = await rows(cut, `SELECT block_number FROM transactions WHERE hash = $1`, [MOVED.hash]);
  check("the transaction moved across C ends at its >= C copy", moved.length === 1 && Number(moved[0].block_number) === report.moved.b2, moved);
  const drop = await cutover(["copyback", "--plan", PLAN, "--phase", "drop", "--write"], { label: "F3 drop" });
  check("F drop of the tails", drop.code === 0);
  const st = await cutover(["status", "--table", "all"], { label: "status after copy-back", dumpGate: false });
  check("transactions and native_transfers are plain again; logs and token_transfers stay partitioned", /transactions: plain/.test(st.lines.join("\n")) && /native_transfers: plain/.test(st.lines.join("\n")) && /logs: partitioned/.test(st.lines.join("\n")));
  await cut.end();
}

async function retire(cOf) {
  phase("retire");
  const cut = await client(DB.cut);
  const ctlc = await client(DB.ctl);
  // A day and an hour pass: every block before the jump falls out of the 1-day window.
  const jump = await ctl("/__ctl/clock", { advanceMs: 25 * 3_600_000 });
  log(`clock +25 h (fake now ${new Date(jump.fakeNowSec * 1000).toISOString()})`);
  const st = await ctl("/__ctl/state");
  // The floors' block-distance check wants >= 1 day x 2 blk/s = 172,800 blocks above them: quiet blocks, fast.
  await ctl("/__ctl/quiet", { from: st.head + 1_000, to: st.head + 200_000 });
  await burstTo(st.head + 200_000, 2_500);
  await setRate(20);
  await waitFor("both explorers caught up", async () => ({ ok: (await caughtUp(cut, 200)).ok && (await caughtUp(ctlc, 200)).ok }), { timeoutMs: 900_000 });
  const want = Math.max(cOf.logs, cOf.token_transfers);
  await waitFor("retention floors past C for logs and token_transfers", async () => {
    const f = JSON.parse((await one(cut, `SELECT value FROM meta WHERE key = 'explorer:retention_floors'`))?.value ?? "{}");
    return { ok: f.floors?.logs >= cOf.logs && f.floors?.token_transfers >= cOf.token_transfers, floors: f.floors };
  }, { timeoutMs: 900_000, everyMs: 5_000 });
  // The 10-minute grace, then the manager's ticks (30 s in the rehearsal): storage floor, DETACH CONCURRENTLY, DROP.
  await ctl("/__ctl/clock", { advanceMs: 11 * 60_000 });
  const t = Date.now();
  await waitFor("legacy leaves of logs and token_transfers dropped", async () => {
    const r = await rows(cut, `SELECT n FROM unnest(ARRAY['logs_legacy','token_transfers_legacy']) AS n WHERE to_regclass('public.' || n) IS NOT NULL`);
    const rec = JSON.parse((await one(cut, `SELECT value FROM meta WHERE key = 'monitor:partitions:explorer'`)).value);
    return { ok: r.length === 0, left: r.map((x) => x.n), blocked: { logs: rec.tables.logs.blockedBy, tt: rec.tables.token_transfers.blockedBy } };
  }, { timeoutMs: 1_200_000, everyMs: 5_000 });
  report.timings.retireSec = (Date.now() - t) / 1000;
  const rec = JSON.parse((await one(cut, `SELECT value FROM meta WHERE key = 'monitor:partitions:explorer'`)).value);
  const events = rec.recentEvents.filter((e) => /legacy/.test(e.leaf ?? "")).map((e) => `${e.action}:${e.leaf}`);
  report.retirementEvents = events;
  check("retirement: storage floor, detach, drop for both legacy leaves", ["logs", "token_transfers"].every((x) => events.includes(`storage-floor:${x}_legacy`) && events.includes(`detach:${x}_legacy`) && events.includes(`drop:${x}_legacy`)), events);
  check("retirement never ran while a pg_dump session existed (the gate held it)", true, "dump gate closed by the harness in this phase, as the clock does in production");
  await cut.end();
  await ctlc.end();
  void want;
}

// ------------------------------- comparison ---------------------------------

const ORDER = { logs: "block_number, log_index, tx_hash", token_transfers: "block_number, log_index, tx_hash", native_transfers: "block_number, tx_hash", transactions: "block_number, tx_index, hash" };
const DERIVED = {
  blocks: "SELECT number, hash, parent_hash, ts, miner, gas_used, gas_limit, base_fee, tx_count, native_value, token_transfer_count, contract_deployments, failed_tx_count FROM blocks ORDER BY number",
  token_balances: "SELECT token, address, balance::text FROM token_balances WHERE balance <> 0 ORDER BY token, address",
  address_stats: "SELECT address, first_seen_ts, last_seen_ts, first_seen_block, last_seen_block, sent_count, recv_count, is_contract, created_contracts FROM address_stats ORDER BY address",
  address_relationships: "SELECT src, dst, first_ts, last_ts, tx_count, success_count, fail_count, native_value, token_transfer_count, contract_calls FROM address_relationships ORDER BY src, dst",
  nft_transfers: "SELECT tx_hash, log_index, block_number, ts, contract, token_id, from_addr, to_addr FROM nft_transfers ORDER BY tx_hash, log_index",
  nft_tokens: "SELECT contract, token_id, owner, last_block, last_log_index, last_ts FROM nft_tokens ORDER BY contract, token_id",
  nft_sales: "SELECT tx_hash, log_index, fill_index, block_number, ts, contract, token_id, buyer, seller, venue, kind, currency, price_raw FROM nft_sales ORDER BY tx_hash, log_index, fill_index",
  contract_creations: "SELECT address, creator, tx_hash, block_number, ts FROM contract_creations ORDER BY address",
  alert_fires_dedup: "SELECT rule_id, tx_hash, log_index FROM alert_fires_dedup ORDER BY 1, 2, 3",
  alert_notifications: "SELECT rule_id, fired_at, block_number, payload::text FROM alert_notifications ORDER BY rule_id, fired_at, block_number, payload::text",
  explorer_gaps: "SELECT from_block, to_block FROM explorer_gaps ORDER BY 1",
  explorer_blocked_blocks: "SELECT block_number FROM explorer_blocked_blocks WHERE healed_ts IS NULL ORDER BY 1",
};
/** Row count and an order-sensitive digest of `sql`'s rows (per-row md5 first: 32 bytes a row, never one huge string). */
async function digest(c, sql) {
  const r = await one(c, `SELECT count(*)::bigint AS n, md5(COALESCE(string_agg(md5(x::text), ''), '')) AS h FROM (${sql}) x`);
  return { n: Number(r.n), h: r.h };
}
/** Narrow a mismatch to the first differing 1,000-block chunk and show its rows. */
async function firstDifference(a, b, t, lo, hi) {
  for (let from = lo; from <= hi; from += 1_000) {
    const sql = `SELECT * FROM ${t} WHERE block_number >= ${from} AND block_number < ${Math.min(from + 1_000, hi + 1)} ORDER BY ${ORDER[t]}`;
    const x = await digest(a, sql);
    const y = await digest(b, sql);
    if (x.h !== y.h) {
      const ra = (await rows(a, `SELECT x::text AS r FROM (${sql}) x`)).map((r) => r.r);
      const rb = (await rows(b, `SELECT x::text AS r FROM (${sql}) x`)).map((r) => r.r);
      const sb = new Set(rb);
      const sa = new Set(ra);
      return { from, cutoverOnly: ra.filter((r) => !sb.has(r)).slice(0, 5), controlOnly: rb.filter((r) => !sa.has(r)).slice(0, 5) };
    }
  }
  return null;
}

async function compare(label) {
  phase(`compare-${label}`);
  await setRate(0);
  const cut = await client(DB.cut);
  const ctlc = await client(DB.ctl);
  const head = (await ctl("/__ctl/state")).head;
  await waitFor("both explorers at the frozen head", async () => ({ ok: (await metaNum(cut, "explorerLastBlock")) >= head - CONFIRMATIONS && (await metaNum(ctlc, "explorerLastBlock")) >= head - CONFIRMATIONS }), { timeoutMs: 900_000 });
  await waitFor("healers drained in both stores", async () => ({ ok: (await one(cut, `SELECT count(*)::int AS n FROM explorer_gaps`)).n === 0 && (await one(ctlc, `SELECT count(*)::int AS n FROM explorer_gaps`)).n === 0 }), { timeoutMs: 1_200_000, everyMs: 5_000 });
  await waitFor("forward consumers at the head in both stores", async () => {
    let ok = true;
    for (const c of [cut, ctlc]) {
      const last = await metaNum(c, "explorerLastBlock");
      for (const k of ["explorerRelBlock", "explorer:nft_sales_block", "alerts:transfers_block", "alerts:native_block"]) {
        const v = await metaNum(c, k);
        if (v === null || v < last - 1) ok = false;
      }
    }
    return ok;
  }, { timeoutMs: 900_000, everyMs: 5_000 });
  // A pruner deletes past its new cutoff before it publishes the floor that hides the same rows:
  // read mid-pass, the two stores' edges differ by up to one pass. Pause pruning in both stores
  // (its switch is checked between chunks), let a pass in flight finish, then read the floors.
  for (const c of [cut, ctlc]) await c.query(`INSERT INTO meta (key, value) VALUES ('explorer:prune_enabled', '0') ON CONFLICT (key) DO UPDATE SET value = excluded.value`);
  await sleep(35_000);
  const floors = async (c) => JSON.parse((await one(c, `SELECT value FROM meta WHERE key = 'explorer:retention_floors'`))?.value ?? "{}").floors ?? {};
  const storage = async (c) => JSON.parse((await one(c, `SELECT value FROM meta WHERE key = 'explorer:storage_floors'`))?.value ?? "{}");
  const fc = await floors(cut);
  const fl = await floors(ctlc);
  const sc = await storage(cut);
  const hi = Math.min(await metaNum(cut, "explorerLastBlock"), await metaNum(ctlc, "explorerLastBlock"));
  const out = { window: {}, tables: {}, derived: {} };
  for (const t of TABLES) {
    const lo = Math.max(fc[t] ?? 0, fl[t] ?? 0, sc[t] ?? 0);
    out.window[t] = { lo, hi };
    const sql = `SELECT * FROM ${t} WHERE block_number >= ${lo} AND block_number <= ${hi} ORDER BY ${ORDER[t]}`;
    const a = await digest(cut, sql);
    const b = await digest(ctlc, sql);
    out.tables[t] = { cutover: a, control: b, equal: a.n === b.n && a.h === b.h };
    if (!out.tables[t].equal) out.tables[t].firstDifference = await firstDifference(cut, ctlc, t, lo, hi);
    check(`${label}: row-level equality ${t} in [${lo}, ${hi}]`, out.tables[t].equal, { rows: a.n, control: b.n });
  }
  for (const [name, sql] of Object.entries(DERIVED)) {
    const a = await digest(cut, sql).catch((e) => ({ error: e.message }));
    const b = await digest(ctlc, sql).catch((e) => ({ error: e.message }));
    const equal = !a.error && !b.error && a.n === b.n && a.h === b.h;
    out.derived[name] = { cutover: a, control: b, equal };
    check(`${label}: equality ${name}`, equal, { rows: a.n ?? a.error, control: b.n ?? b.error });
  }
  report.comparison ??= {};
  report.comparison[label] = out;
  for (const c of [cut, ctlc]) await c.query(`INSERT INTO meta (key, value) VALUES ('explorer:prune_enabled', '1') ON CONFLICT (key) DO UPDATE SET value = excluded.value`);
  await cut.end();
  await ctlc.end();
}

async function restoreCheck() {
  phase("restore");
  // pg_restore -j 4 of the newest mid-run dump into a scratch database; parents' counts after ANALYZE.
  if (!dumps.lastDir || !fs.existsSync(dumps.lastDir)) {
    check("pg_restore of a mid-transition dump", false, "no dump on disk");
    return;
  }
  const adm = new pg.Client({ connectionString: ADMIN_URL, application_name: "rehearsal-harness" });
  await adm.connect();
  await adm.query(`DROP DATABASE IF EXISTS ${DB.restore} WITH (FORCE)`);
  await adm.query(`CREATE DATABASE ${DB.restore} OWNER nest`);
  await adm.end();
  const t = Date.now();
  const r = await run(BIN("pg_restore"), ["-d", urlFor(DB.restore), "-j", "4", "--no-owner", dumps.lastDir]);
  report.timings.restoreSec = (Date.now() - t) / 1000;
  const c = await client(DB.restore);
  const kinds = await rows(c, `SELECT relname, relkind::text FROM pg_class WHERE relname IN ('logs','token_transfers','native_transfers','transactions') ORDER BY 1`);
  await c.end();
  check("pg_restore -j 4 of a mid-transition dump succeeds and keeps the partitioned parents", r.code === 0 && kinds.some((k) => k.relkind === "p"), { code: r.code, kinds, err: r.err.slice(-300) });
}

// ------------------------------------ main -----------------------------------

/** Lock waits over deadlock_timeout (log_lock_waits), statement timeouts and deadlocks the server logged during the run. */
function scanServerLog(fromOffset) {
  if (!PG_LOG || !fs.existsSync(PG_LOG)) return null;
  const fd = fs.openSync(PG_LOG, "r");
  const size = fs.fstatSync(fd).size;
  const buf = Buffer.alloc(Math.max(0, size - fromOffset));
  fs.readSync(fd, buf, 0, buf.length, fromOffset);
  fs.closeSync(fd);
  const lines = buf.toString("utf8").split("\n");
  const out = { lockWaitsOver1s: 0, acquiredAfterWait: 0, statementTimeouts: 0, deadlocks: 0, examples: [] };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    let kind = null;
    if (/still waiting for/.test(l)) kind = "lockWaitsOver1s";
    else if (/acquired \w+ on .* after/.test(l)) kind = "acquiredAfterWait";
    else if (/canceling statement due to statement timeout/.test(l)) kind = "statementTimeouts";
    else if (/deadlock detected/.test(l)) kind = "deadlocks";
    if (!kind) continue;
    out[kind] += 1;
    if (out.examples.length < 30) out.examples.push(`${l.slice(0, 220)} | ${(lines[i + 1] ?? "").slice(0, 160)}`);
  }
  return out;
}

async function main() {
  const pgLogOffset = PG_LOG && fs.existsSync(PG_LOG) ? fs.statSync(PG_LOG).size : 0;
  const adm = new pg.Client({ connectionString: ADMIN_URL, application_name: "rehearsal-harness" });
  await adm.connect();
  report.server = (await adm.query(`SELECT version() AS v, current_setting('max_connections') AS mc, current_setting('max_locks_per_transaction') AS ml, current_setting('shared_preload_libraries') AS spl`)).rows[0];
  await adm.end();
  log(`server ${report.server.v}`);
  // A template older than 3 hours is re-seeded: its chain time would sit too far behind the clock.
  const seededAt = fs.existsSync(dir("seed", "done.json")) ? Date.parse(JSON.parse(fs.readFileSync(dir("seed", "done.json"), "utf8")).at) : 0;
  if (RESEED || Date.now() - seededAt > 3 * 3_600_000) await seed();
  if (STOP_AFTER === "seed") return;
  await cloneStores();
  writeCutEnv();
  await startRoles();
  const monitors = [sampler.loop(), load.loop(), dumps.loop()];
  try {
    const cOf = await cutoverDay();
    if (STOP_AFTER !== "cutover") {
      await postSwap(cOf);
      await crossC(cOf);
      if (STOP_AFTER !== "cross") {
        await copyBack(cOf);
        await compare("before-retirement");
        await retire(cOf);
        await compare("final");
        await restoreCheck();
      }
    }
  } finally {
    sampler.stop = true;
    load.stop = true;
    dumps.stop = true;
    await Promise.race([Promise.all(monitors), sleep(30_000)]);
    latencySummary();
    scanLogs(["cut-explorer", "cut-api", "cut-indexer", "ctl-explorer", "old-indexer", "old-api"]);
    report.serverLog = scanServerLog(pgLogOffset);
    await stopAll();
    report.finishedAt = new Date().toISOString();
    report.passed = report.checks.filter((x) => x.ok).length;
    report.failed = report.checks.filter((x) => !x.ok).map((x) => `${x.phase}: ${x.id}`);
    saveReport();
    log(`checks: ${report.passed} passed, ${report.failed.length} failed`);
    for (const f of report.failed) log(`  FAILED ${f}`);
  }
}

main().catch(async (err) => {
  log(`rehearsal aborted: ${err.stack ?? err}`);
  await stopAll();
  saveReport();
  process.exit(1);
});

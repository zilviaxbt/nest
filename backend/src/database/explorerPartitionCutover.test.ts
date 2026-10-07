import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { beforeAll, describe, expect, it } from "vitest";

import { LEAF_INDEXES, LEAF_RELOPTIONS, leafCreationStatements } from "./repositories/explorer/partitionLayout";
import { CONSUMER_WATERMARKS } from "../services/ExplorerPartitionManager";
import { EXPLORER_STORAGE_CAPABILITY, ROLE_ROSTER_STALE_MS } from "../monitoring/RoleRosterReporter";

/**
 * Explorer Plan A PR-4: backend/scripts/explorer-partition-cutover.mjs, the
 * one-time cutover the owner runs (design §2, §8.1 PR-4, amendments A1, A3,
 * A4, A6, A8). The script is plain ESM with no imports from src/, so this
 * suite (a) pins every constant it mirrors against the source it mirrors,
 * (b) drives each precondition to its refusal over a fake catalog, (c) pins
 * the statements each step issues, and (d) runs whole dry runs through main()
 * against a fake executor. Real-server behaviour (locks, waits, the scan-free
 * ATTACH, the copy-back) is the rehearsal's job
 * (scripts/rehearse-explorer-partitions.mjs).
 */

const BACKEND = join(__dirname, "..", "..");
const SCRIPT = join(BACKEND, "scripts", "explorer-partition-cutover.mjs");
const SCHEMA_DIR = join(BACKEND, "db", "postgres");

/** The script module (plain ESM, untyped). */
let m: any;
beforeAll(async () => {
  m = await import(pathToFileURL(SCRIPT).href);
});

const T0 = Date.UTC(2026, 9, 8, 14, 0, 0); // 14:00Z, inside 12:00-20:00Z
const W = 1_000_000;
const HEAD = 82_300_000;
const C = 84_000_000;

/** A catalog in which every gate is open; tests break one fact at a time. */
function goodFacts(over: Record<string, unknown> = {}) {
  const table = (extra: Record<string, unknown> = {}) => ({
    oid: 1,
    relkind: "r",
    isPartition: false,
    xidAge: 10_000_000,
    check: null,
    legacyOid: null,
    tailOid: null,
    legacyMeta: null,
    copyback: null,
    children: [],
    tailChildren: [],
    uniqueIndexes: [{ name: "x_pkey", primary: true }],
    dependents: [],
    acl: [],
    oldLockHolders: [],
    legacy: null,
    leavesAtOrAboveC: 0,
    ...extra,
  });
  return {
    env: { retentionDays: 7, txMult: 2, holdHours: 72, testBlocks: 0 },
    database: "nest",
    width: W,
    chainHead: HEAD + 100,
    explorerLastBlock: HEAD,
    maxBlock: HEAD,
    indexedHead: HEAD,
    dexLastBlock: HEAD + 50,
    dumpSessions: 0,
    explorerSessions: 3,
    roster: {
      explorer: { updatedAt: T0 - 20_000, capabilities: ["explorer-storage/2"] },
      api: { updatedAt: T0 - 30_000, capabilities: ["explorer-storage/2"] },
      indexer: { updatedAt: T0 - 40_000, capabilities: ["explorer-storage/2"] },
    },
    schema: { checkout: "a".repeat(64), applied: "a".repeat(64), problems: [] },
    managerRecordAt: T0 - 120_000,
    floors: { policy: { days: 7, txMult: 2 }, floors: { logs: 77_000_000, token_transfers: 77_000_000, native_transfers: 77_000_000, transactions: 71_000_000 }, cutoffs: {}, at: T0 / 1000 - 40 },
    pruneEnabled: true,
    lastDump: { status: "ok", finishedAt: "2026-10-08T02:39:00Z" },
    freezeMaxAge: 200_000_000,
    xidPerDay: 2_000_000,
    tables: { logs: table(), token_transfers: table(), native_transfers: table(), transactions: table() },
    watermarks: {},
    ...over,
  };
}
const opts = (over: Record<string, unknown> = {}) => ({
  freeGb: 900,
  inflowNew: 24.3,
  inflowLegacy: 30,
  background: 6.3,
  bandDays: 0.7,
  dumpDelta: 65,
  reserve: 100,
  ...over,
});
const ids = (checks: Array<{ id: string; ok: boolean }>) => checks.filter((c) => !c.ok).map((c) => c.id);

describe("the script's mirrors match their sources", () => {
  it("leaf DDL, reloptions and indexes are partitionLayout.ts's, statement for statement", () => {
    expect(m.LEAF_RELOPTIONS).toEqual(LEAF_RELOPTIONS);
    expect(JSON.parse(JSON.stringify(m.LEAF_INDEXES))).toEqual(JSON.parse(JSON.stringify(LEAF_INDEXES)));
    for (const t of ["logs", "token_transfers", "native_transfers", "transactions"] as const) {
      const lo = 85_000_000;
      const name = `${t}_p0085`;
      expect(m.leafStatements(t, lo, lo + W, W)).toEqual(leafCreationStatements({ table: t, name, lo, hi: lo + W }));
    }
    // The rehearsal width names leaves the way the manager does.
    expect(m.leafName("logs", 3_050_000, 50_000)).toBe("logs_p0061");
  });

  it("consumer watermarks, roster staleness and the capability are the app's", () => {
    expect(JSON.parse(JSON.stringify(m.CONSUMER_WATERMARKS))).toEqual(JSON.parse(JSON.stringify(CONSUMER_WATERMARKS)));
    expect(m.ROSTER_STALE_MS).toBe(ROLE_ROSTER_STALE_MS);
    expect(m.STORAGE_CAPABILITY).toBe(EXPLORER_STORAGE_CAPABILITY);
  });

  it("the schema fingerprint is PgDatabase.init's: sha256 over name, NUL, sql, NUL per file", () => {
    const files = ["schema-explorer.sql", "schema-alerts.sql"].map((name) => ({ name, sql: readFileSync(join(SCHEMA_DIR, name), "utf8") }));
    const h = createHash("sha256");
    for (const f of files) h.update(f.name).update("\0").update(f.sql).update("\0");
    expect(m.schemaFingerprint(files)).toBe(h.digest("hex"));
    expect(m.SCHEMA_STATE_KEY).toBe("schema-explorer.sql+schema-alerts.sql");
  });

  it("this checkout's boot DDL is partition-safe, and the guard flags what PR-3 removed", () => {
    const files = m.SCHEMA_FILES.map((name: string) => ({ name, sql: readFileSync(join(SCHEMA_DIR, name), "utf8") }));
    expect(m.bootDdlProblems(files)).toEqual([]);
    const today = [
      { name: "schema-explorer.sql", sql: "CREATE TABLE IF NOT EXISTS logs (a INT);\nCREATE INDEX IF NOT EXISTS idx_logs_ts ON logs(ts DESC);" },
      { name: "schema-alerts.sql", sql: "ALTER TABLE token_transfers SET (autovacuum_vacuum_cost_delay = 10);" },
    ];
    const problems = m.bootDdlProblems(today);
    expect(problems.join("\n")).toMatch(/CREATE INDEX on a history table/);
    expect(problems.join("\n")).toMatch(/ALTER TABLE on a history table/);
    expect(problems.join("\n")).toMatch(/logs is not declared as a RANGE \(block_number\) parent/);
    // Comments never count.
    expect(m.bootDdlProblems([{ name: "schema-alerts.sql", sql: "-- CREATE INDEX x ON logs (a);" }])).toEqual([]);
  });

  it("the copy-back column lists are production's columns, in table order", () => {
    const sql = readFileSync(join(SCHEMA_DIR, "schema-explorer.sql"), "utf8").replace(/--[^\n]*/g, "");
    for (const t of ["logs", "token_transfers", "native_transfers", "transactions"]) {
      const body = new RegExp(String.raw`CREATE TABLE IF NOT EXISTS ${t} \(([^;]*)\)\s*PARTITION BY RANGE`).exec(sql)![1];
      const cols = body.split(",").map((c) => c.trim().split(/\s+/)[0]).filter(Boolean);
      expect(m.TABLE_COLUMNS[t]).toEqual(cols);
    }
  });
});

describe("argument parsing", () => {
  it("orders tables one at a time: cutover order, abort reversed, copyback transactions first", () => {
    expect(m.parseArgs(["constrain", "--table", "all", "--cutover", String(C)]).tables).toEqual(["native_transfers", "token_transfers", "logs", "transactions"]);
    expect(m.parseArgs(["validate", "--table", "logs,native_transfers"]).tables).toEqual(["native_transfers", "logs"]);
    expect(m.parseArgs(["abort", "--table", "all"]).tables).toEqual(["transactions", "logs", "token_transfers", "native_transfers"]);
    expect(m.parseArgs(["copyback", "--table", "logs,transactions"]).tables).toEqual(["transactions", "logs"]);
    expect(m.parseArgs(["status"]).tables).toHaveLength(4);
  });

  it("is a dry run unless --write, and parses every option", () => {
    const o = m.parseArgs(["swap", "--table", "logs", "--cutover", String(C), "--free-gb", "812", "--last-dump", "/x.json", "--env", "/e", "--json"]);
    expect(o).toMatchObject({ command: "swap", tables: ["logs"], cutover: C, freeGb: 812, lastDump: "/x.json", env: "/e", json: true, write: false });
    expect(m.parseArgs(["prune", "off", "--write"])).toMatchObject({ command: "prune", pruneValue: "off", write: true });
    const cb = m.parseArgs(["copyback", "--table", "logs"]);
    expect(cb.report).toBe(true);
    expect(m.parseArgs(["copyback", "--table", "logs", "--phase", "suffix,swap", "--write"]).phases).toEqual(["swap", "suffix"]);
  });

  it.each([
    [["frobnicate"], /first argument/],
    [["swap", "--table", "logs,transactions", "--cutover", "84000000"], /exactly one table/],
    [["swap", "--table", "logs"], /needs --cutover/],
    [["constrain", "--table", "all"], /needs --cutover/],
    [["constrain", "--cutover", "84000000"], /needs --table/],
    [["validate", "--table", "blocks"], /unknown table/],
    [["validate", "--table", "logs,logs"], /listed twice/],
    [["constrain", "--table", "all", "--cutover", "84e6"], /must be a number/],
    [["constrain", "--table", "all", "--cutover", "-5"], /positive integer/],
    [["copyback", "--table", "logs", "--write"], /needs --phase/],
    [["copyback", "--table", "logs", "--phase", "all"], /unknown phase/],
    [["validate", "--table", "logs", "--phase", "rest"], /copyback option/],
    [["prune", "maybe"], /on or off/],
    [["leafsql", "--table", "logs"], /leafsql takes one --table and --lo/],
    [["leafsql", "--table", "logs,transactions", "--lo", "85000000"], /leafsql takes one --table and --lo/],
    [["status", "--attempts", "0"], /1..60/],
    [["status", "--frob"], /unknown option/],
  ])("refuses %j", (argv, re) => {
    expect(() => m.parseArgs(argv)).toThrow(re);
  });
});

describe("the gates (design §2.3, amendments A4, A6, A8)", () => {
  it("all open on a healthy catalog", () => {
    expect(ids(m.commonGates(goodFacts(), opts(), T0, C))).toEqual([]);
  });

  it("window: 12:00-20:00Z only, and never the 00:30-05:45Z dump window", () => {
    expect(m.checkWindow(Date.UTC(2026, 9, 8, 11, 59)).ok).toBe(false);
    expect(m.checkWindow(Date.UTC(2026, 9, 8, 12, 0)).ok).toBe(true);
    expect(m.checkWindow(Date.UTC(2026, 9, 8, 19, 59)).ok).toBe(true);
    expect(m.checkWindow(Date.UTC(2026, 9, 8, 20, 0)).ok).toBe(false);
    expect(m.checkWindow(Date.UTC(2026, 9, 8, 2, 0)).detail).toMatch(/dump window/);
  });

  it("refuses while a pg_dump session exists", () => {
    expect(ids(m.commonGates(goodFacts({ dumpSessions: 1 }), opts(), T0, C))).toEqual(["dump"]);
  });

  it("explorer lag > 500, an unreadable head, and a DEX tail that is behind", () => {
    // Explorer lag 501; the DEX tail is 451 behind, inside its gate.
    expect(ids(m.commonGates(goodFacts({ chainHead: HEAD + 501 }), opts(), T0, C))).toEqual(["lag"]);
    expect(m.checkLag(goodFacts({ chainHead: HEAD + 151 }), 150).ok).toBe(false);
    expect(m.checkLag(goodFacts({ chainHead: null })).ok).toBe(false);
    expect(m.checkDex(goodFacts({ dexLastBlock: HEAD - 500 })).ok).toBe(false);
    expect(m.checkDex(goodFacts({ dexLastBlock: null })).ok).toBe(false);
  });

  it("A4: a missing api record, a stale indexer record and a record without the capability each refuse", () => {
    const missingApi = goodFacts();
    delete (missingApi.roster as Record<string, unknown>).api;
    expect(m.checkRoster(missingApi, T0)).toMatchObject({ ok: false, detail: expect.stringMatching(/api: no record/) });
    const staleIndexer = goodFacts();
    staleIndexer.roster.indexer = { updatedAt: T0 - ROLE_ROSTER_STALE_MS - 1, capabilities: ["explorer-storage/2"] };
    expect(m.checkRoster(staleIndexer, T0)).toMatchObject({ ok: false, detail: expect.stringMatching(/indexer: stale/) });
    const oldBuild = goodFacts();
    oldBuild.roster.explorer = { updatedAt: T0 - 1_000, capabilities: [] };
    expect(m.checkRoster(oldBuild, T0)).toMatchObject({ ok: false, detail: expect.stringMatching(/explorer: build lacks explorer-storage\/2/) });
    const skewed = goodFacts();
    skewed.roster.api = { updatedAt: T0 + 120_000, capabilities: ["explorer-storage/2"] };
    expect(m.checkRoster(skewed, T0).ok).toBe(false);
    const garbled = goodFacts();
    (garbled.roster as Record<string, unknown>).api = { unparseable: true };
    expect(m.checkRoster(garbled, T0).ok).toBe(false);
  });

  it("boot DDL: unsafe files, no schema_state row, or a fingerprint this checkout did not apply", () => {
    expect(m.checkBootDdl(goodFacts({ schema: { checkout: "a", applied: "a", problems: ["x: CREATE INDEX"] } })).ok).toBe(false);
    expect(m.checkBootDdl(goodFacts({ schema: { checkout: "a", applied: null, problems: [] } })).ok).toBe(false);
    expect(m.checkBootDdl(goodFacts({ schema: { checkout: "a".repeat(64), applied: "b".repeat(64), problems: [] } })).detail).toMatch(/deploy/);
  });

  it("the manager's status record must be under 10 minutes old", () => {
    expect(m.checkManager(goodFacts({ managerRecordAt: null }), T0).ok).toBe(false);
    expect(m.checkManager(goodFacts({ managerRecordAt: T0 - 10 * 60_000 - 1 }), T0).ok).toBe(false);
    expect(m.checkManager(goodFacts({ managerRecordAt: T0 - 10 * 60_000 }), T0).ok).toBe(true);
  });

  it("floors: fresh while pruning runs, frozen and accepted while the operator paused it, skipped with retention off", () => {
    expect(m.checkFloors(goodFacts({ floors: null }), T0).ok).toBe(false);
    const stale = goodFacts();
    stale.floors.at = T0 / 1000 - 301;
    expect(m.checkFloors(stale, T0).ok).toBe(false);
    expect(m.checkFloors({ ...stale, pruneEnabled: false }, T0)).toMatchObject({ ok: true, detail: expect.stringMatching(/operator pause/) });
    const policy = goodFacts();
    policy.floors.policy = { days: 14, txMult: 2 };
    expect(m.checkFloors(policy, T0).detail).toMatch(/days=14/);
    expect(m.checkFloors(goodFacts({ env: { retentionDays: 0, txMult: 2, holdHours: 72 } }), T0)).toMatchObject({ ok: true, skipped: true });
  });

  it("A6: the derived disk gate reproduces the worked instance and refuses below it", () => {
    const at = (lead: number, hold: number) => m.requiredFreeGb({ c: HEAD + lead, head: HEAD, retentionDays: 7, holdHours: hold, opts: opts({ dumpDelta: 0 }) }).gb;
    // Design §10.4 as amended: about 380-430 GB with no hold, 470-520 GB with the 72 h hold (L 1.4-2.6 d).
    expect(at(1_200_000, 0)).toBeGreaterThanOrEqual(375);
    expect(at(2_200_000, 0)).toBeLessThanOrEqual(435);
    expect(at(1_200_000, 72)).toBeGreaterThanOrEqual(465);
    expect(at(2_200_000, 72)).toBeLessThanOrEqual(525);
    expect(m.checkDisk(goodFacts(), opts({ freeGb: undefined }), C).detail).toMatch(/--free-gb/);
    expect(m.checkDisk(goodFacts(), opts({ freeGb: 400 }), C).ok).toBe(false);
    expect(m.checkDisk(goodFacts(), opts({ freeGb: 940 }), C).ok).toBe(true);
  });

  it("the last dump must have reported ok", () => {
    expect(m.checkLastDump(goodFacts({ lastDump: { status: "failed" } })).ok).toBe(false);
    expect(m.checkLastDump(goodFacts({ lastDump: { error: "ENOENT" } })).ok).toBe(false);
    expect(m.checkLastDump(goodFacts({ lastDump: null })).ok).toBe(false);
  });

  it("per table: plain, only its primary key unique, no dependents, xid age inside 20 days of the freeze budget", () => {
    const f = goodFacts();
    const shape = (extra: Record<string, unknown>) => ids(m.checkTableShape("logs", { ...f.tables.logs, ...extra }, f));
    expect(shape({})).toEqual([]);
    expect(shape({ relkind: "p" })).toEqual(["logs:shape"]);
    expect(shape({ relkind: null })).toEqual(["logs:shape"]);
    expect(shape({ isPartition: true })).toEqual(["logs:shape"]);
    expect(shape({ uniqueIndexes: [{ name: "logs_pkey", primary: true }, { name: "u", primary: false }] })).toEqual(["logs:unique"]);
    expect(shape({ dependents: ["view or rule v_logs"] })).toEqual(["logs:dependents"]);
    // 200 M - 20 x 2 M = 160 M.
    expect(shape({ xidAge: 160_000_000 })).toEqual(["logs:xid"]);
    expect(shape({ xidAge: 159_999_999 })).toEqual([]);
    expect(ids(m.checkTableShape("logs", f.tables.logs, { ...f, xidPerDay: null }))).toEqual(["logs:xid"]);
  });

  it("the CHECK a step needs: present, at --cutover, validated where required", () => {
    const f = goodFacts();
    const need = (check: unknown, req: unknown) => ids(m.checkTableShape("logs", { ...f.tables.logs, check }, f, { requireCheck: req }));
    expect(need(null, { c: C, validated: true })).toEqual(["logs:check"]);
    expect(need({ c: C + W, validated: true }, { c: C, validated: true })).toEqual(["logs:check"]);
    expect(need({ c: C, validated: false }, { c: C, validated: true })).toEqual(["logs:check"]);
    expect(need({ c: C, validated: true }, { c: C, validated: true })).toEqual([]);
  });

  it("A8: constrain refuses C - head < 1,000,000, C - head > 3,000,000 and C % W != 0", () => {
    const f = goodFacts();
    expect(m.checkCutoverBlock(83_000_000, f).detail).toMatch(/< 1,000,000/);
    expect(m.checkCutoverBlock(86_000_000, f).detail).toMatch(/> 3,000,000/);
    expect(m.checkCutoverBlock(84_000_001, f).detail).toMatch(/not a multiple/);
    expect(m.checkCutoverBlock(84_000_000, f).ok).toBe(true);
    expect(m.checkCutoverBlock(85_000_000, f).ok).toBe(true);
    // plan proposes the first multiple of W at or above head + 1.2 M.
    expect(m.planCutover(HEAD, W)).toBe(84_000_000);
    expect(m.planCutover(82_800_000, W)).toBe(84_000_000);
    expect(m.planCutover(82_800_001, W)).toBe(85_000_000);
  });

  it("swap: C - explorerLastBlock >= 200,000, and no old lock holder", () => {
    expect(m.checkSwapMargin(C, goodFacts({ explorerLastBlock: C - 199_999 })).ok).toBe(false);
    expect(m.checkSwapMargin(C, goodFacts({ explorerLastBlock: C - 200_000 })).ok).toBe(true);
    expect(m.checkOldLocks("logs", { oldLockHolders: ["4242 psql AccessShareLock"] }).ok).toBe(false);
  });
});

describe("statements", () => {
  it("constrain and validate are catalog-only on the plain table", () => {
    expect(m.constrainStatement("logs", C)).toBe("ALTER TABLE public.logs ADD CONSTRAINT logs_legacy_range CHECK (block_number < 84000000) NOT VALID");
    expect(m.validateStatement("logs")).toBe("ALTER TABLE public.logs VALIDATE CONSTRAINT logs_legacy_range");
    expect(() => m.constrainStatement("blocks", C)).toThrow(/not an explorer history table/);
  });

  it("swap: catalog only under the lock: rename, keyless parent LIKE legacy, scan-free attach, legacy vacuum off, the legacy key", () => {
    const s: string[] = m.swapStatements("logs", C, W, { floorLo: 77_000_000, swappedAt: 1_791_400_000, acl: [{ grantee: "nest_ro", privilege: "SELECT", grantable: false }] });
    expect(s).toEqual([
      "ALTER TABLE public.logs RENAME TO logs_legacy",
      "CREATE TABLE public.logs (LIKE public.logs_legacy INCLUDING DEFAULTS INCLUDING STORAGE INCLUDING COMPRESSION) PARTITION BY RANGE (block_number)",
      'GRANT SELECT ON public.logs TO "nest_ro"',
      "ALTER TABLE public.logs ATTACH PARTITION public.logs_legacy FOR VALUES FROM (MINVALUE) TO (84000000)",
      "ALTER TABLE public.logs_legacy SET (autovacuum_vacuum_threshold = 2000000000, autovacuum_vacuum_insert_threshold = -1)",
      `INSERT INTO meta (key, value) VALUES ('explorer:partitioning:legacy:logs', '{"c":84000000,"lo":77000000,"swappedAt":1791400000}') ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
    ]);
    // No constraint is copied to the parent, no index is created on it, no leaf is made under the lock.
    expect(s.join("\n")).not.toMatch(/INCLUDING CONSTRAINTS|INCLUDING ALL|INCLUDING INDEXES|CREATE INDEX|ADD CONSTRAINT/);
  });

  it("the first two leaves at C come after the swap, each with the manager's exact DDL", () => {
    const leaves = m.firstLeaves("transactions", C, W);
    expect(leaves.map((l: { name: string; lo: number; hi: number }) => [l.name, l.lo, l.hi])).toEqual([
      ["transactions_p0084", 84_000_000, 85_000_000],
      ["transactions_p0085", 85_000_000, 86_000_000],
    ]);
    for (const l of leaves) {
      expect(l.statements).toEqual(leafCreationStatements({ table: "transactions", name: l.name, lo: l.lo, hi: l.hi }));
    }
  });

  it("A1: abort and copy-back drop the CHECK with IF EXISTS", () => {
    expect(m.dropCheckStatement("logs")).toBe("ALTER TABLE ONLY public.logs DROP CONSTRAINT IF EXISTS logs_legacy_range");
    expect(m.reverseSwapStatements("logs")).toEqual([
      "ALTER TABLE public.logs DETACH PARTITION public.logs_legacy",
      "DROP TABLE public.logs",
      "ALTER TABLE public.logs_legacy RENAME TO logs",
      "ALTER TABLE public.logs DROP CONSTRAINT IF EXISTS logs_legacy_range",
      "ALTER TABLE public.logs RESET (autovacuum_vacuum_threshold, autovacuum_vacuum_insert_threshold)",
      "DELETE FROM meta WHERE key = 'explorer:partitioning:legacy:logs'",
    ]);
    const cb: string[] = m.copybackSwapStatements("transactions", { c: C, s: C + 500_000, phase: "swapped" });
    expect(cb.slice(0, 6)).toEqual([
      "ALTER TABLE public.transactions DETACH PARTITION public.transactions_legacy",
      "ALTER TABLE public.transactions_legacy DROP CONSTRAINT IF EXISTS transactions_legacy_range",
      "ALTER TABLE public.transactions RENAME TO transactions_tail",
      "ALTER TABLE public.transactions_legacy RENAME TO transactions",
      "ALTER TABLE public.transactions RESET (autovacuum_vacuum_threshold, autovacuum_vacuum_insert_threshold)",
      "DELETE FROM meta WHERE key = 'explorer:partitioning:legacy:transactions'",
    ]);
    expect(cb[6]).toMatch(/explorer:partitioning:copyback:transactions/);
  });

  it("A3: copy batches keep today's DO NOTHING; transactions replace only a stale legacy copy", () => {
    expect(m.copyBatchStatement("logs", C, C, C + 20_000)).toBe(
      "INSERT INTO public.logs (tx_hash, log_index, block_number, ts, address, topic0, topic1, topic2, topic3, data, event_name, decoded, decoder) " +
        "SELECT tx_hash, log_index, block_number, ts, address, topic0, topic1, topic2, topic3, data, event_name, decoded, decoder FROM public.logs_tail " +
        "WHERE block_number >= 84000000 AND block_number < 84020000 ORDER BY block_number, log_index ON CONFLICT DO NOTHING",
    );
    expect(m.copyBatchStatement("native_transfers", C, C, C + 1)).toMatch(/ORDER BY block_number, tx_hash ON CONFLICT DO NOTHING$/);
    const tx: string = m.copyBatchStatement("transactions", C, C + 5, C + 10);
    expect(tx).toMatch(/SELECT DISTINCT ON \(hash\) .* FROM public\.transactions_tail WHERE block_number >= 84000005 AND block_number < 84000010 ORDER BY hash, block_number DESC\) AS d ORDER BY block_number, tx_index/);
    expect(tx).toMatch(/ON CONFLICT \(hash\) DO UPDATE SET block_number = excluded\.block_number, .*method_name = excluded\.method_name WHERE transactions\.block_number < 84000000$/);
    expect(tx).toMatch(/status = COALESCE\(excluded\.status, transactions\.status\)/);
    expect(() => m.copyBatchStatement("logs", C, 5, 5)).toThrow(/bad batch/);
  });

  it("A3: S is the lowest live forward watermark at or above C; absent and stopped consumers are ignored", () => {
    expect(m.suffixStart("transactions", C, { explorerRelBlock: C + 900, "explorer:nft_sales_block": C + 700 }, {}, C + 1_000).s).toBe(C + 700);
    expect(m.suffixStart("transactions", C, { explorerRelBlock: C - 10 }, {}, C + 1_000).s).toBe(C);
    const stopped = m.suffixStart("token_transfers", C, { explorerRelBlock: C + 900, "alerts:transfers_block": C + 5 }, { "alerts:transfers_block": 73 * 3600 }, C + 1_000);
    expect(stopped.s).toBe(C + 900);
    expect(stopped.ignored.join(" ")).toMatch(/alerts:transfers_block .*behind/);
    // No consumer at all: nothing has to be copied before the explorer restarts.
    expect(m.suffixStart("native_transfers", C, {}, {}, C + 1_000).s).toBe(C + 1_001);
  });

  it("bounds and CHECK definitions parse the way Postgres prints them (relid-0 deparse)", () => {
    expect(m.parseRangeBound("FOR VALUES FROM (MINVALUE) TO ('84000000')")).toEqual({ lo: null, hi: 84_000_000 });
    expect(m.parseRangeBound("FOR VALUES FROM ('84000000') TO ('85000000')")).toEqual({ lo: 84_000_000, hi: 85_000_000 });
    expect(m.parseRangeBound("DEFAULT")).toEqual({ default: true });
    expect(m.checkUpperLimits(["CHECK ((block_number < 84000000))"])).toEqual([84_000_000]);
    expect(m.checkUpperLimits(["CHECK (((block_number IS NOT NULL) AND (block_number >= '1'::bigint) AND (block_number < '2'::bigint)))"])).toEqual([2]);
  });
});

describe("no secret is printed", () => {
  it("scrubs whole URLs, passwords and an RPC key, and keeps the database name readable", () => {
    const redact = m.makeRedactor([
      "postgres://nest:S3cretPassw0rd@10.203.77.3:5432/nest",
      "https://rpc.example.com/AbCdEf0123456789key",
    ]);
    const line = redact(
      "connect postgres://nest:S3cretPassw0rd@10.203.77.3:5432/nest failed; pw S3cretPassw0rd; GET https://rpc.example.com/AbCdEf0123456789key; key AbCdEf0123456789key; database nest; other postgres://u:p@h/x",
    );
    expect(line).not.toMatch(/S3cretPassw0rd|AbCdEf0123456789key|u:p@/);
    expect(line).toMatch(/database nest/);
  });
});

// ------------------------- whole runs over a fake catalog -------------------------

interface Scenario {
  tables: Record<string, { relkind: string | null; check?: { c: number; validated: boolean } | null; children?: Array<{ name: string; bound: string; pending?: boolean }>; tail?: boolean }>;
  meta: Record<string, string>;
  dumpSessions?: number;
  explorerSessions?: number;
  applied?: string | null;
  rowsAtOrAboveC?: boolean;
  /** Awaited before every statement: lets a test make one take (fake) time. */
  onQuery?: (sql: string) => Promise<void> | void;
}

function healthyScenario(): Scenario {
  const now = T0;
  const roster = (role: string) => JSON.stringify({ role, updatedAt: now - 10_000, capabilities: ["explorer-storage/2"] });
  return {
    tables: { logs: { relkind: "r" }, token_transfers: { relkind: "r" }, native_transfers: { relkind: "r" }, transactions: { relkind: "r" } },
    meta: {
      explorerLastBlock: String(HEAD),
      "explorer:retention_floors": JSON.stringify({ policy: { days: 7, txMult: 2 }, cutoffs: {}, floors: { logs: 77_000_000, token_transfers: 77_000_000, native_transfers: 77_000_000, transactions: 71_000_000 }, at: Math.floor(now / 1000) - 30 }),
      "explorer:prune_enabled": "0",
      "monitor:partitions:explorer": JSON.stringify({ updatedAt: now - 60_000 }),
      "monitor:roster:explorer": roster("explorer"),
      "monitor:roster:api": roster("api"),
      "monitor:roster:indexer": roster("indexer"),
    },
    applied: undefined,
  };
}

/** A fake pg client: answers the script's catalog reads from `sc`, records every statement. */
function fakeDb(sc: Scenario, fingerprint: string) {
  const statements: string[] = [];
  let xid = 1_000_000;
  const oids: Record<string, number> = { logs: 11, token_transfers: 12, native_transfers: 13, transactions: 14 };
  const rows = (r: unknown[]) => ({ rows: r, rowCount: r.length });
  const db = {
    statements,
    async query(sql: string, params: unknown[] = []) {
      statements.push(sql);
      await sc.onQuery?.(sql);
      if (/pg_snapshot_xmax/.test(sql)) return rows([{ x: String((xid += 25)) }]);
      if (/current_database\(\) AS db/.test(sql)) return rows([{ db: "nest", v: "16.15", fma: "200000000" }]);
      if (/FROM meta WHERE key = ANY/.test(sql)) {
        const keys = params[0] as string[];
        return rows(keys.filter((k) => k in sc.meta).map((k) => ({ key: k, value: sc.meta[k] })));
      }
      if (/FROM meta WHERE key = \$1/.test(sql)) return rows((params[0] as string) in sc.meta ? [{ value: sc.meta[params[0] as string] }] : []);
      if (/FROM dex_meta WHERE key = \$1/.test(sql)) return rows([{ value: String(HEAD + 20) }]);
      if (/max\(number\)/.test(sql)) return rows([{ n: String(HEAD) }]);
      if (/pg\\_dump/.test(sql)) return rows([{ n: sc.dumpSessions ?? 0 }]);
      if (/application_name = ANY/.test(sql)) return rows([{ n: sc.explorerSessions ?? 4 }]);
      if (/AS legacy_oid/.test(sql)) {
        const names = params[0] as string[];
        return rows(
          names.map((name) => {
            const t = sc.tables[name];
            return {
              name,
              oid: t.relkind ? oids[name] : null,
              relkind: t.relkind,
              is_partition: false,
              xid_age: t.relkind === "r" ? "5000000" : null,
              rls: false,
              check_oid: t.check ? 100 + oids[name] : null,
              check_validated: t.check?.validated ?? null,
              legacy_oid: null,
              tail_oid: t.tail ? 200 + oids[name] : null,
            };
          }),
        );
      }
      if (/pg_get_constraintdef/.test(sql)) {
        const name = Object.keys(oids).find((n) => 100 + oids[n] === params[0])!;
        return rows([{ def: `CHECK ((block_number < ${sc.tables[name].check!.c}))` }]);
      }
      if (/x\.indisunique/.test(sql)) return rows([{ name: "pkey", primary: true }]);
      if (/pg_trigger/.test(sql)) return rows([]);
      if (/aclexplode/.test(sql)) return rows([]);
      if (/pg_locks/.test(sql)) return rows([]);
      if (/pg_get_expr\(ch\.relpartbound, 0\)/.test(sql)) {
        const name = Object.keys(oids).find((n) => oids[n] === params[0]);
        const t = name ? sc.tables[name] : undefined;
        return rows((t?.children ?? []).map((ch, i) => ({ oid: String(500 + i), name: ch.name, relkind: "r", pending: ch.pending ?? false, bound: ch.bound, tuples: "0" })));
      }
      if (/FROM schema_state/.test(sql)) return rows(sc.applied === null ? [] : [{ fingerprint: sc.applied ?? fingerprint }]);
      if (/SELECT EXISTS \(SELECT 1 FROM public\./.test(sql)) return rows([{ x: sc.rowsAtOrAboveC ?? false }]);
      if (/to_regclass\('public\.' \|\| n\)/.test(sql)) return rows([]);
      return rows([]);
    },
    async end() {},
  };
  return db;
}

async function run(argv: string[], sc: Scenario, extra: Record<string, unknown> = {}) {
  const files = m.SCHEMA_FILES.map((name: string) => ({ name, sql: readFileSync(join(SCHEMA_DIR, name), "utf8") }));
  const db = fakeDb(sc, m.schemaFingerprint(files));
  const out: string[] = [];
  const err: string[] = [];
  let mono = 0;
  const code = await m.main(argv, {
    out: (s: string) => out.push(s),
    err: (s: string) => err.push(s),
    nowMs: () => T0 + mono,
    monotonicMs: () => mono,
    sleep: async (ms: number) => {
      mono += ms;
    },
    processEnv: {
      EXPLORER_DB_BACKEND: "postgres",
      EXPLORER_DATABASE_URL: "postgres://nest:pw-not-printed-123@127.0.0.1:5432/nest",
      DEX_DB_BACKEND: "postgres",
      DEX_DATABASE_URL: "postgres://nest:pw-not-printed-123@127.0.0.1:5432/nest",
      RPC_URL: "http://127.0.0.1:8547",
      EXPLORER_RETENTION_DAYS: "7",
    },
    connect: async () => db,
    fetchJson: async () => ({ result: "0x" + (HEAD + 100).toString(16) }),
    readFile: (p: string) => (p.endsWith("last-dump.json") ? JSON.stringify({ status: "ok", finishedAt: "2026-10-08T02:39:00Z" }) : readFileSync(p, "utf8")),
    schemaDir: SCHEMA_DIR,
    ...extra,
  });
  return { code, out: out.join("\n"), err: err.join("\n"), db };
}

describe("dry runs through main() over a fake catalog", () => {
  it("constrain --table all prints the four statements, changes nothing, and exits 0", async () => {
    const sc = healthyScenario();
    const r = await run(["constrain", "--table", "all", "--cutover", String(C), "--free-gb", "900", "--env", "/nonexistent"], sc);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/PASS {2}cutover/);
    for (const t of ["native_transfers", "token_transfers", "logs", "transactions"]) {
      expect(r.out).toContain(`ALTER TABLE public.${t} ADD CONSTRAINT ${t}_legacy_range CHECK (block_number < 84000000) NOT VALID;`);
    }
    expect(r.out).toMatch(/DRY RUN: 4 statement\(s\) would run/);
    expect(r.db.statements.filter((s) => /^(ALTER|BEGIN|LOCK|INSERT|DROP|CREATE)/.test(s))).toEqual([]);
    expect(r.out).not.toMatch(/pw-not-printed-123/);
  });

  it("refuses with the failing gate named, and exits 1, when a roster record is stale", async () => {
    const sc = healthyScenario();
    sc.meta["monitor:roster:api"] = JSON.stringify({ updatedAt: T0 - 600_000, capabilities: ["explorer-storage/2"] });
    const r = await run(["constrain", "--table", "logs", "--cutover", String(C), "--free-gb", "900", "--env", "/nonexistent"], sc);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/FAIL {2}roster +api: stale/);
    expect(r.out).toMatch(/REFUSED: .*roster/);
  });

  it("refuses inside the dump window and while pg_dump runs", async () => {
    const sc = healthyScenario();
    sc.dumpSessions = 2;
    const r = await run(["constrain", "--table", "logs", "--cutover", String(C), "--free-gb", "900", "--env", "/nonexistent"], sc, { nowMs: () => Date.UTC(2026, 9, 8, 2, 0) });
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/FAIL {2}window +02:00Z is inside the 00:30-05:45Z dump window/);
    expect(r.out).toMatch(/FAIL {2}dump +2 pg_dump session/);
  });

  it("an already-constrained table at the same C is a no-op; a different C refuses", async () => {
    const sc = healthyScenario();
    sc.tables.logs.check = { c: C, validated: true };
    sc.tables.native_transfers.check = { c: C + W, validated: false };
    const r = await run(["constrain", "--table", "logs,native_transfers", "--cutover", String(C), "--free-gb", "900", "--env", "/nonexistent"], sc);
    expect(r.out).toMatch(/logs: logs_legacy_range already at C=84,000,000/);
    expect(r.out).toMatch(/FAIL {2}native_transfers:check +native_transfers_legacy_range exists at C=85,000,000/);
    expect(r.code).toBe(1);
  });

  it("swap dry run shows the catalog-only transaction, then the two leaves; a NOT VALID CHECK refuses", async () => {
    const sc = healthyScenario();
    sc.tables.native_transfers.check = { c: C, validated: true };
    const ok = await run(["swap", "--table", "native_transfers", "--cutover", String(C), "--free-gb", "900", "--env", "/nonexistent"], sc);
    expect(ok.out).toContain("ALTER TABLE public.native_transfers ATTACH PARTITION public.native_transfers_legacy FOR VALUES FROM (MINVALUE) TO (84000000);");
    expect(ok.out).toContain("ALTER TABLE public.native_transfers ATTACH PARTITION public.native_transfers_p0085 FOR VALUES FROM (85000000) TO (86000000);");
    // The leaves are printed after the swap transaction's COMMIT, not inside it.
    const commit = ok.out.indexOf("    COMMIT;");
    expect(commit).toBeGreaterThan(ok.out.indexOf("ATTACH PARTITION public.native_transfers_legacy"));
    expect(ok.out.indexOf("CREATE TABLE public.native_transfers_p0084")).toBeGreaterThan(commit);
    expect(ok.out).toMatch(/DRY RUN/);
    expect(ok.code).toBe(0);
    sc.tables.native_transfers.check = { c: C, validated: false };
    const bad = await run(["swap", "--table", "native_transfers", "--cutover", String(C), "--free-gb", "900", "--env", "/nonexistent"], sc);
    expect(bad.code).toBe(1);
    expect(bad.out).toMatch(/native_transfers_legacy_range is NOT VALID/);
  });

  it("validate --write times the VALIDATE statement itself, not the lag watcher's poll interval", async () => {
    const sc = healthyScenario();
    sc.tables.logs.check = { c: C, validated: false };
    // A clock that moves only when a sleep resolves (a macrotask later) or when VALIDATE "scans".
    let clock = 0;
    sc.onQuery = (sql) => {
      if (/VALIDATE CONSTRAINT/.test(sql)) clock += 1_234;
    };
    const r = await run(["validate", "--table", "logs", "--free-gb", "900", "--env", "/nonexistent", "--write", "--json"], sc, {
      monotonicMs: () => clock,
      nowMs: () => T0 + clock,
      sleep: (ms: number) =>
        new Promise<void>((resolve) =>
          setImmediate(() => {
            clock += ms;
            resolve();
          }),
        ),
    });
    expect(r.code).toBe(0);
    const doc = JSON.parse(r.out);
    expect(doc.result.timings.logs).toMatchObject({ ms: 1_234, attempts: 1 });
    // The watcher sleeps in 500 ms slices: once VALIDATE returns, at most one slice is still owed.
    expect(doc.result.timings.logs.totalMs).toBeLessThanOrEqual(1_234 + 500);
    const v = r.db.statements.indexOf("ALTER TABLE public.logs VALIDATE CONSTRAINT logs_legacy_range");
    expect(r.db.statements.slice(v - 2, v)).toEqual(["SET lock_timeout = '30s'", "SET statement_timeout = '3h'"]);
    expect(r.db.statements.slice(v + 1)).toEqual(expect.arrayContaining(["RESET lock_timeout", "RESET statement_timeout"]));
  });

  it("abort is state-aware: drop the CHECK on a plain table, reverse a swap before C, refuse after C", async () => {
    const sc = healthyScenario();
    sc.tables.logs.check = { c: C, validated: false };
    sc.tables.native_transfers = { relkind: "p", children: [{ name: "native_transfers_legacy", bound: "FOR VALUES FROM (MINVALUE) TO ('84000000')" }, { name: "native_transfers_p0084", bound: "FOR VALUES FROM ('84000000') TO ('85000000')" }] };
    const r = await run(["abort", "--table", "logs,native_transfers", "--env", "/nonexistent"], sc);
    expect(r.out).toContain("ALTER TABLE ONLY public.logs DROP CONSTRAINT IF EXISTS logs_legacy_range;");
    expect(r.out).toContain("ALTER TABLE public.native_transfers DETACH PARTITION public.native_transfers_legacy;");
    expect(r.out).toMatch(/pm2 restart nest-explorer/);
    expect(r.code).toBe(0);
    sc.tables.native_transfers.children![0].bound = "FOR VALUES FROM (MINVALUE) TO ('82000000')";
    const late = await run(["abort", "--table", "native_transfers", "--env", "/nonexistent"], sc);
    expect(late.code).toBe(1);
    expect(late.out).toMatch(/use copyback/);
  });

  it("copyback without --phase is a report: it always exits 0 and never writes", async () => {
    const sc = healthyScenario();
    sc.tables.logs = { relkind: "p", children: [{ name: "logs_legacy", bound: "FOR VALUES FROM (MINVALUE) TO ('82000000')" }, { name: "logs_p0082", bound: "FOR VALUES FROM ('82000000') TO ('83000000')" }] };
    const r = await run(["copyback", "--table", "logs", "--env", "/nonexistent"], sc);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/S = /);
    expect(r.out).toMatch(/REPORT ONLY/);
    expect(r.out).toMatch(/would refuse now: .*nest-explorer session/);
    expect(r.db.statements.filter((s) => /^(ALTER|BEGIN|LOCK|INSERT|DROP|CREATE)/.test(s))).toEqual([]);
  });

  it("copyback --phase swap refuses with exit 10 while the explorer is connected", async () => {
    const sc = healthyScenario();
    sc.tables.logs = { relkind: "p", children: [{ name: "logs_legacy", bound: "FOR VALUES FROM (MINVALUE) TO ('82000000')" }] };
    const r = await run(["copyback", "--table", "logs", "--phase", "swap,suffix", "--env", "/nonexistent"], sc);
    expect(r.code).toBe(10);
    expect(r.out).toMatch(/FAIL {2}explorer-stopped/);
  });

  it("plan prints C, the existing CHECKs and the A6 disk gate", async () => {
    const sc = healthyScenario();
    sc.tables.logs.check = { c: 85_000_000, validated: false };
    const r = await run(["plan", "--env", "/nonexistent", "--free-gb", "300"], sc);
    expect(r.out).toMatch(/C = 84000000 {3}\(indexed head 82,300,000 \+ 1,700,000/);
    expect(r.out).toMatch(/existing logs_legacy_range: C = 85,000,000 \(NOT VALID\) {2}<- differs/);
    expect(r.out).toMatch(/required_free = \d+ GB/);
    expect(r.out).toMatch(/FAIL {2}disk/);
  });

  it("leafsql prints the manager's exact leaf transaction and refuses a taken or unaligned bound", async () => {
    const sc = healthyScenario();
    sc.tables.logs = { relkind: "p", children: [{ name: "logs_legacy", bound: "FOR VALUES FROM (MINVALUE) TO ('84000000')" }, { name: "logs_p0084", bound: "FOR VALUES FROM ('84000000') TO ('85000000')" }] };
    const ok = await run(["leafsql", "--table", "logs", "--lo", "85000000", "--env", "/nonexistent"], sc);
    expect(ok.code).toBe(0);
    for (const s of leafCreationStatements({ table: "logs", name: "logs_p0085", lo: 85_000_000, hi: 86_000_000 })) expect(ok.out).toContain(`${s};`);
    expect(ok.out).toMatch(/BEGIN;[\s\S]*SET LOCAL lock_timeout = '3s';[\s\S]*COMMIT;/);
    expect(ok.db.statements.filter((s) => /^(ALTER|BEGIN|CREATE|INSERT|DROP|LOCK)/.test(s))).toEqual([]);
    const taken = await run(["leafsql", "--table", "logs", "--lo", "84000000", "--env", "/nonexistent"], sc);
    expect(taken.code).toBe(1);
    expect(taken.out).toMatch(/logs_p0084 .* already covers/);
    const legacyRange = await run(["leafsql", "--table", "logs", "--lo", "83000000", "--env", "/nonexistent"], sc);
    expect(legacyRange.out).toMatch(/logs_legacy .* already covers/);
    const unaligned = await run(["leafsql", "--table", "logs", "--lo", "85000001", "--env", "/nonexistent"], sc);
    expect(unaligned.out).toMatch(/not a multiple/);
    const plain = await run(["leafsql", "--table", "transactions", "--lo", "85000000", "--env", "/nonexistent"], sc);
    expect(plain.out).toMatch(/not partitioned/);
  });

  it("a usage error exits 2 without connecting", async () => {
    const r = await run(["swap", "--table", "logs"], healthyScenario(), {
      connect: async () => {
        throw new Error("must not connect");
      },
    });
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/needs --cutover/);
  });
});

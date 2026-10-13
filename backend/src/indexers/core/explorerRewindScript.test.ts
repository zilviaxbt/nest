import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { parseTransferAmount } from "../../database/repositories/explorer/balanceDeltas";
import { aggregate1155Deltas, NFT_BURN_ADDRESSES } from "../../database/repositories/explorer/NftRepository";
import type { StoredNft1155Transfer } from "../../types";
import { DEX_LIVE_LAG_RESUME_BLOCKS, DEX_LIVE_LAG_YIELD_BLOCKS } from "../../indexer/dexLivePriority";
import { META_EXPLORER_LAST_BLOCK } from "./CoreIndexer";
import { META_REL_BLOCK } from "./relationshipCoverage";
import { RelationshipDeltaAccumulator } from "./relationshipDeltas";

/**
 * scripts/explorer-rewind.mjs: the pure pieces, the mirrored SQL and arithmetic
 * against the app's own code, and the orchestration over a recording client.
 */

const BACKEND = join(__dirname, "..", "..", "..");
const SCRIPT = join(BACKEND, "scripts", "explorer-rewind.mjs");
const REPOS = join(BACKEND, "src", "database", "repositories", "explorer", "PgExplorerRepositories.ts");
let m: any;
beforeAll(async () => {
  m = await import(pathToFileURL(SCRIPT).href);
});

const norm = (sql: string) => sql.trim().replace(/\s+/g, " ");
/** The first template literal in `src` after `marker` (the marker sits before the literal). */
function templateAfter(src: string, marker: string): string {
  const at = src.indexOf(marker);
  if (at < 0) throw new Error(`marker not found: ${marker}`);
  const open = src.indexOf("`", at);
  const close = src.indexOf("`", open + 1);
  return src.slice(open + 1, close);
}
/** The template literal in `src` that contains the first `marker` after `after`. */
function templateAround(src: string, marker: string, after: string): string {
  const start = src.indexOf(after);
  if (start < 0) throw new Error(`marker not found: ${after}`);
  const at = src.indexOf(marker, start);
  if (at < 0) throw new Error(`marker not found: ${marker}`);
  const open = src.lastIndexOf("`", at);
  const close = src.indexOf("`", at);
  return src.slice(open + 1, close);
}

describe("scripts/explorer-rewind.mjs: what it mirrors", () => {
  const repos = readFileSync(REPOS, "utf8");

  it("reads relationship aggregates with aggregateTxRange's and aggregateTransferRange's own SQL", () => {
    expect(norm(m.SQL.REL_TX_AGG)).toBe(norm(templateAfter(repos, "async aggregateTxRange(")));
    expect(norm(m.SQL.REL_TRANSFER_AGG)).toBe(norm(templateAfter(repos, "async aggregateTransferRange(")));
  });

  it("restores with the writers' own upserts", () => {
    const relConflict = norm(templateAround(repos, "ON CONFLICT(src, dst) DO UPDATE SET", "class PgRelationshipRepository")).split("ON CONFLICT")[1];
    expect(norm(m.SQL.REL_RESTORE("(x)")).split("ON CONFLICT")[1]).toBe(relConflict);
    const addrConflict = norm(templateAround(repos, "ON CONFLICT(address) DO UPDATE SET", "public async touchMany(")).split("ON CONFLICT")[1];
    expect(norm(m.SQL.ADDRESS_RESTORE("(x)")).split("ON CONFLICT")[1]).toBe(addrConflict);
    const balConflict = norm(templateAround(repos, "ON CONFLICT(token, address) DO UPDATE SET balance", "public async applyBalanceDeltas("));
    expect(norm(m.SQL.BALANCES_RESTORE("(x)"))).toContain(balConflict);
    expect(norm(m.SQL.META_SET)).toBe(norm(templateAfter(repos, "public async set(key: string, value: string)")));
  });

  it("sets nft_tokens owners with the columns upsertTransfers writes", () => {
    const app = norm(templateAround(repos, "ON CONFLICT(contract, token_id) DO UPDATE SET\n          owner", "public async upsertTransfers("));
    for (const col of ["owner", "last_block", "last_log_index", "last_ts"]) {
      expect(app).toContain(`${col} = excluded.${col}`);
      expect(norm(m.SQL.NFT_TOKENS_SET("(x)"))).toContain(`${col} = d.${col}`);
    }
  });

  it("uses the app's cursor keys, burn addresses and DEX gate thresholds", () => {
    expect(m.META_EXPLORER_LAST_BLOCK).toBe(META_EXPLORER_LAST_BLOCK);
    expect(m.META_REL_BLOCK).toBe(META_REL_BLOCK);
    const normalizer = readFileSync(join(BACKEND, "src", "nft", "NftSaleNormalizer.ts"), "utf8");
    expect(normalizer).toContain(`"${m.META_NFT_SALES_BLOCK}"`);
    const stats = readFileSync(join(BACKEND, "src", "nft", "NftStatsJob.ts"), "utf8");
    expect(stats).toContain(`"${m.META_NFT_STATS_LAST_SEEN}"`);
    expect(stats).toContain(`"${m.META_NFT_STATS_LAST_EDGE}"`);
    const iface = readFileSync(join(BACKEND, "src", "database", "repositories", "explorer", "IExplorerRepositories.ts"), "utf8");
    expect(iface).toContain(`"${m.META_DELTA_FLOOR}"`);
    expect([...m.NFT_BURN_ADDRESSES]).toEqual([...NFT_BURN_ADDRESSES]);
    expect(m.DEX_LAG_YIELD_BLOCKS).toBe(DEX_LIVE_LAG_YIELD_BLOCKS);
    expect(m.DEX_LAG_RESUME_BLOCKS).toBe(DEX_LIVE_LAG_RESUME_BLOCKS);
  });

  it("folds relationship aggregates as RelationshipDeltaAccumulator does, on 200 random sets", () => {
    let seed = 11;
    const rand = () => ((seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648);
    const addr = () => `0x${(1 + Math.floor(rand() * 5)).toString(16).padStart(40, "0")}`;
    for (let round = 0; round < 200; round++) {
      const txAggs = Array.from({ length: Math.floor(rand() * 8) }, () => ({
        src: addr(), dst: addr(), tx: String(1 + Math.floor(rand() * 5)),
        success: String(Math.floor(rand() * 3)), fail: String(Math.floor(rand() * 2)),
        nativeVal: rand() < 0.2 ? null : rand() * 1e21, calls: String(Math.floor(rand() * 4)),
        firstTs: 1, lastTs: 2,
      }));
      const ttAggs = Array.from({ length: Math.floor(rand() * 8) }, () => ({
        src: addr(), dst: addr(), tt: String(1 + Math.floor(rand() * 5)), firstTs: 1, lastTs: 2,
      }));
      const app = new RelationshipDeltaAccumulator();
      app.addTxAggs(txAggs.map((r) => ({ ...r, tx: Number(r.tx), success: Number(r.success), fail: Number(r.fail), calls: Number(r.calls) })));
      app.addTransferAggs(ttAggs.map((r) => ({ ...r, tt: Number(r.tt) })));
      const expected = new Map(app.toArray().map((d) => [`${d.src}|${d.dst}`, d]));
      const ours = m.foldRelationshipAggs(txAggs, ttAggs);
      expect(ours.length, `round ${round}`).toBe(expected.size);
      for (const d of ours) {
        const e = expected.get(`${d.src}|${d.dst}`)!;
        expect(e, `round ${round} ${d.src}->${d.dst}`).toBeDefined();
        expect([d.tx, d.success, d.fail, d.calls, d.tt, d.native.toString()]).toEqual([
          e.txCount, e.successCount, e.failCount, e.contractCalls, e.tokenTransferCount, e.nativeValue,
        ]);
      }
    }
  });

  it("skips aggregate rows without a destination, as the accumulator does", () => {
    const noDst = { src: "0xa", dst: null, tx: "1", success: "1", fail: "0", nativeVal: 5, calls: "0", firstTs: 1, lastTs: 1 };
    expect(m.foldRelationshipAggs([noDst], [{ src: "0xa", dst: null, tt: "1", firstTs: 1, lastTs: 1 }])).toEqual([]);
  });

  it("parses transfer amounts as parseTransferAmount does, for decimal strings", () => {
    // The SQL: CASE WHEN btrim(amount) ~ '^-?[0-9]+(\.[0-9]*)?$' THEN trunc(btrim(amount)::numeric) END
    const sqlRule = (raw: string): bigint | null => {
      const s = raw.replace(/^ +| +$/g, "");
      return /^-?[0-9]+(\.[0-9]*)?$/.test(s) ? BigInt(s.split(".")[0]) : null;
    };
    expect(m.SQL.BALANCE_DELTAS).toContain("btrim(amount) ~ '^-?[0-9]+(\\.[0-9]*)?$'");
    expect(m.SQL.BALANCE_DELTAS).toContain("trunc(btrim(amount)::numeric)");
    for (const s of ["0", "1", "123456789012345678901234567890", "12.9", "-5.5", "-7", "abc", "", "1e5", "1.", " 3", "3 "]) {
      const app = parseTransferAmount(s);
      const ours = sqlRule(s);
      if (app === null || app === 0n) expect(ours === null || ours === 0n, s).toBe(true);
      else expect(ours, s).toBe(app);
    }
  });

  it("nets ERC-1155 legs as aggregate1155Deltas does", () => {
    const burn = new Set<string>(NFT_BURN_ADDRESSES);
    const sqlRule = (rows: StoredNft1155Transfer[]) => {
      const out = new Map<string, bigint>();
      for (const r of rows) {
        if (!/^[0-9]+$/.test(r.amount) || BigInt(r.amount) === 0n) continue;
        const amt = BigInt(r.amount);
        if (!burn.has(r.to)) out.set(`${r.contract}|${r.tokenId}|${r.to}`, (out.get(`${r.contract}|${r.tokenId}|${r.to}`) ?? 0n) + amt);
        if (!burn.has(r.from)) out.set(`${r.contract}|${r.tokenId}|${r.from}`, (out.get(`${r.contract}|${r.tokenId}|${r.from}`) ?? 0n) - amt);
      }
      return new Map([...out].filter(([, v]) => v !== 0n));
    };
    const A = "0x000000000000000000000000000000000000000a";
    const B = "0x000000000000000000000000000000000000000b";
    const Z = NFT_BURN_ADDRESSES[0];
    const row = (from: string, to: string, amount: string, i: number): StoredNft1155Transfer =>
      ({ txHash: `0x${i}`, logIndex: i, transferIndex: 0, blockNumber: 10 + i, ts: 100 + i, contract: "0xc", tokenId: "7", from, to, amount });
    const rows = [row(Z, A, "5", 1), row(A, B, "2", 2), row(B, Z, "1", 3), row(A, A, "4", 4), row(A, B, "0", 5), row(A, B, "x", 6), row(B, A, "2", 7)];
    const app = new Map(aggregate1155Deltas(rows).filter((d) => d.delta !== 0n).map((d) => [`${d.contract}|${d.tokenId}|${d.owner}`, d.delta]));
    expect(sqlRule(rows)).toEqual(app);
    expect(m.SQL.NFT_1155_DELTAS).toContain("<> ALL($3)");
    expect(m.SQL.NFT_1155_DELTAS).toContain("amount ~ '^[0-9]+$' AND amount::numeric <> 0");
  });

  it("counts address touches as persistWindow does: a sent per from, a recv per non-null to, a created per creator", () => {
    const sql = norm(m.SQL.ADDRESS_DELTAS);
    expect(sql).toContain("COUNT(*) AS n FROM tx GROUP BY from_addr");
    expect(sql).toContain("FROM tx WHERE to_addr IS NOT NULL GROUP BY to_addr");
    expect(sql).toContain("FROM contract_creations WHERE block_number BETWEEN $1 AND $2 GROUP BY lower(creator)");
    expect(sql).toContain("lower(from_addr)");
  });
});

describe("scripts/explorer-rewind.mjs: the pure pieces", () => {
  it("knows the dump window's edges", () => {
    const at = (h: number, mi: number, s = 0) => new Date(Date.UTC(2026, 9, 13, h, mi, s));
    expect(m.inDumpWindow(at(0, 29, 59))).toBe(false);
    expect(m.inDumpWindow(at(0, 30))).toBe(true);
    expect(m.inDumpWindow(at(5, 45, 59))).toBe(true);
    expect(m.inDumpWindow(at(5, 46))).toBe(false);
  });

  it("plans consecutive batches", () => {
    expect(m.planBatches(10, 29, 10)).toEqual([[10, 19], [20, 29]]);
    expect(m.planBatches(10, 25, 10)).toEqual([[10, 19], [20, 25]]);
    expect(m.planBatches(10, 9, 10)).toEqual([]);
  });

  it("round-trips CSV fields with commas, quotes and empties", () => {
    const row = ["a,b", 'say "hi"', "", "plain", "0"];
    const line = row.map(m.csvField).join(",");
    expect(m.parseCsvLine(line)).toEqual(row);
    expect(m.parseCsvLine("x,y,")).toEqual(["x", "y", ""]);
    expect(m.parseCsvLine("x")).toEqual(["x"]);
  });

  it("numbers VALUES placeholders with their casts", () => {
    expect(m.valuesList(2, ["text", "numeric"])).toBe("($1::text, $2::numeric), ($3::text, $4::numeric)");
    expect(m.chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
  });

  it("parses its arguments and refuses contradictions", () => {
    expect(m.parseArgs(["--to", "5"]).to).toBe(5);
    expect(m.parseArgs(["--to", "5", "--write", "--dir", "/x"]).write).toBe(true);
    expect(m.parseArgs(["--undo", "/x"]).undo).toBe("/x");
    expect(() => m.parseArgs([])).toThrow(/--to/);
    expect(() => m.parseArgs(["--undo", "/x", "--to", "5"])).toThrow(/drop --to/);
    expect(() => m.parseArgs(["--to", "5", "--expect-hash", "0x12"])).toThrow(/32-byte/);
    expect(() => m.parseArgs(["--to", "5", "--max-block", "5"])).toThrow(/above --to/);
    expect(() => m.parseArgs(["--to", "5", "--bogus"])).toThrow(/unknown/);
    expect(m.usage()).toContain("--undo");
  });

  it("maps outcomes to exit codes", () => {
    expect(m.exitCodeFor({})).toBe(0);
    expect(m.exitCodeFor({ error: new m.RefusedError("x") })).toBe(2);
    expect(m.exitCodeFor({ error: new m.StoppedError("x", "window") })).toBe(3);
    expect(m.exitCodeFor({ error: new Error("x") })).toBe(4);
  });

  it("holds the DEX gate above 500, resumes at 350, and fails closed after 5 unreadable probes", async () => {
    const lags: Array<number | Error> = [];
    const log: string[] = [];
    const gate = m.makeDexGate({
      fetchJson: async () => {
        const v = lags.shift();
        if (v instanceof Error) throw v;
        return { chain: { pipelines: { dex: { watermark: 1000, sourceHead: 1000 + (v ?? 0), state: "live" } } } };
      },
      sleep: async () => {},
      now: () => new Date(Date.UTC(2026, 9, 13, 12, 0, 0)),
      log: (l: string) => log.push(l),
      gateSleepMs: 1,
    });
    lags.push(600, 400, 360, 300);
    await gate();
    expect(lags).toEqual([]);
    expect(log.filter((l) => l.includes("holding"))).toHaveLength(1);
    expect(log.filter((l) => l.includes("resuming"))).toHaveLength(1);
    lags.push(10);
    await gate();
    lags.push(...Array.from({ length: 5 }, () => new Error("down")));
    await expect(gate()).rejects.toThrow(/unmeasurable 5 times/);
    const inWindow = m.makeDexGate({ fetchJson: async () => ({}), sleep: async () => {}, now: () => new Date(Date.UTC(2026, 9, 13, 1, 0, 0)), log: () => {}, gateSleepMs: 1 });
    await expect(inWindow()).rejects.toBeInstanceOf(m.StoppedError);
  });

  it("reads the explorer role's pm2 status, or null where pm2 cannot be read", () => {
    const jlist = (status: string) => () => JSON.stringify([{ name: "nest-api", pm2_env: { status: "online" } }, { name: "nest-explorer", pm2_env: { status } }]);
    expect(m.explorerProcessStatus(jlist("online"))).toBe("online");
    expect(m.explorerProcessStatus(jlist("stopped"))).toBe("stopped");
    expect(m.explorerProcessStatus(() => "[]")).toBe("absent");
    expect(m.explorerProcessStatus(() => { throw new Error("no pm2"); })).toBeNull();
  });
});

// ------------------------------ the run, recorded ------------------------------

const TO = 86_103_572;
const HI = 86_103_581;
const HASH_TO = "0x93d8b54cd6e3c6c066af5f31fa56c41ef58373f7ba4a58f03a0ccaba91e58674";

interface Fixture {
  meta: Record<string, string>;
  hi: number;
  seqScanOn?: string[];
  balanceRows?: string[][];
  addressRows?: string[][];
  nft1155Rows?: string[][];
  nftTokensRows?: any[];
  nftPrevRows?: any[];
  relTxRows?: any[];
  relTtRows?: any[];
  blocksInRange?: string;
}

/** A recording client that answers the script's reads and counts the VALUES rows of its writes. */
function fakeClient(f: Fixture) {
  const sql: string[] = [];
  const params: any[][] = [];
  const explain = (table: string) => ({
    rows: [{ "QUERY PLAN": [{ Plan: { "Node Type": "ModifyTable", Plans: [{ "Node Type": f.seqScanOn?.includes(table) ? "Seq Scan" : "Index Scan", "Relation Name": table, "Plan Rows": 3 }] } }] }],
  });
  const client = {
    sql,
    params,
    async query(q: string, p?: any[]) {
      sql.push(q);
      params.push(p ?? []);
      const n = norm(q);
      if (n.startsWith("SELECT key, value FROM meta")) return { rows: (p![0] as string[]).filter((k) => f.meta[k] !== undefined).map((k) => ({ key: k, value: f.meta[k] })) };
      if (n.startsWith("SELECT MAX(number)")) return { rows: [{ hi: String(f.hi) }] };
      if (n.startsWith("SELECT number, hash, parent_hash")) {
        return { rows: [{ number: String(TO), hash: HASH_TO, parent_hash: "0xaa" }, { number: String(TO + 1), hash: "0xbad", parent_hash: HASH_TO }] };
      }
      if (n.startsWith("EXPLAIN")) return explain(/FROM (\w+)/.exec(n)![1]);
      if (n.startsWith("SELECT COUNT(*) AS n FROM blocks") && f.blocksInRange !== undefined) return { rows: [{ n: f.blocksInRange }] };
      if (n.startsWith("SELECT COUNT(*) AS n FROM")) return { rows: [{ n: "3" }] };
      if (n.startsWith("WITH t AS ( SELECT token, from_addr, to_addr")) return { rows: (f.balanceRows ?? []).map(([token, address, delta]) => ({ token, address, delta })) };
      if (n.startsWith("WITH tx AS")) return { rows: (f.addressRows ?? []).map(([address, sent, recv, created]) => ({ address, sent, recv, created })) };
      if (n.startsWith("WITH t AS ( SELECT contract, token_id")) return { rows: (f.nft1155Rows ?? []).map(([contract, token_id, owner, delta]) => ({ contract, token_id, owner, delta })) };
      if (n.startsWith("SELECT contract, token_id, owner, last_block")) return { rows: f.nftTokensRows ?? [] };
      if (n.startsWith("SELECT DISTINCT ON")) return { rows: f.nftPrevRows ?? [] };
      if (n.includes('AS "nativeVal"')) return { rows: f.relTxRows ?? [] };
      if (n.includes("COUNT(*) AS tt")) return { rows: f.relTtRows ?? [] };
      if (n.startsWith("UPDATE") || n.startsWith("DELETE FROM address_relationships r USING") || n.startsWith("DELETE FROM nft_tokens t USING")) {
        return { rowCount: (q.match(/\(\$\d+::/g) ?? []).length };
      }
      if (n.startsWith("DELETE FROM address_stats WHERE first_seen_block")) return { rowCount: 2 };
      if (n.startsWith("DELETE FROM")) return { rowCount: 5 };
      return { rows: [], rowCount: 0 };
    },
  };
  return client;
}

function deps(client: any, overrides: Record<string, any> = {}) {
  const log: string[] = [];
  return {
    log: (l: string) => log.push(l),
    lines: log,
    client,
    sleep: async () => {},
    now: () => new Date(Date.UTC(2026, 9, 13, 12, 0, 0)),
    waitForGate: async () => {},
    exec: () => JSON.stringify([{ name: "nest-explorer", pm2_env: { status: "stopped" } }]),
    copyOut: async () => { throw new Error("copyOut not expected"); },
    copyIn: async () => { throw new Error("copyIn not expected"); },
    ...overrides,
  };
}

const META = {
  explorerLastBlock: String(HI),
  explorerRelBlock: String(TO + 4),
  "explorer:nft_sales_block": String(HI),
  nftStatsLastSeenBlock: String(TO + 3),
  nftStatsLastEdgeTs: "1791801625",
  "explorer:delta_floor_block": "76637241",
  "explorer:retention_floors": JSON.stringify({ floors: { logs: 80230951, transactions: 74235597 } }),
};

const FIXTURE: Fixture = {
  meta: META,
  hi: HI,
  balanceRows: [["0xt", "0xa", "-5"], ["0xt", "0xb", "5"]],
  addressRows: [["0xa", "2", "1", "0"], ["0xb", "0", "1", "1"]],
  nft1155Rows: [["0xc", "7", "0xa", "3"]],
  nftTokensRows: [
    { contract: "0xn", token_id: "1", owner: "0xbadowner", last_block: String(TO + 2), last_log_index: 3, last_ts: 50 },
    { contract: "0xn", token_id: "2", owner: "0xbadowner", last_block: String(TO + 5), last_log_index: 0, last_ts: 60 },
  ],
  nftPrevRows: [{ contract: "0xn", token_id: "1", owner: "0xgood", block_number: String(TO - 100), log_index: 1, ts: 10 }],
  relTxRows: [{ src: "0xa", dst: "0xb", tx: "2", success: "2", fail: "0", nativeVal: 1.5e18, calls: "1", firstTs: 1, lastTs: 2 }],
  relTtRows: [{ src: "0xa", dst: "0xb", tt: "1", firstTs: 1, lastTs: 2 }],
};

describe("scripts/explorer-rewind.mjs: a run over a recording client", () => {
  const dirs: string[] = [];
  const tmpDir = () => {
    const d = mkdtempSync(join(os.tmpdir(), "explorer-rewind-"));
    dirs.push(d);
    return join(d, "run");
  };
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  const opts = (extra: string[] = []) => m.parseArgs(["--to", String(TO), "--expect-hash", HASH_TO, "--no-backup", "--batch-blocks", "4", ...extra]);

  it("dry run: reads, computes every reversal, writes nothing and opens no transaction", async () => {
    const client = fakeClient(FIXTURE);
    const d = deps(client);
    const dir = tmpDir();
    const r = await m.run({ ...d, opts: opts(["--dir", dir]) });
    expect(r.dry).toBe(true);
    expect(client.sql.some((s) => s === "BEGIN")).toBe(false);
    expect(client.sql.some((s) => /^(UPDATE|DELETE|INSERT)/.test(s))).toBe(false);
    expect(existsSync(dir)).toBe(false);
    expect(r.reversals.token_balances.keys).toBe(2);
    expect(r.reversals.nft_tokens).toEqual({ tokens: 2, moved: 1, removed: 1 });
    expect(r.reversals.address_relationships).toEqual({ pairs: 1, sweptTo: TO + 4 });
    expect(d.lines.join("\n")).toContain(`explorerRelBlock -> ${TO}`);
    expect(d.lines.join("\n")).toContain("nftStatsLastSeenBlock -> (removed)");
  });

  it("write: the steps in order, each once, the deltas journaled first, the cursors moved back, and a rerun does nothing", async () => {
    const client = fakeClient(FIXTURE);
    const d = deps(client);
    const dir = tmpDir();
    const r = await m.run({ ...d, opts: opts(["--write", "--dir", dir]) });
    expect(r.dry).toBe(false);
    const state = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
    expect(m.STEPS.every((s: string) => state.steps[s])).toBe(true);
    expect(state.metaBefore.explorerLastBlock).toBe(String(HI));
    for (const f of ["deltas-token_balances.csv", "deltas-address_stats.csv", "deltas-nft_1155_balances.csv", "rows-nft_tokens.csv", "deltas-address_relationships.csv"]) {
      expect(existsSync(join(dir, f)), f).toBe(true);
    }
    expect(readFileSync(join(dir, "deltas-address_relationships.csv"), "utf8")).toBe("src,dst,tx,success,fail,calls,tt,native\n0xa,0xb,2,2,0,1,1,1500000000000000000\n");
    // Write order: balances, address stats (+ orphans), 1155, nft_tokens (set, delete), relationships (apply, orphans), deletes per table, meta.
    const head3 = (s: string) => norm(s).split(" ").slice(0, 3).join(" ");
    const writes = client.sql.filter((s) => /^(UPDATE|DELETE|INSERT)/.test(s)).map(head3);
    expect(writes.slice(0, 8)).toEqual([
      "UPDATE token_balances b",
      "UPDATE address_stats a",
      "DELETE FROM address_stats",
      "UPDATE nft_1155_balances b",
      "UPDATE nft_tokens t",
      "DELETE FROM nft_tokens",
      "UPDATE address_relationships r",
      "DELETE FROM address_relationships",
    ]);
    const deletes = client.sql.filter((s) => s.startsWith("DELETE FROM") && s.includes("BETWEEN $1 AND $2") && !s.includes("first_seen_block"));
    // 9 blocks above --to in batches of 4 = 3 batches per table, 10 tables, blocks last.
    expect(deletes).toHaveLength(30);
    expect(deletes[0]).toContain("nft_sales");
    expect(deletes[29]).toBe("DELETE FROM blocks WHERE number BETWEEN $1 AND $2");
    expect(client.params[client.sql.lastIndexOf(deletes[29])]).toEqual([TO + 9, HI]);
    const metaSets = client.sql.map((s, i) => [s, client.params[i]] as const).filter(([s]) => s.startsWith("INSERT INTO meta")).map(([, p]) => p);
    expect(metaSets).toEqual([["explorerLastBlock", String(TO)], ["explorerRelBlock", String(TO)], ["explorer:nft_sales_block", String(TO)]]);
    const metaDel = client.params[client.sql.findIndex((s) => s.startsWith("DELETE FROM meta"))];
    expect(metaDel).toEqual([["nftStatsLastSeenBlock", "nftStatsLastEdgeTs"]]);
    expect(state.deleted.blocks).toBe(15);

    const again = fakeClient({ ...FIXTURE, hi: TO, meta: { ...META, explorerLastBlock: String(TO) } });
    const d2 = deps(again);
    await m.run({ ...d2, opts: opts(["--write", "--dir", dir]) });
    expect(again.sql.some((s) => /^(UPDATE|DELETE|INSERT)/.test(s))).toBe(false);
    expect(d2.lines.filter((l) => l.endsWith("done earlier"))).toHaveLength(m.STEPS.length);
  });

  it("stops at the dump window before its next transaction and resumes from the state file", async () => {
    const client = fakeClient(FIXTURE);
    let calls = 0;
    const d = deps(client, { now: () => new Date(Date.UTC(2026, 9, 13, calls++ < 1 ? 12 : 1, 0, 0)) });
    const dir = tmpDir();
    await expect(m.run({ ...d, opts: opts(["--write", "--dir", dir]) })).rejects.toBeInstanceOf(m.StoppedError);
    const state = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
    expect(state.steps.backup).toBe(true);
    expect(state.steps.token_balances).toBeUndefined();
    const client2 = fakeClient(FIXTURE);
    const d2 = deps(client2);
    await m.run({ ...d2, opts: opts(["--write", "--dir", dir]) });
    expect(client2.sql.filter((s) => s.startsWith("UPDATE token_balances"))).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(dir, "state.json"), "utf8")).steps.meta).toBe(true);
  });

  it("refuses before any write: explorer online, a wrong hash, a floor above the range, a sequential DELETE, a cursor past the range", async () => {
    const online = deps(fakeClient(FIXTURE), { exec: () => JSON.stringify([{ name: "nest-explorer", pm2_env: { status: "online" } }]) });
    await expect(m.run({ ...online, opts: opts(["--write", "--dir", tmpDir()]) })).rejects.toThrow(/explorer role is online/);
    const unreadable = deps(fakeClient(FIXTURE), { exec: () => { throw new Error("no pm2"); } });
    await expect(m.run({ ...unreadable, opts: opts(["--write", "--dir", tmpDir()]) })).rejects.toThrow(/--explorer-stopped/);
    await m.run({ ...unreadable, opts: opts(["--dir", tmpDir()]) }); // a dry run only reports it

    const hash = deps(fakeClient(FIXTURE));
    await expect(m.run({ ...hash, opts: m.parseArgs(["--to", String(TO), "--expect-hash", "0x" + "1".repeat(64), "--no-backup"]) })).rejects.toThrow(/not 0x1111/);

    const floor = deps(fakeClient({ ...FIXTURE, meta: { ...META, "explorer:delta_floor_block": String(TO + 2) } }));
    await expect(m.run({ ...floor, opts: opts() })).rejects.toThrow(/delta_floor_block/);
    const retention = deps(fakeClient({ ...FIXTURE, meta: { ...META, "explorer:retention_floors": JSON.stringify({ floors: { logs: TO + 2 } }) } }));
    await expect(m.run({ ...retention, opts: opts() })).rejects.toThrow(/retention floor of logs/);

    const seq = deps(fakeClient({ ...FIXTURE, seqScanOn: ["logs"] }));
    await expect(m.run({ ...seq, opts: opts() })).rejects.toThrow(/DELETE on logs would scan/);

    const cursor = deps(fakeClient({ ...FIXTURE, meta: { ...META, explorerLastBlock: String(HI + 10) } }));
    await expect(m.run({ ...cursor, opts: opts() })).rejects.toThrow(/above the range's end/);
    for (const d of [online, unreadable, hash, floor, retention, seq, cursor]) {
      expect(d.client.sql.some((s: string) => /^(UPDATE|DELETE|INSERT)/.test(s))).toBe(false);
    }
  });

  it("undo: refuses once the range is stored again, else puts the rows, deltas, owners and cursors back", async () => {
    const client = fakeClient(FIXTURE);
    const dir = tmpDir();
    const copies: string[] = [];
    const d = deps(client, { copyOut: async (sql: string, file: string) => { copies.push(sql); writeFileSync(file, "h\n"); } });
    await m.run({ ...d, opts: m.parseArgs(["--to", String(TO), "--write", "--dir", dir, "--batch-blocks", "4"]) });
    expect(copies).toHaveLength(m.RANGE_TABLES.length);
    expect(copies[0]).toBe(`COPY (SELECT * FROM nft_sales WHERE block_number BETWEEN ${TO + 1} AND ${HI}) TO STDOUT WITH (FORMAT csv, HEADER)`);

    const reingested = fakeClient({ ...FIXTURE, blocksInRange: "2" });
    await expect(m.runUndo({ ...deps(reingested), opts: m.parseArgs(["--undo", dir, "--write"]) })).rejects.toThrow(/re-ingested/);

    const empty = fakeClient({ ...FIXTURE, blocksInRange: "0" });
    const ins: string[] = [];
    const u = deps(empty, { copyIn: async (sql: string) => { ins.push(sql); } });
    await m.runUndo({ ...u, opts: m.parseArgs(["--undo", dir]) });
    expect(ins).toHaveLength(0); // dry
    await m.runUndo({ ...u, opts: m.parseArgs(["--undo", dir, "--write"]) });
    expect(ins[0]).toBe("COPY blocks FROM STDIN WITH (FORMAT csv, HEADER)");
    expect(ins).toHaveLength(m.RANGE_TABLES.length);
    const writes = empty.sql.filter((s) => /^(UPDATE|DELETE|INSERT)/.test(s)).map((s) => norm(s).split(" ").slice(0, 3).join(" "));
    expect(writes).toEqual([
      "INSERT INTO token_balances",
      "INSERT INTO address_stats",
      "INSERT INTO nft_1155_balances",
      "INSERT INTO nft_tokens",
      "INSERT INTO address_relationships",
      ...Array.from({ length: 5 }, () => "INSERT INTO meta"),
    ]);
    const relParams = empty.params[empty.sql.findIndex((s) => s.startsWith("INSERT INTO address_relationships"))];
    expect(relParams).toEqual(["0xa", "0xb", "0", "0", "2", "2", "0", "1500000000000000000", "1", "1"]);
    const state = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
    expect(state.undo).toEqual({ rows: true, token_balances: true, address_stats: true, nft_1155_balances: true, nft_tokens: true, address_relationships: true, meta: true });
  });
});

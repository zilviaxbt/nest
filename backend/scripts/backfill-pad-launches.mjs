// Backfill `launches` rows for instant-pool launchpad pairs that were indexed
// before launch synthesis existed (or while LAUNCHPAD_SYNTH_DISABLED=1).
//
// Operator script doctrine (same as the other scripts/ .mjs tools): plain node,
// dotenv for config, dry-run by default, one job, loud output. The row shape and
// conflict semantics MIRROR src/launchpads/LaunchSynthesizer.ts#synthesize —
// token = non-WETH side, pool factory (not event factory) in `factory`, deployer
// best-effort ('' on failure), initial_buy_amount '0', and INSERT ... ON
// CONFLICT (token) DO NOTHING so a TokenLaunched-origin row is never clobbered.
// If the synthesizer's row shape changes, change this script too.
//
// Usage:
//   node scripts/backfill-pad-launches.mjs [--days N] [--write]
//
//   --days N   Scan pairs created in the last N days (default 7).
//   --write    Apply inserts. Without it the script only prints what it would do.
//
// Reads (from backend/.env): RPC_URL, WRAPPED_NATIVE_ADDRESS, DEX_DB_BACKEND,
// DEX_DATABASE_URL, DATABASE_PATH, EXPLORER_DB_BACKEND, EXPLORER_DATABASE_URL.

import { config as loadDotenv } from "dotenv";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BACKEND_DIR = path.join(__dirname, "..");
loadDotenv({ path: path.join(BACKEND_DIR, ".env") });

// ---------------------------------------------------------------------------
// Registry pool factories — MUST MATCH src/launchpads/registry.ts poolFactories.
// (Operator scripts are plain node and cannot import the TS registry; keep this
// list in sync by hand when a pad is added.)
// ---------------------------------------------------------------------------
const PAD_POOL_FACTORIES = {
  "0x0d1ebb179cdbca88d74c923c4255cb2b17474afd": "pons",
  "0xe51960f1b45f1c9fb6d166e6a884f866fc70433b": "party",
  "0x1ac9db4a2608ba45d6127b1737949b51bb54b7f3": "openfair",
};

const CONCURRENCY = 8;
const PACE_MS = 25; // per-worker delay between tasks so a 7-day sweep stays polite

const args = process.argv.slice(2);
const WRITE = args.includes("--write");
const daysIdx = args.indexOf("--days");
const DAYS = daysIdx >= 0 ? Number(args[daysIdx + 1]) : 7;
if (!Number.isFinite(DAYS) || DAYS <= 0) {
  console.error(`--days must be a positive number, got "${args[daysIdx + 1]}"`);
  process.exit(1);
}

const RPC_URL = process.env.RPC_URL;
const WETH = (process.env.WRAPPED_NATIVE_ADDRESS ?? "").toLowerCase();
if (!RPC_URL || !WETH) {
  console.error("RPC_URL and WRAPPED_NATIVE_ADDRESS must be set (backend/.env).");
  process.exit(1);
}

// ---------------------------------------------------------------------------
// JSON-RPC (plain fetch — node >= 18)
// ---------------------------------------------------------------------------
let rpcId = 0;
async function rpc(method, params) {
  const res = await fetch(RPC_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
  });
  if (!res.ok) throw new Error(`${method}: HTTP ${res.status}`);
  const body = await res.json();
  if (body.error) throw new Error(`${method}: ${body.error.message ?? JSON.stringify(body.error)}`);
  return body.result;
}

const blockTsCache = new Map();
async function blockTimestamp(blockNumber) {
  if (blockTsCache.has(blockNumber)) return blockTsCache.get(blockNumber);
  const block = await rpc("eth_getBlockByNumber", ["0x" + blockNumber.toString(16), false]);
  const ts = block ? Number(BigInt(block.timestamp)) : 0;
  blockTsCache.set(blockNumber, ts);
  return ts;
}

/** First block whose timestamp >= cutoffTs (binary search, ~32 light getBlock calls). */
async function blockAtTimestamp(cutoffTs, head) {
  let lo = 0;
  let hi = head;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const ts = await blockTimestamp(mid);
    if (ts < cutoffTs) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// ---------------------------------------------------------------------------
// Stores — DEX (pairs + launches) and explorer (transactions), each sqlite or pg
// ---------------------------------------------------------------------------
async function openPg(url) {
  const { default: pg } = await import("pg");
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  return client;
}

async function openSqlite() {
  const { default: BetterSqlite3 } = await import("better-sqlite3");
  const dbPath = process.env.DATABASE_PATH ?? path.join(BACKEND_DIR, "data", "nest.db");
  return new BetterSqlite3(dbPath);
}

const dexIsPg = /^(postgres|postgresql|pg)$/i.test(process.env.DEX_DB_BACKEND ?? "");
const explorerIsPg = /^(postgres|postgresql|pg)$/i.test(process.env.EXPLORER_DB_BACKEND ?? "");

const dexPg = dexIsPg ? await openPg(process.env.DEX_DATABASE_URL) : null;
// The sqlite file backs whichever of the two stores is not on Postgres.
const sqlite = !dexIsPg || !explorerIsPg ? await openSqlite() : null;
const explorerPg = explorerIsPg ? await openPg(process.env.EXPLORER_DATABASE_URL) : null;

const factories = Object.keys(PAD_POOL_FACTORIES);

async function selectCandidatePairs(cutoffBlock) {
  if (dexPg) {
    const { rows } = await dexPg.query(
      `SELECT address, token0, token1, factory, created_block FROM pairs
       WHERE created_block >= $1 AND factory = ANY($2)`,
      [cutoffBlock, factories],
    );
    return rows;
  }
  const placeholders = factories.map(() => "?").join(",");
  return sqlite
    .prepare(
      `SELECT address, token0, token1, factory, created_block FROM pairs
       WHERE created_block >= ? AND factory IN (${placeholders})`,
    )
    .all(cutoffBlock, ...factories);
}

async function existingLaunchTokens(tokens) {
  const out = new Set();
  for (let i = 0; i < tokens.length; i += 500) {
    const chunk = tokens.slice(i, i + 500);
    if (dexPg) {
      const { rows } = await dexPg.query(`SELECT token FROM launches WHERE token = ANY($1)`, [chunk]);
      for (const r of rows) out.add(r.token);
    } else {
      const placeholders = chunk.map(() => "?").join(",");
      const rows = sqlite
        .prepare(`SELECT token FROM launches WHERE token IN (${placeholders})`)
        .all(...chunk);
      for (const r of rows) out.add(r.token);
    }
  }
  return out;
}

/** Explorer transactions table when present, else RPC (mirrors resolveDeployer). */
async function senderOf(txHash) {
  if (!txHash) return "";
  try {
    if (explorerPg) {
      const { rows } = await explorerPg.query(`SELECT from_addr FROM transactions WHERE hash = $1`, [
        txHash,
      ]);
      if (rows[0]?.from_addr) return rows[0].from_addr.toLowerCase();
    } else if (sqlite) {
      const row = sqlite.prepare(`SELECT from_addr FROM transactions WHERE hash = ?`).get(txHash);
      if (row?.from_addr) return row.from_addr.toLowerCase();
    }
  } catch {
    // explorer store missing/unreadable — fall through to RPC
  }
  try {
    const tx = await rpc("eth_getTransactionByHash", [txHash]);
    if (tx?.from) return tx.from.toLowerCase();
  } catch {
    // degrade to "" — a launch row without a deployer is still a launch
  }
  return "";
}

/** The factory log in the pair's creation block that mentions the pair address. */
async function creationTxHash(pair) {
  const blockHex = "0x" + Number(pair.created_block).toString(16);
  try {
    const logs = await rpc("eth_getLogs", [
      { address: pair.factory, fromBlock: blockHex, toBlock: blockHex },
    ]);
    const needle = pair.address.slice(2).toLowerCase();
    for (const log of logs ?? []) {
      const haystack = [...(log.topics ?? []), log.data ?? ""].join("").toLowerCase();
      if (haystack.includes(needle)) return log.transactionHash;
    }
  } catch {
    // fall through — lazily-discovered pairs have created_block = discovery
    // block, where the factory emitted nothing; those get tx_hash "".
  }
  return "";
}

async function insertLaunch(row) {
  // first_seen_ms = NOW, honestly: these are catch-up writes, and the stamp
  // puts them in the disclosed excludedCatchUp bucket (launchReceipts.ts)
  // instead of masquerading as pre-receipts history. NEVER derive a stamp
  // from the block time — that would fabricate a live-detection receipt.
  const firstSeenMs = Date.now();
  if (dexPg) {
    await dexPg.query(
      `INSERT INTO launches (token, deployer, pool, pair_token, factory, block, ts, tx_hash, initial_buy_amount, first_seen_ms)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (token) DO NOTHING`,
      [row.token, row.deployer, row.pool, row.pair_token, row.factory, row.block, row.ts, row.tx_hash, "0", firstSeenMs],
    );
  } else {
    sqlite
      .prepare(
        `INSERT INTO launches (token, deployer, pool, pair_token, factory, block, ts, tx_hash, initial_buy_amount, first_seen_ms)
         VALUES (?,?,?,?,?,?,?,?,'0',?)
         ON CONFLICT(token) DO NOTHING`,
      )
      .run(row.token, row.deployer, row.pool, row.pair_token, row.factory, row.block, row.ts, row.tx_hash, firstSeenMs);
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const head = Number(BigInt(await rpc("eth_blockNumber", [])));
const cutoffTs = Math.floor(Date.now() / 1000) - DAYS * 86400;
const cutoffBlock = await blockAtTimestamp(cutoffTs, head);
console.log(
  `[backfill-pad-launches] window=${DAYS}d cutoffBlock=${cutoffBlock} head=${head} ` +
    `mode=${WRITE ? "WRITE" : "dry-run"} dex=${dexIsPg ? "postgres" : "sqlite"}`,
);

const pairs = await selectCandidatePairs(cutoffBlock);
console.log(`[backfill-pad-launches] ${pairs.length} pad-factory pairs in window`);

// Launchpad launches are token-vs-WETH pools; token = the non-WETH side.
const candidates = [];
for (const p of pairs) {
  const t0 = p.token0.toLowerCase();
  const t1 = p.token1.toLowerCase();
  if (t0 === WETH && t1 !== WETH) candidates.push({ ...p, token: t1 });
  else if (t1 === WETH && t0 !== WETH) candidates.push({ ...p, token: t0 });
}
console.log(`[backfill-pad-launches] ${candidates.length} token/WETH pools`);

const have = await existingLaunchTokens(candidates.map((c) => c.token));
const missing = candidates.filter((c) => !have.has(c.token));
console.log(`[backfill-pad-launches] ${missing.length} without a launches row`);

let inserted = 0;
let noDeployer = 0;
let cursor = 0;

async function worker() {
  for (;;) {
    const i = cursor++;
    if (i >= missing.length) return;
    const pair = missing[i];
    const txHash = await creationTxHash(pair);
    const [deployer, ts] = await Promise.all([
      senderOf(txHash),
      blockTimestamp(Number(pair.created_block)),
    ]);
    if (!deployer) noDeployer++;
    const row = {
      token: pair.token,
      deployer,
      pool: pair.address.toLowerCase(),
      pair_token: WETH,
      factory: pair.factory.toLowerCase(),
      block: Number(pair.created_block),
      ts,
      tx_hash: txHash,
    };
    const pad = PAD_POOL_FACTORIES[row.factory] ?? "?";
    if (WRITE) {
      await insertLaunch(row);
      inserted++;
      console.log(`  + [${pad}] ${row.token} pool=${row.pool} deployer=${row.deployer || "(unknown)"}`);
    } else {
      console.log(
        `  ~ would insert [${pad}] token=${row.token} pool=${row.pool} block=${row.block} ` +
          `deployer=${row.deployer || "(unknown)"} tx=${row.tx_hash || "(none)"}`,
      );
    }
    await sleep(PACE_MS);
  }
}

await Promise.all(Array.from({ length: CONCURRENCY }, worker));

console.log(
  `[backfill-pad-launches] done: ${WRITE ? `${inserted} inserted` : `${missing.length} would be inserted`}` +
    `${noDeployer ? ` (${noDeployer} with unresolved deployer)` : ""}`,
);

if (dexPg) await dexPg.end();
if (explorerPg) await explorerPg.end();
if (sqlite) sqlite.close();

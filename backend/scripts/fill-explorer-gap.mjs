#!/usr/bin/env node
/**
 * Backfill the explorer's PERMANENT data across an indexer fast-forward gap.
 *
 * WHY THIS SCRIPT EXISTS
 * The core indexer's maxLagBlocks safety valve is about to fast-forward the
 * watermark over a ~720k-block (~2 day) gap. Re-ingesting that gap the normal
 * way (full blocks + receipts) is not economical against the archive node:
 * cold-history reads are trie-walk bound and orders of magnitude slower than
 * head-window reads. eth_getLogs, by contrast, is bloom-indexed and serves
 * ~1100 blk/s over this node — so the gap's PERMANENT data (ERC-20 token
 * transfers, and the token_balances deltas they drive) is recovered via the
 * cheap path here.
 *
 * THE TRADE
 * Transient tables (transactions, logs, native_transfers) intentionally stay
 * sparse for the gap window: the 7-day retention pruner erases the hole on its
 * own, so paying cold-read prices to fill tables that are about to be pruned
 * would be waste. What must not stay sparse is what retention does NOT erase:
 *   - token_transfers rows (permanent history), and
 *   - token_balances (a running total — a missed transfer is a forever-wrong
 *     balance, the exact corruption backfillBalances() exists to repair).
 * ERC-721 (4-topic Transfer) logs are deliberately skipped: NFT ownership is
 * latest-wins, so the next transfer of any token self-corrects it, and the
 * missing NFT transfer history for the gap intentionally ages out of relevance.
 *
 * DOCTRINE
 * Standalone operator script (backend/scripts + infra/robinhood-nitro/scripts
 * style): plain Node ESM, no imports from src/. Where behavior must match the
 * live indexer, the relevant src file/line is cited and the semantics are
 * MIRRORED, not imported:
 *   - insert/balance semantics: PgTokenTransferRepository.upsertMany,
 *     src/database/repositories/explorer/PgExplorerRepositories.ts:643-712
 *   - decode: CoreIndexer.decodeBlock, src/indexers/core/CoreIndexer.ts:878-908
 *     and src/indexers/core/decode.ts (decodeUint / addressFromTopic)
 *   - param chunking: PG_PARAM_LIMIT, PgExplorerRepositories.ts:39
 *   - watermark key: META_BALANCES_COVERED_FROM, IExplorerRepositories.ts:62
 *
 * USAGE
 *   node scripts/fill-explorer-gap.mjs --from <block> --to <block> \
 *     [--rpc <url>] [--chunk 2000] [--write]
 *
 * Default is DRY-RUN: fetches + decodes and prints per-chunk counts, touches
 * no database (it does not even connect). --write applies inserts, one
 * transaction per chunk. Re-running is always safe: the (tx_hash, log_index)
 * PK gates inserts, and balance deltas are applied only to rows the insert
 * actually created (ON CONFLICT DO NOTHING .. RETURNING), so a rerun or an
 * overlap with the live indexer cannot double-count.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config as loadDotenv } from "dotenv";
import pg from "pg";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// HostDudes production hold (2026-08-11, aacc7e3): while ../infra/robinhood-nitro/HOLD
// exists, eth_getLogs and non-"latest" eth_getBlockByNumber are FORBIDDEN
// traffic — exactly what this script sends. Same physical marker as the
// verify-* scripts; delete the file only upon HostDudes' separate written release.
const holdFile = path.join(__dirname, "..", "..", "infra", "robinhood-nitro", "HOLD");
if (fs.existsSync(holdFile)) {
  console.error("BLOCKED: HostDudes production HOLD is in effect.");
  console.error(`Read the terms: ${holdFile}`);
  console.error("This script sends traffic the hold forbids (eth_getLogs / historical eth_getBlockByNumber).");
  process.exit(1);
}

// Env comes from backend/.env exactly like the app (src/config/env.ts loads
// dotenv). dotenv does not override variables already exported in the shell.
loadDotenv({ path: path.join(__dirname, "..", ".env") });

// ------------------------------- CLI parsing --------------------------------

const args = process.argv.slice(2);
function flag(name, fallback) {
  const i = args.indexOf(name);
  if (i === -1) return fallback;
  return args[i + 1] ?? fallback;
}
const has = (name) => args.includes(name);

function usage(msg) {
  if (msg) console.error(`ERROR: ${msg}\n`);
  console.error(
    "Usage: node scripts/fill-explorer-gap.mjs --from <block> --to <block> [--rpc <url>] [--chunk 2000] [--write]",
  );
  console.error("  Dry-run by default (no database connection). --write applies inserts.");
  process.exit(msg ? 1 : 0);
}

if (has("--help") || has("-h")) usage();

const FROM = Number.parseInt(flag("--from", ""), 10);
const TO = Number.parseInt(flag("--to", ""), 10);
const CHUNK = Number.parseInt(flag("--chunk", "2000"), 10);
const RPC_URL = flag("--rpc", process.env.RPC_URL);
const WRITE = has("--write");
const DB_URL = process.env.EXPLORER_DATABASE_URL;

if (!Number.isInteger(FROM) || FROM < 0) usage("--from <block> is required (non-negative integer)");
if (!Number.isInteger(TO) || TO < FROM) usage("--to <block> is required and must be >= --from");
if (!Number.isInteger(CHUNK) || CHUNK < 1) usage("--chunk must be a positive integer");
if (!RPC_URL) usage("no --rpc given and RPC_URL not set in backend/.env");
if (WRITE && !DB_URL) usage("--write requires EXPLORER_DATABASE_URL in backend/.env");

// A hosted provider's URL carries its API key as a path segment: only the
// host is ever printed.
const RPC_HOST = (() => {
  try {
    return new URL(RPC_URL).host || "(no host)";
  } catch {
    return "(unparseable --rpc / RPC_URL)";
  }
})();

// chain_id: the indexer writes config.chainId, which is CHAIN_ID from .env
// with the same fallback Application.ts:221 uses (`config.chainId ?? 4663`;
// env.ts:236 maps a NaN parse to undefined).
const envChainId = Number.parseInt(process.env.CHAIN_ID ?? "", 10);
const CHAIN_ID = Number.isNaN(envChainId) ? 4663 : envChainId;

// -------------------------------- constants ---------------------------------

/** keccak256("Transfer(address,address,uint256)") — decode.ts:4. */
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
/** decode.ts:12-13 — burn detection uses both. */
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const DEAD_ADDRESS = "0x000000000000000000000000000000000000dead";
/** Mirrors PG_PARAM_LIMIT, PgExplorerRepositories.ts:39 — statement param cap. */
const PG_PARAM_LIMIT = 60000;
/** Exact watermark key — META_BALANCES_COVERED_FROM, IExplorerRepositories.ts:62. */
const META_BALANCES_COVERED_FROM = "balances:covered_from";
/** Same column list as PgTokenTransferRepository.upsertMany (PgExplorerRepositories.ts:651-654). */
const TT_COLS = [
  "chain_id", "tx_hash", "log_index", "block_number", "ts", "token", "from_addr",
  "to_addr", "amount", "decimals", "symbol", "name", "is_mint", "is_burn",
];
/** Timestamp anchor headers fetched across [from,to] (see buildTsEstimator). */
const ANCHOR_COUNT = 100;
const RPC_TIMEOUT_MS = 10_000;
/** A full 2000-block getLogs chunk of this chain is tens of MB and ~5s; 10s is too tight (verify-archive.mjs:68). */
const LOG_TIMEOUT_MS = 45_000;

// --------------------------------- RPC --------------------------------------

let rpcId = 0;
async function rpc(method, params = [], timeoutMs = RPC_TIMEOUT_MS) {
  const res = await fetch(RPC_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${RPC_HOST}`);
  const body = await res.json();
  if (body.error) throw new Error(`${method}: ${JSON.stringify(body.error)}`);
  return body.result;
}

const hex = (n) => `0x${n.toString(16)}`;
const num = (h) => Number.parseInt(h, 16);

function getLogsRange(a, b) {
  return rpc(
    "eth_getLogs",
    [{ fromBlock: hex(a), toBlock: hex(b), topics: [TRANSFER_TOPIC] }],
    LOG_TIMEOUT_MS,
  );
}

/** One chunk fetch, with a single halved-range retry (bisect once) before failing loudly. */
async function fetchLogs(a, b) {
  try {
    return await getLogsRange(a, b);
  } catch (err) {
    if (b <= a) throw err;
    const mid = a + Math.floor((b - a) / 2);
    console.error(`  chunk [${a}-${b}] failed (${err.message}); retrying as [${a}-${mid}] + [${mid + 1}-${b}]`);
    const left = await getLogsRange(a, mid);
    const right = await getLogsRange(mid + 1, b);
    return left.concat(right);
  }
}

// ------------------------------ timestamps ----------------------------------

/**
 * Fetching 720k headers just for timestamps would defeat the cheap-path
 * economics. Instead: ~100 evenly spaced anchor headers across [from,to]
 * (eth_getBlockByNumber with txs=false — header only), then piecewise-linear
 * interpolation of every block's ts between its surrounding anchors, rounded
 * to integer seconds.
 *
 * APPROXIMATION: within an anchor interval (~7.2k blocks at 100 anchors over
 * 720k) the error is bounded by the block-time variance inside that interval —
 * single-digit seconds on this ~10 blk/s chain. That is fine for what ts is
 * used for here: display ordering and pruning/watermark cutoffs that move in
 * day-sized steps. It is NOT a consensus-exact timestamp; nothing downstream
 * needs one.
 */
async function buildTsEstimator(from, to) {
  const span = to - from;
  const count = Math.min(ANCHOR_COUNT, span + 1);
  const numbers = [];
  for (let i = 0; i < count; i++) {
    const n = count === 1 ? from : from + Math.round((span * i) / (count - 1));
    if (numbers[numbers.length - 1] !== n) numbers.push(n);
  }
  const anchors = [];
  for (const n of numbers) {
    const header = await rpc("eth_getBlockByNumber", [hex(n), false]);
    if (!header || header.timestamp === undefined) throw new Error(`no header for block ${n}`);
    anchors.push({ n, ts: num(header.timestamp) });
  }
  for (let i = 1; i < anchors.length; i++) {
    // Chain timestamps are consensus-non-decreasing; a violation means the node
    // is serving garbage — stop rather than write interpolated nonsense.
    if (anchors[i].ts < anchors[i - 1].ts) {
      throw new Error(`anchor timestamps not monotonic at block ${anchors[i].n}`);
    }
  }
  return (n) => {
    if (n <= anchors[0].n) return anchors[0].ts;
    if (n >= anchors[anchors.length - 1].n) return anchors[anchors.length - 1].ts;
    let lo = 0;
    let hi = anchors.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (anchors[mid].n <= n) lo = mid;
      else hi = mid;
    }
    const a = anchors[lo];
    const b = anchors[hi];
    return a.ts + Math.round(((n - a.n) * (b.ts - a.ts)) / (b.n - a.n));
  };
}

// -------------------------------- decoding ----------------------------------

/** Mirror of decode.ts:16-19 — lowercased 20-byte address from a 32-byte topic. */
function addressFromTopic(topic) {
  if (!topic || topic.length < 66) return null;
  return ("0x" + topic.slice(26)).toLowerCase();
}

/**
 * Mirror of decode.ts:51-58. Raw uint256 as an exact DECIMAL STRING via
 * BigInt — never a float. amount feeds a TEXT column and, downstream, NUMERIC
 * balance arithmetic; doubles top out at ~15 significant digits and an
 * 18-decimal raw amount carries ~19 (the phantom/vanishing-holdings bug the
 * schema comments document). Data longer than one word is truncated to the
 * first 32 bytes, exactly as the indexer does.
 */
function decodeUint(data) {
  try {
    if (!data || data === "0x") return "0";
    return BigInt(data.length > 66 ? data.slice(0, 66) : data).toString();
  } catch {
    return "0";
  }
}

/**
 * eth_getLogs entries -> value tuples in TT_COLS order.
 * Mirror of the ERC-20 branch of CoreIndexer.decodeBlock (CoreIndexer.ts:878-908):
 *   - keep ONLY 3-topic Transfer logs (value in data). 4 topics = ERC-721
 *     (tokenId indexed) — skipped on purpose; see header (NFT gap ages out).
 *   - is_mint = from == zero (CoreIndexer.ts:889); is_burn = to == zero OR
 *     dead (CoreIndexer.ts:890); stored as 1/0 SMALLINTs.
 *   - decimals/symbol/name: NULL. The indexer fills these from the app's token
 *     repository cache (`meta?.decimals ?? null`) — a main-DB dependency this
 *     standalone script must not grow, and NULL is exactly the shape the
 *     indexer itself writes for any token that cache does not know. They are
 *     display-only denormalizations. (Self-hydrating them from existing
 *     token_transfers rows is off the table: idx_tt_token_block was dropped
 *     2026-08-15 — schema-explorer.sql:128 — so per-token lookups would
 *     seq-scan the second-largest table in the database.)
 */
function decodeChunk(logs, tsAt) {
  const rows = [];
  for (const log of logs) {
    if (log.removed) continue; // reorged-out entry; finalized ranges should have none
    const topics = log.topics ?? [];
    if (topics[0] !== TRANSFER_TOPIC || topics.length !== 3) continue;
    const from = addressFromTopic(topics[1]);
    const to = addressFromTopic(topics[2]);
    if (!from || !to) continue;
    const blockNumber = num(log.blockNumber);
    rows.push([
      CHAIN_ID,
      log.transactionHash.toLowerCase(),
      num(log.logIndex),
      blockNumber,
      tsAt(blockNumber),
      log.address.toLowerCase(),
      from,
      to,
      decodeUint(log.data),
      null, // decimals
      null, // symbol
      null, // name
      from === ZERO_ADDRESS ? 1 : 0,
      to === ZERO_ADDRESS || to === DEAD_ADDRESS ? 1 : 0,
    ]);
  }
  return rows;
}

// ------------------------------- Postgres -----------------------------------

/**
 * Mirror of bulkInsert (PgExplorerRepositories.ts:49-78): multi-row VALUES with
 * a conflict clause, split into statements of at most PG_PARAM_LIMIT bound
 * parameters, RETURNING rows flattened across statements. Multiple statements
 * per chunk is fine — the caller holds the surrounding transaction.
 */
async function bulkInsert(client, table, columns, rows, conflict, returning = "") {
  if (rows.length === 0) return [];
  const perRow = columns.length;
  const chunkSize = Math.max(1, Math.floor(PG_PARAM_LIMIT / perRow));
  const out = [];
  for (let i = 0; i < rows.length; i += chunkSize) {
    const chunk = rows.slice(i, i + chunkSize);
    const params = [];
    const tuples = chunk.map((r) => {
      const placeholders = r.map((v) => {
        params.push(v);
        return `$${params.length}`;
      });
      return `(${placeholders.join(",")})`;
    });
    const sql =
      `INSERT INTO ${table} (${columns.join(", ")}) VALUES ${tuples.join(", ")} ${conflict}` +
      (returning ? ` RETURNING ${returning}` : "");
    const res = await client.query(sql, params);
    if (returning) out.push(...res.rows);
  }
  return out;
}

/**
 * One chunk's writes, all inside ONE transaction — the mirror of
 * PgTokenTransferRepository.upsertMany (PgExplorerRepositories.ts:643-712):
 *
 *  1. INSERT token_transfers .. ON CONFLICT(tx_hash, log_index) DO NOTHING
 *     RETURNING token, from_addr, to_addr, amount, ts — RETURNING yields only
 *     rows this statement actually created, so balance maintenance is
 *     idempotent across reruns and races with the live indexer.
 *  2. Read META_BALANCES_COVERED_FROM inside the same transaction. PK novelty
 *     is only trustworthy where the PK rows still exist: below the pruner's
 *     coverage watermark a transfer row would be "fresh" only because the
 *     pruner deleted it after its delta was absorbed — re-applying that delta
 *     corrupts holdings. Fresh rows with ts < covered_from keep their transfer
 *     row (display data) but contribute NO delta. (For this gap — ~2 days old
 *     against 7-day retention — the gate should skip nothing; it exists for
 *     the rerun-months-later case.)
 *  3. Aggregate deltas per (token,address) in BigInt (exact; and the additive
 *     upsert must not hit the same conflict target twice in one statement),
 *     then upsert token_balances additively, the delta carried as a decimal
 *     string into the NUMERIC column.
 */
async function applyChunk(client, rows) {
  await client.query("BEGIN");
  try {
    const inserted = await bulkInsert(
      client,
      "token_transfers",
      TT_COLS,
      rows,
      `ON CONFLICT(tx_hash, log_index) DO NOTHING`,
      "token, from_addr, to_addr, amount, ts",
    );
    let skippedBelowWatermark = 0;
    let deltasApplied = 0;
    if (inserted.length) {
      const { rows: coveredRows } = await client.query(`SELECT value FROM meta WHERE key=$1`, [
        META_BALANCES_COVERED_FROM,
      ]);
      const coveredFrom = coveredRows[0] ? Number(coveredRows[0].value) : undefined;
      const deltas = new Map();
      const add = (token, address, delta) => {
        if (delta === 0n) return;
        const k = `${token}|${address}`;
        const cur = deltas.get(k);
        if (cur) cur.delta += delta;
        else deltas.set(k, { token, address, delta });
      };
      for (const r of inserted) {
        if (coveredFrom !== undefined && Number(r.ts) < coveredFrom) {
          skippedBelowWatermark++;
          continue;
        }
        let amt;
        try {
          // Amounts are integer strings; tolerate a stray decimal point rather
          // than throwing the whole batch away (upsertMany does the same).
          amt = BigInt(String(r.amount ?? "0").split(".")[0] || "0");
        } catch {
          continue;
        }
        add(r.token, r.to_addr, amt);
        add(r.token, r.from_addr, -amt);
      }
      if (deltas.size > 0) {
        await bulkInsert(
          client,
          "token_balances",
          ["token", "address", "balance"],
          [...deltas.values()].map((d) => [d.token, d.address, d.delta.toString()]),
          `ON CONFLICT(token, address) DO UPDATE SET balance = token_balances.balance + excluded.balance`,
        );
        deltasApplied = deltas.size;
      }
    }
    await client.query("COMMIT");
    return { fresh: inserted.length, deltasApplied, skippedBelowWatermark };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  }
}

// --------------------------------- main -------------------------------------

const maskedDb = DB_URL ? DB_URL.replace(/\/\/([^:/@]+):[^@]+@/, "//$1:***@") : "(not set)";
console.log(`fill-explorer-gap  ${WRITE ? "WRITE" : "DRY-RUN (no database connection)"}`);
console.log(`  range: ${FROM}..${TO} (${TO - FROM + 1} blocks), chunk=${CHUNK}, chain_id=${CHAIN_ID}`);
console.log(`  rpc:   ${RPC_HOST}`);
console.log(`  db:    ${WRITE ? maskedDb : "(dry-run, untouched)"}\n`);

const startedAt = Date.now();
console.log(`fetching ${Math.min(ANCHOR_COUNT, TO - FROM + 1)} timestamp anchor headers...`);
const tsAt = await buildTsEstimator(FROM, TO);

let client = null;
if (WRITE) {
  client = new pg.Client({ connectionString: DB_URL });
  await client.connect();
}

const totals = { logs: 0, erc20: 0, fresh: 0, deltas: 0, skipped: 0 };
let chunkStart = FROM;
try {
  while (chunkStart <= TO) {
    const chunkEnd = Math.min(chunkStart + CHUNK - 1, TO);
    const t0 = Date.now();
    const logs = await fetchLogs(chunkStart, chunkEnd);
    const rows = decodeChunk(logs, tsAt);
    totals.logs += logs.length;
    totals.erc20 += rows.length;

    let line = `[${chunkStart}-${chunkEnd}] logs=${logs.length} erc20=${rows.length}`;
    if (WRITE) {
      const r = await applyChunk(client, rows);
      totals.fresh += r.fresh;
      totals.deltas += r.deltasApplied;
      totals.skipped += r.skippedBelowWatermark;
      line += ` fresh=${r.fresh} deltas=${r.deltasApplied} skipped=${r.skippedBelowWatermark}`;
    } else {
      line += ` fresh=- deltas=- skipped=- (dry-run)`;
    }
    console.log(`${line} (${chunkEnd - chunkStart + 1} blk, ${((Date.now() - t0) / 1000).toFixed(1)}s)`);
    chunkStart = chunkEnd + 1;
  }
} catch (err) {
  console.error(`\nFAILED in chunk starting at ${chunkStart}: ${err.message}`);
  console.error(`Completed through block ${chunkStart - 1}. Reruns are idempotent; resume with:`);
  console.error(
    `  node scripts/fill-explorer-gap.mjs --from ${chunkStart} --to ${TO} --chunk ${CHUNK}${WRITE ? " --write" : ""}`,
  );
  if (client) await client.end().catch(() => {});
  process.exit(1);
}

if (client) await client.end();

const elapsed = (Date.now() - startedAt) / 1000;
const blocks = TO - FROM + 1;
console.log(`\nDONE ${WRITE ? "(written)" : "(dry-run — nothing written)"}`);
console.log(`  blocks:            ${blocks}`);
console.log(`  logs fetched:      ${totals.logs}`);
console.log(`  erc20 kept:        ${totals.erc20}`);
if (WRITE) {
  console.log(`  fresh inserted:    ${totals.fresh}`);
  console.log(`  deltas applied:    ${totals.deltas}`);
  console.log(`  skipped-watermark: ${totals.skipped}`);
}
console.log(`  elapsed:           ${elapsed.toFixed(1)}s (${(blocks / elapsed).toFixed(0)} blk/s effective)`);

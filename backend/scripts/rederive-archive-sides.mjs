#!/usr/bin/env node
/**
 * rederive-archive-sides.mjs — recompute buy/sell for ORPHANED swap_archive rows
 * from chain data, and (with --write) repair the ~1.0M inverted ones.
 *
 * BACKGROUND
 * Two historical bugs (both fixed in code) wrote inverted sides — see
 * scripts/repair-swap-archive-side.sql for the full post-mortem:
 *   1. side = "buy" for every executed swap (amount0Out>0 || amount1Out>0);
 *   2. a window ending at block 22909938 ran with WRAPPED_NATIVE_ADDRESS unset,
 *      so baseIsToken0() fell through to `true` and inverted every
 *      WETH-as-token0 pool (~89% of trades).
 * That SQL repair joined swap_archive -> swaps to recompute sides in place, but
 * ~1,029,105 archive rows (all at block <= 22909938) have since lost their
 * `swaps` source rows to the 36h retention pruner. They cannot be recomputed
 * from the DB. The self-hosted archive node (http://10.203.77.1:8547,
 * unmetered) holds full history, so this script re-derives them from chain.
 *
 * WHY eth_getLogs, NOT RECEIPTS
 * Fetching ~1M transaction receipts is a cold random read per tx (~seconds
 * each on this node). Sweeping eth_getLogs with the Swap topic0 filter over
 * the orphan block range is bloom-indexed and runs 1000+ blk/s even cold —
 * the same access pattern SwapArchiveBackfiller Phase B and
 * scripts/fill-explorer-gap.mjs already rely on.
 *
 * SIDE-DERIVATION DOCTRINE (replicated exactly — citations)
 *   - side = baseOut > 0 ? "buy" : "sell"
 *     src/indexers/swaps/SwapIndexer.ts:234-235 (toArchive), mirrored by
 *     src/services/SwapArchiveBackfiller.ts:337-338 and the retired
 *     scripts/repair-swap-archive-side.sql:49-52.
 *   - baseOut = amount0Out if pairs.token1 == wnative,
 *               amount1Out if pairs.token0 == wnative,
 *               else amount0Out (fallback base=token0)
 *     SwapIndexer.baseIsToken0, src/indexers/swaps/SwapIndexer.ts:253-257.
 *   - NULL/missing amount -> "sell" (Number(undefined) is NaN, NaN > 0 false;
 *     SQL: NULL > 0 is NULL so CASE ELSE 'sell') — repair-swap-archive-side.sql:30-32.
 *   - wnative = WRAPPED_NATIVE_ADDRESS from backend/.env, lowercase compare
 *     (SwapIndexer.ts:78 lowercases it once).
 *
 * V2 vs V3 — BOTH TOPICS ARE SWEPT
 * The archive-era rows CAN include V3 swaps: V3 pool support (UniswapV3Pool
 * ABI + SwapIndexer V3 path) has existed since the initial import commit
 * 3f433e9 (2026-07-29), which predates the era end (block 22909938,
 * 2026-07-30 01:10 UTC), and SwapArchiveBackfiller Phase B seeded the archive
 * with a genesis-to-head getLogs walk over BOTH topics
 * (src/services/SwapArchiveBackfiller.ts:34-37, 203) decoding V2 and V3 alike
 * (lines 244-261). So this sweep filters on both topic0 hashes, exactly like
 * LogPoller (src/indexer/LogPoller.ts:293 — `topics: [orListOfTopics]`).
 *
 * EVENT DATA LAYOUT (from the repo ABIs)
 *   V2 Swap (src/indexer/abis/uniswapV2Pair.ts:6):
 *     event Swap(address indexed sender, uint256 amount0In, uint256 amount1In,
 *                uint256 amount0Out, uint256 amount1Out, address indexed to)
 *     sender/to are indexed -> data is 4 unsigned 32-byte words:
 *       word0=amount0In  word1=amount1In  word2=amount0Out  word3=amount1Out
 *   V3 Swap (src/indexer/abis/uniswapV3Pool.ts:13):
 *     event Swap(address indexed sender, address indexed recipient,
 *                int256 amount0, int256 amount1, uint160 sqrtPriceX96,
 *                uint128 liquidity, int24 tick)
 *     sender/recipient are indexed -> data word0=amount0, word1=amount1
 *     (SIGNED, two's complement; positive = into the pool, negative = out).
 *     Normalization mirrors SwapIndexer.v3Amounts (SwapIndexer.ts:268-277):
 *       amountXOut = aX < 0 ? -aX : 0  — then the same side rule applies.
 *
 * WHERE THE TABLES LIVE (verified)
 * `swap_archive`, `swaps` and `pairs` all live in the DEX store — they are
 * implemented side by side in src/database/repositories/PgDexRepositories.ts
 * (PgPairRepository:270, PgSwapRepository:378, PgSwapArchiveRepository:1377) —
 * so DEX_DATABASE_URL is the connection string. In the current .env it equals
 * EXPLORER_DATABASE_URL (same physical database, postgres://.../nest).
 *
 * PHASES
 *   0 (DB, read-only)  — enumerate orphans + load pairs orientation:
 *        SET max_parallel_workers_per_gather = 0;  -- 64MB shm limit on this box
 *        SET statement_timeout = 0;
 *        SELECT a.tx_hash, a.log_index, a.pair, a.side, a.block
 *        FROM swap_archive a
 *        LEFT JOIN swaps s USING (tx_hash, log_index)
 *        WHERE s.tx_hash IS NULL AND a.block <= 22909938;
 *        SELECT address, token0, token1 FROM pairs;
 *   1 (RPC, read-only) — eth_getLogs sweep [min orphan block, max orphan block]
 *        in --chunk windows, topics [[V2_SWAP_TOPIC, V3_SWAP_TOPIC]]; decode,
 *        derive, diff against stored sides. Bisect-once retry per chunk;
 *        resume hint (--from) printed on failure.
 *   2 (DB, --write only) — backup then batched UPDATEs (10k rows/batch, one
 *        transaction per batch, self-limiting `a.side <> v.side` guard):
 *        CREATE TABLE swap_archive_side_backup_YYYYMMDD AS
 *          SELECT tx_hash, log_index, side FROM swap_archive
 *          WHERE block <= 22909938;
 *        UPDATE swap_archive a SET side = v.side
 *        FROM unnest($1::text[], $2::int[], $3::text[]) AS v(tx_hash, log_index, side)
 *        WHERE a.tx_hash = v.tx_hash AND a.log_index = v.log_index
 *          AND a.side <> v.side;
 *
 * ROLLBACK (manual, if ever needed)
 *        UPDATE swap_archive a SET side = b.side
 *        FROM swap_archive_side_backup_YYYYMMDD b
 *        WHERE a.tx_hash = b.tx_hash AND a.log_index = b.log_index
 *          AND a.side <> b.side;
 *
 * USAGE
 *   node scripts/rederive-archive-sides.mjs                  # dry run (default)
 *   node scripts/rederive-archive-sides.mjs --chunk 4000     # bigger windows
 *   node scripts/rederive-archive-sides.mjs --write          # apply repairs
 *   node scripts/rederive-archive-sides.mjs --from 12345678  # resume a sweep
 * Dry run computes and prints planned change counts and writes NOTHING.
 * A resumed (--from) run only repairs orphans at or above that block; a full
 * re-run is idempotent (the <> guard makes repeat UPDATEs no-ops).
 *
 * SANITY EXPECTATION (measured 2026-07-30 against the then-live table):
 * of 1,029,105 orphans, ~1,005,079 carry a wrong side and ~24,026 are already
 * correct. Large deviations from that split deserve investigation before
 * trusting a --write.
 */

import path from "node:path";
import { fileURLToPath } from "node:url";
import { config as loadDotenv } from "dotenv";
import { id as eventTopic } from "ethers";
import pg from "pg";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Last block written by buggy code — both error classes end here (repair-swap-archive-side.sql:26-28). */
const ERA_END_BLOCK = 22909938;

/** Self-hosted Nitro archive node (unmetered). Do NOT sweep 20M+ blocks on Dwellir. */
const DEFAULT_RPC = "http://10.203.77.1:8547";

/** Matches LOG_CHUNK_SIZE=2000 guidance and SwapArchiveBackfiller's chunk (line 176). */
const DEFAULT_CHUNK = 2000;

/** Rows per UPDATE statement in phase 2 (one transaction each). */
const UPDATE_BATCH = 10_000;

/** July 2026 measurement, printed as a sanity signal against this run's counts. */
const EXPECTED_ORPHANS = 1_029_105;
const EXPECTED_WRONG = 1_005_079;
const EXPECTED_ALREADY_CORRECT = EXPECTED_ORPHANS - EXPECTED_WRONG; // 24,026

// Topic0 hashes, computed from the exact ABI signatures the indexer registers
// (src/indexer/abis/uniswapV2Pair.ts:6, uniswapV3Pool.ts:13) and asserted
// against the constants SwapArchiveBackfiller pins (SwapArchiveBackfiller.ts:34-37).
const V2_SWAP_SIG = "Swap(address,uint256,uint256,uint256,uint256,address)";
const V3_SWAP_SIG = "Swap(address,address,int256,int256,uint160,uint128,int24)";
const V2_SWAP_TOPIC = "0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822";
const V3_SWAP_TOPIC = "0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67";
if (eventTopic(V2_SWAP_SIG) !== V2_SWAP_TOPIC || eventTopic(V3_SWAP_SIG) !== V3_SWAP_TOPIC) {
  console.error("FATAL: computed Swap topic hashes do not match the pinned constants — aborting.");
  process.exit(1);
}

const ORPHAN_SQL = `SELECT a.tx_hash, a.log_index, a.pair, a.side, a.block
FROM swap_archive a
LEFT JOIN swaps s USING (tx_hash, log_index)
WHERE s.tx_hash IS NULL AND a.block <= ${ERA_END_BLOCK}`;

const PAIRS_SQL = `SELECT address, token0, token1 FROM pairs`;

const UPDATE_SQL = `UPDATE swap_archive a
SET side = v.side
FROM unnest($1::text[], $2::int[], $3::text[]) AS v(tx_hash, log_index, side)
WHERE a.tx_hash = v.tx_hash AND a.log_index = v.log_index AND a.side <> v.side`;

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function usage() {
  console.log(
    "Usage: node scripts/rederive-archive-sides.mjs [--rpc <url>] [--chunk 2000] [--from <block>] [--write]\n" +
      "  --rpc <url>    archive node RPC (default " + DEFAULT_RPC + ")\n" +
      "  --chunk <n>    eth_getLogs window in blocks (default " + DEFAULT_CHUNK + ")\n" +
      "  --from <block> resume the sweep from this block (printed on failure)\n" +
      "  --write        apply the repair (backup + batched UPDATEs). Default is dry run.",
  );
}

function parseArgs(argv) {
  const args = { rpc: DEFAULT_RPC, chunk: DEFAULT_CHUNK, from: 0, write: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--rpc") args.rpc = argv[++i];
    else if (a === "--chunk") args.chunk = Number.parseInt(argv[++i], 10);
    else if (a === "--from") args.from = Number.parseInt(argv[++i], 10);
    else if (a === "--write") args.write = true;
    else if (a === "-h" || a === "--help") {
      usage();
      process.exit(0);
    } else {
      console.error(`Unknown argument: ${a}`);
      usage();
      process.exit(1);
    }
  }
  if (!args.rpc || !/^https?:\/\//i.test(args.rpc)) {
    console.error("--rpc must be an http(s) URL (the value is not printed: it may carry an API key).");
    process.exit(1);
  }
  if (!Number.isInteger(args.chunk) || args.chunk < 1) {
    console.error(`--chunk must be a positive integer`);
    process.exit(1);
  }
  if (!Number.isInteger(args.from) || args.from < 0) {
    console.error(`--from must be a non-negative integer`);
    process.exit(1);
  }
  return args;
}

// ---------------------------------------------------------------------------
// Decoding helpers
// ---------------------------------------------------------------------------

const TWO_255 = 1n << 255n;
const TWO_256 = 1n << 256n;

/** i-th 32-byte word of log data as an unsigned BigInt, or null when absent. */
function dataWord(data, i) {
  const hex = typeof data === "string" && data.startsWith("0x") ? data.slice(2) : "";
  const start = i * 64;
  if (hex.length < start + 64) return null; // missing word -> NULL doctrine
  return BigInt("0x" + hex.slice(start, start + 64));
}

/** Reinterpret an unsigned 256-bit word as int256 (two's complement). */
function asInt256(u) {
  return u >= TWO_255 ? u - TWO_256 : u;
}

/**
 * Derive the side for one Swap log, replicating SwapIndexer exactly:
 *  - V2: baseOut = data word2 (amount0Out) or word3 (amount1Out)   [v2Amounts]
 *  - V3: aX = int256 word0/word1; amountXOut = aX < 0 ? -aX : 0    [v3Amounts]
 *  - side = baseOut > 0 ? "buy" : "sell"; missing word -> "sell"   [toArchive]
 */
function deriveSide(topic0, data, baseIsToken0) {
  let baseOut;
  if (topic0 === V2_SWAP_TOPIC) {
    baseOut = baseIsToken0 ? dataWord(data, 2) : dataWord(data, 3);
  } else {
    const raw = baseIsToken0 ? dataWord(data, 0) : dataWord(data, 1);
    if (raw === null) baseOut = null;
    else {
      const signed = asInt256(raw);
      baseOut = signed < 0n ? -signed : 0n;
    }
  }
  return baseOut !== null && baseOut > 0n ? "buy" : "sell";
}

/** SwapIndexer.baseIsToken0 (SwapIndexer.ts:253-257). All inputs lowercase. */
function baseIsToken0(token0, token1, wnative) {
  if (token1 === wnative) return true;
  if (token0 === wnative) return false;
  return true;
}

// ---------------------------------------------------------------------------
// RPC
// ---------------------------------------------------------------------------

async function rpcCall(url, method, params, timeoutMs = 120_000) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${method}`);
  const body = await res.json();
  if (body.error) throw new Error(`${method}: ${body.error.message} (code ${body.error.code})`);
  return body.result;
}

function getLogs(rpc, fromBlock, toBlock) {
  return rpcCall(rpc, "eth_getLogs", [
    {
      fromBlock: "0x" + fromBlock.toString(16),
      toBlock: "0x" + toBlock.toString(16),
      // OR-list in topic position 0 — same shape as LogPoller.ts:293 and
      // SwapArchiveBackfiller.ts:203. No address filter: bloom on topic0 is
      // enough and the orphan set spans thousands of pools.
      topics: [[V2_SWAP_TOPIC, V3_SWAP_TOPIC]],
    },
  ]);
}

// ---------------------------------------------------------------------------
// Misc
// ---------------------------------------------------------------------------

const fmt = (n) => n.toLocaleString("en-US");
const redact = (url) => url.replace(/\/\/([^:@/]+):[^@/]+@/, "//$1:***@");
// A hosted provider's URL carries its API key as a path segment: only the host is printed.
const hostOf = (url) => {
  try {
    return new URL(url).host || "(no host)";
  } catch {
    return "(unparseable)";
  }
};

function backupTableName(now = new Date()) {
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, "0");
  const d = String(now.getUTCDate()).padStart(2, "0");
  return `swap_archive_side_backup_${y}${m}${d}`;
}

async function connectDb(databaseUrl) {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  // 64MB shm limit on this box: parallel gather workers trip it on big scans.
  await client.query("SET max_parallel_workers_per_gather = 0");
  // The orphan join and the backup CTAS can legitimately run for minutes.
  await client.query("SET statement_timeout = 0");
  return client;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const args = parseArgs(process.argv.slice(2));

  loadDotenv({ path: path.join(__dirname, "..", ".env") });
  const wnative = (process.env.WRAPPED_NATIVE_ADDRESS ?? "").trim().toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(wnative)) {
    console.error("FATAL: WRAPPED_NATIVE_ADDRESS missing/invalid in backend/.env — it defines base-token orientation.");
    process.exit(1);
  }
  // pairs + swaps + swap_archive all live in the DEX store (PgDexRepositories.ts).
  const databaseUrl = (process.env.DEX_DATABASE_URL ?? "").trim();
  if (!databaseUrl) {
    console.error("FATAL: DEX_DATABASE_URL is not set in backend/.env (the DEX store holds swap_archive AND pairs).");
    process.exit(1);
  }
  if (/dwellir/i.test(args.rpc)) {
    console.warn("WARNING: --rpc points at Dwellir (metered). This sweep can span 20M+ blocks — use the archive node.");
  }

  console.log(`rederive-archive-sides — ${args.write ? "WRITE MODE" : "DRY RUN (no writes)"}`);
  console.log(`  rpc     : ${hostOf(args.rpc)}`);
  console.log(`  db      : ${redact(databaseUrl)}`);
  console.log(`  wnative : ${wnative}`);
  console.log(`  chunk   : ${args.chunk} blocks  |  era end: block ${fmt(ERA_END_BLOCK)}`);

  // ---- Phase 0: enumerate orphans + load pair orientation (read-only) ------
  console.log("\n[phase 0] loading orphan set and pairs from the DEX store...");
  const t0 = Date.now();
  let orphans, pairsMap;
  {
    const db = await connectDb(databaseUrl);
    try {
      const res = await db.query(ORPHAN_SQL);
      orphans = new Map();
      for (const r of res.rows) {
        // Key lowercased for chain-log matching; keep the stored tx_hash verbatim
        // for phase 2 (it is the UPDATE key).
        orphans.set(`${r.tx_hash.toLowerCase()}:${Number(r.log_index)}`, {
          tx: r.tx_hash,
          logIndex: Number(r.log_index),
          pair: String(r.pair).toLowerCase(),
          side: r.side,
          block: Number(r.block),
          seen: false,
        });
      }
      const pres = await db.query(PAIRS_SQL);
      pairsMap = new Map();
      for (const p of pres.rows) {
        pairsMap.set(String(p.address).toLowerCase(), {
          token0: String(p.token0 ?? "").toLowerCase(),
          token1: String(p.token1 ?? "").toLowerCase(),
        });
      }
    } finally {
      await db.end(); // do not hold an idle connection across a multi-hour sweep
    }
  }

  if (orphans.size === 0) {
    console.log("No orphaned rows at block <= " + fmt(ERA_END_BLOCK) + " — nothing to do.");
    return;
  }
  let minBlock = Infinity;
  let maxBlock = -Infinity;
  for (const o of orphans.values()) {
    if (o.block < minBlock) minBlock = o.block;
    if (o.block > maxBlock) maxBlock = o.block;
  }
  console.log(
    `  orphans: ${fmt(orphans.size)} (blocks ${fmt(minBlock)}..${fmt(maxBlock)}) | pairs: ${fmt(pairsMap.size)} | ${((Date.now() - t0) / 1000).toFixed(1)}s`,
  );
  console.log(
    `  sanity : July measurement was ${fmt(EXPECTED_ORPHANS)} orphans, ${fmt(EXPECTED_WRONG)} wrong / ${fmt(EXPECTED_ALREADY_CORRECT)} already correct`,
  );

  // ---- Phase 1: eth_getLogs sweep (read-only) ------------------------------
  const sweepFrom = Math.max(minBlock, args.from);
  const sweepTo = Math.min(maxBlock, ERA_END_BLOCK);
  const partialSweep = sweepFrom > minBlock;
  if (partialSweep) {
    console.log(`  NOTE: --from ${fmt(args.from)} > min orphan block — orphans below it will count as unmatched.`);
  }

  const stats = {
    matched: 0,
    v2: 0,
    v3: 0,
    alreadyCorrect: 0,
    buyToSell: 0,
    sellToBuy: 0,
    pairMissing: 0,
    addrMismatch: 0,
    blockMismatch: 0,
    logsScanned: 0,
  };
  /** [tx_hash (as stored), log_index, derived side] for rows needing an UPDATE. */
  const fixes = [];

  const onLog = (log) => {
    stats.logsScanned++;
    if (log.removed) return;
    const txHash = String(log.transactionHash).toLowerCase();
    const logIndex = Number.parseInt(log.logIndex, 16);
    const o = orphans.get(`${txHash}:${logIndex}`);
    if (!o || o.seen) return;
    o.seen = true;
    stats.matched++;
    const topic0 = String(log.topics?.[0] ?? "").toLowerCase();
    if (topic0 === V2_SWAP_TOPIC) stats.v2++;
    else stats.v3++;
    const addr = String(log.address).toLowerCase();
    // Sanity guards: the archive row must describe THIS log. Mismatches are
    // counted loudly and never updated — do not guess.
    if (addr !== o.pair) {
      stats.addrMismatch++;
      return;
    }
    if (Number.parseInt(log.blockNumber, 16) !== o.block) {
      stats.blockMismatch++;
      return;
    }
    const pair = pairsMap.get(addr);
    if (!pair) {
      // Orientation unverifiable (pairs row gone). The retired SQL repair
      // inner-joined pairs and skipped these too. Expected count: 0.
      stats.pairMissing++;
      return;
    }
    const derived = deriveSide(topic0, log.data, baseIsToken0(pair.token0, pair.token1, wnative));
    if (derived === o.side) {
      stats.alreadyCorrect++;
    } else {
      if (o.side === "buy") stats.buyToSell++;
      else stats.sellToBuy++;
      fixes.push([o.tx, o.logIndex, derived]);
    }
  };

  console.log(`\n[phase 1] sweeping eth_getLogs blocks ${fmt(sweepFrom)}..${fmt(sweepTo)} (${fmt(sweepTo - sweepFrom + 1)} blocks)...`);
  const t1 = Date.now();
  let from = sweepFrom;
  let chunkIdx = 0;
  const totalChunks = Math.ceil((sweepTo - sweepFrom + 1) / args.chunk);
  while (from <= sweepTo) {
    const to = Math.min(sweepTo, from + args.chunk - 1);
    chunkIdx++;
    try {
      let logs;
      try {
        logs = await getLogs(args.rpc, from, to);
      } catch (err) {
        // Bisect-once retry: split the window in half and try each side once.
        const mid = from + Math.floor((to - from) / 2);
        if (mid >= to) throw err; // 1-block window — nothing left to split
        console.warn(`  chunk ${fmt(from)}..${fmt(to)} failed (${err.message}); bisecting once...`);
        const left = await getLogs(args.rpc, from, mid);
        const right = await getLogs(args.rpc, mid + 1, to);
        logs = left.concat(right);
      }
      for (const log of logs) onLog(log);
    } catch (err) {
      const resume =
        `node scripts/rederive-archive-sides.mjs --rpc ${args.rpc} --chunk ${args.chunk} --from ${from}` +
        (args.write ? " --write" : "");
      console.error(`\nFAILED at chunk ${fmt(from)}..${fmt(to)}: ${err.message}`);
      console.error(`RESUME with:\n  ${resume}`);
      console.error("(a resumed run only repairs orphans at block >= that point; a full re-run is idempotent)");
      process.exit(2);
    }

    const elapsed = (Date.now() - t1) / 1000;
    const sweptBlocks = to - sweepFrom + 1;
    const rate = sweptBlocks / Math.max(0.001, elapsed);
    const etaS = (sweepTo - to) / Math.max(1, rate);
    console.log(
      `  chunk ${chunkIdx}/${totalChunks} blocks ${fmt(from)}..${fmt(to)} | logs ${fmt(stats.logsScanned)} | ` +
        `matched ${fmt(stats.matched)}/${fmt(orphans.size)} | fixes ${fmt(fixes.length)} | ` +
        `${rate.toFixed(0)} blk/s | ETA ${(etaS / 60).toFixed(1)}m`,
    );

    if (stats.matched === orphans.size) {
      console.log("  every orphan matched — ending sweep early.");
      break;
    }
    from = to + 1;
  }

  // ---- Results -------------------------------------------------------------
  const unmatched = orphans.size - stats.matched;
  console.log("\n===== RESULTS =====");
  console.log(`  orphans                : ${fmt(orphans.size)}`);
  console.log(`  matched on-chain       : ${fmt(stats.matched)} (V2 ${fmt(stats.v2)}, V3 ${fmt(stats.v3)})`);
  console.log(`  side already correct   : ${fmt(stats.alreadyCorrect)} (expected ~${fmt(EXPECTED_ALREADY_CORRECT)} from the July measurement)`);
  console.log(`  side to fix            : ${fmt(fixes.length)} (expected ~${fmt(EXPECTED_WRONG)}; buy->sell ${fmt(stats.buyToSell)}, sell->buy ${fmt(stats.sellToBuy)})`);
  if (unmatched > 0) {
    console.log(`\n  !!! UNMATCHED ORPHANS  : ${fmt(unmatched)} — never seen in the sweep. NOT updated, NOT guessed.`);
    if (partialSweep) console.log(`  !!! (--from skipped blocks ${fmt(minBlock)}..${fmt(sweepFrom - 1)}; a full run may account for these)`);
    let shown = 0;
    for (const [key, o] of orphans) {
      if (o.seen) continue;
      console.log(`  !!!   e.g. ${key} @ block ${fmt(o.block)}`);
      if (++shown >= 5) break;
    }
    console.log("  !!! investigate before trusting these rows.");
  } else {
    console.log(`  unmatched orphans      : 0`);
  }
  if (stats.pairMissing > 0)
    console.log(`  !!! pair rows missing  : ${fmt(stats.pairMissing)} matched logs had no pairs row — skipped, orientation unverifiable.`);
  if (stats.addrMismatch > 0)
    console.log(`  !!! address mismatches : ${fmt(stats.addrMismatch)} matched logs came from a different contract than swap_archive.pair — skipped.`);
  if (stats.blockMismatch > 0)
    console.log(`  !!! block mismatches   : ${fmt(stats.blockMismatch)} matched logs disagreed with swap_archive.block — skipped.`);

  if (!args.write) {
    console.log(`\nDRY RUN complete — nothing written. Re-run with --write to back up and apply ${fmt(fixes.length)} side fixes.`);
    return;
  }

  // ---- Phase 2: backup + batched UPDATEs (--write only) --------------------
  if (fixes.length === 0) {
    console.log("\n[phase 2] nothing to fix — no writes performed.");
    return;
  }
  const backupTable = backupTableName();
  console.log(`\n[phase 2] applying ${fmt(fixes.length)} fixes (backup first)...`);
  const db = await connectDb(databaseUrl);
  try {
    const existing = await db.query("SELECT to_regclass($1) AS t", [`public.${backupTable}`]);
    if (existing.rows[0]?.t) {
      console.log(`  backup ${backupTable} already exists — keeping it (it holds the pre-repair sides).`);
    } else {
      const ctas = await db.query(
        `CREATE TABLE ${backupTable} AS
         SELECT tx_hash, log_index, side FROM swap_archive WHERE block <= ${ERA_END_BLOCK}`,
      );
      console.log(`  backup ${backupTable} created (${fmt(ctas.rowCount ?? 0)} rows).`);
    }

    let applied = 0;
    for (let i = 0; i < fixes.length; i += UPDATE_BATCH) {
      const batch = fixes.slice(i, i + UPDATE_BATCH);
      const txHashes = batch.map((f) => f[0]);
      const logIndexes = batch.map((f) => f[1]);
      const sides = batch.map((f) => f[2]);
      await db.query("BEGIN");
      try {
        const res = await db.query(UPDATE_SQL, [txHashes, logIndexes, sides]);
        await db.query("COMMIT");
        applied += res.rowCount ?? 0;
      } catch (err) {
        await db.query("ROLLBACK").catch(() => {});
        console.error(`\nUPDATE batch at offset ${i} failed and was rolled back: ${err.message}`);
        console.error(`Batches already committed (${fmt(applied)} rows) stay applied — a re-run is idempotent.`);
        process.exit(3);
      }
      console.log(`  updated ${fmt(Math.min(i + UPDATE_BATCH, fixes.length))}/${fmt(fixes.length)} (rows changed so far: ${fmt(applied)})`);
    }

    console.log("\n===== WRITE SUMMARY =====");
    console.log(`  orphans              : ${fmt(orphans.size)}`);
    console.log(`  matched on-chain     : ${fmt(stats.matched)}`);
    console.log(`  side already correct : ${fmt(stats.alreadyCorrect)}`);
    console.log(`  side fixed (applied) : ${fmt(applied)} of ${fmt(fixes.length)} planned` +
      (applied === fixes.length ? "" : "  (difference = rows whose stored side already equaled the derived side at UPDATE time)"));
    console.log(`  unmatched orphans    : ${fmt(unmatched)}${unmatched > 0 ? "  <-- NOT REPAIRED, see above" : ""}`);
    console.log(`  backup table         : ${backupTable} (rollback SQL in the header of this script)`);
  } finally {
    await db.end();
  }
}

await main();

#!/usr/bin/env node
/**
 * Backfill the nft_sales tape from GENESIS via an eth_getLogs sweep over the
 * venue registry's fill topics (Stage A: Seaport OrderFulfilled). The live
 * NftSaleNormalizer tails only from its cold-start watermark forward; this
 * script recovers everything before it. BUILT, NOT RUN — execution is an
 * operator decision.
 *
 * DOCTRINE (fill-explorer-gap.mjs): standalone operator script, plain Node
 * ESM, no imports from src/. Where behavior must match the app, the src
 * file/line is cited and the semantics are MIRRORED, not imported:
 *   - fill topics + venue slugs: src/nft/venueRegistry.ts (seaport is the only
 *     seeded fillTopics entry; extend BOTH files when a venue lands)
 *   - decode: decodeSeaportOrderFulfilled, src/nft/decoders/seaport.ts
 *     (word-aligned manual parse, orientation, pro-rata allocation — the
 *     fixture tests in seaport.test.ts document the byte layout)
 *   - emitter rule: NftSaleNormalizer's venue pass counts a fill only when the
 *     LOG'S EMITTER is one of the venue's settlementContracts
 *     (src/nft/venueRegistry.ts:54, Seaport 1.6). Anyone can emit a look-alike
 *     OrderFulfilled from their own contract; only Seaport's code emits from
 *     its address. MIRRORED: eth_getLogs is filtered by that address and every
 *     returned log is re-checked, so a provider that ignored the filter still
 *     lets nothing else through
 *   - self-trade rule: MIRRORED. A leg naming one address as buyer AND seller
 *     is the seller's mirror order of an offer accepted through
 *     matchAdvancedOrders, never a sale: no movement proves it, so the live
 *     normalizer drops it (NftSaleNormalizer.provenLeg, counted there as
 *     selfTradeLegs). It is skipped here too and counted as selfTrade, so a
 *     run over blocks the live normalizer already covered cannot bring that
 *     double count back
 *   - movement-evidence rule: otherwise deliberately NOT mirrored. The live
 *     normalizer drops a leg that no same-tx nft_transfers /
 *     nft_1155_transfers row proves; the explorer's NFT transfer history need
 *     not reach back to genesis, so requiring it here would silently drop real
 *     history. Genuine Seaport fills carry their transfers in the same tx, and
 *     the emitter rule already shuts out forged events. Remaining divergence,
 *     rare next to the mirror legs: a leg the live normalizer drops for want
 *     of movement (a token sent to 0x0 instead of the buyer) or joins with its
 *     other half (a third-party match, NftSaleNormalizer.joinThirdPartyMatches)
 *     is written here as decoded. A --write run therefore belongs below the
 *     live normalizer's cold-start block (its "NFT sale normalizer initialized
 *     at live watermark" log line): pass --to, since TO defaults to the head
 *   - insert semantics: PgNftMarketRepository.insertSales — ON CONFLICT
 *     (tx_hash, log_index, fill_index) DO NOTHING, so reruns and overlap with
 *     the live normalizer can never double-write
 *   - pricing: native and WETH (WRAPPED_NATIVE_ADDRESS) value 1:1 at 18
 *     decimals; other ERC-20 currencies store price_native NULL and are KEPT —
 *     the standalone script has no PriceService (honest null, never guessed).
 *     The live normalizer values USDG at the native/USD rate in force at the
 *     sale's block; scripts/repair-nft-usdg-prices.mjs gives backfilled USDG
 *     rows that value wherever the reference pool's trades are still stored
 *
 * CHECKPOINTED: with --write, progress persists in the explorer meta table
 * under 'script:nft_sales_backfill_block' after every chunk, so a rerun
 * resumes instead of rescanning (pass --from to override). Dry-run keeps no
 * checkpoint — it touches no database at all.
 *
 * USAGE
 *   node scripts/backfill-nft-sales.mjs [--from <block>] [--to <block>]
 *     [--rpc <url>] [--chunk 2000] [--pace-ms 150] [--write]
 *
 * Default is DRY-RUN: fetches + decodes and prints per-chunk counts, touches
 * no database (it does not even connect). --write applies inserts, one
 * transaction per chunk, and advances the checkpoint. PACED: sleeps between
 * chunks so the sweep never monopolizes the node or the DB writer.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config as loadDotenv } from "dotenv";
import pg from "pg";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// HostDudes production hold (2026-08-11, aacc7e3): while the HOLD marker
// exists, eth_getLogs and historical eth_getBlockByNumber are FORBIDDEN
// traffic — exactly what this script sends. Same physical marker as
// fill-explorer-gap.mjs; delete only upon HostDudes' separate written release.
const holdFile = path.join(__dirname, "..", "..", "infra", "robinhood-nitro", "HOLD");
if (fs.existsSync(holdFile)) {
  console.error("BLOCKED: HostDudes production HOLD is in effect.");
  console.error(`Read the terms: ${holdFile}`);
  console.error("This script sends traffic the hold forbids (eth_getLogs / historical eth_getBlockByNumber).");
  process.exit(1);
}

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
    "Usage: node scripts/backfill-nft-sales.mjs [--from <block>] [--to <block>] " +
      "[--rpc <url>] [--chunk 2000] [--pace-ms 150] [--write]",
  );
  console.error("  Dry-run by default (no database connection). --write inserts + checkpoints.");
  process.exit(msg ? 1 : 0);
}
if (has("--help") || has("-h")) usage();

const FROM_ARG = flag("--from", "");
const TO_ARG = flag("--to", "");
const CHUNK = Number.parseInt(flag("--chunk", "2000"), 10);
const PACE_MS = Number.parseInt(flag("--pace-ms", "150"), 10);
const RPC_URL = flag("--rpc", process.env.RPC_URL);
const WRITE = has("--write");
const DB_URL = process.env.EXPLORER_DATABASE_URL;
const WETH = (process.env.WRAPPED_NATIVE_ADDRESS ?? "").toLowerCase();

if (!Number.isInteger(CHUNK) || CHUNK < 1) usage("--chunk must be a positive integer");
if (!Number.isInteger(PACE_MS) || PACE_MS < 0) usage("--pace-ms must be >= 0");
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

// -------------------------------- constants ---------------------------------

/** OrderFulfilled topic0 — src/nft/decoders/seaport.ts:10 / venueRegistry.ts. */
const SEAPORT_TOPIC = "0x9d9af8e38d66c62e2c12f0225249fd9d721c54b83f48d9352c97c6cacdcb6f31";
/**
 * The only emitter whose OrderFulfilled counts: the Seaport 1.6 settlement
 * contract, venueRegistry.ts:54 (the seaport entry's settlementContracts,
 * which the live normalizer's emitter check reads). Lowercase.
 */
const SEAPORT_SETTLEMENT = "0x0000000000000068f116a894984e2db1123eb395";
/** venue slug for rows this sweep writes — venueRegistry.ts seaport entry. */
const VENUE = "seaport";
const ZERO = "0x0000000000000000000000000000000000000000";
/** Checkpoint meta key (explorer meta table). Script-owned; the live
 * normalizer's watermark (explorer:nft_sales_block) is deliberately separate. */
const CHECKPOINT_KEY = "script:nft_sales_backfill_block";
/** Same column list as PgNftMarketRepository.insertSales. */
const SALE_COLS = [
  "tx_hash", "log_index", "fill_index", "block_number", "ts", "contract", "token_id",
  "standard", "amount", "buyer", "seller", "venue", "kind", "currency", "price_raw",
  "price_native",
];
const RPC_TIMEOUT_MS = 10_000;
const LOG_TIMEOUT_MS = 45_000;
/** Mirrors MAX_ITEMS, src/nft/decoders/seaport.ts. */
const MAX_ITEMS = 256;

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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** One chunk fetch with a single halved-range retry (fill-explorer-gap.mjs idiom). */
async function fetchLogs(a, b) {
  const get = (x, y) =>
    rpc(
      "eth_getLogs",
      [{ fromBlock: hex(x), toBlock: hex(y), address: SEAPORT_SETTLEMENT, topics: [[SEAPORT_TOPIC]] }],
      LOG_TIMEOUT_MS,
    );
  try {
    return await get(a, b);
  } catch (err) {
    if (b <= a) throw err;
    const mid = a + Math.floor((b - a) / 2);
    console.error(`  chunk [${a}-${b}] failed (${err.message}); retrying halved`);
    return (await get(a, mid)).concat(await get(mid + 1, b));
  }
}

// ------------------------- seaport decode (mirror) ---------------------------
// Mirror of decodeSeaportOrderFulfilled, src/nft/decoders/seaport.ts. The
// byte layout and orientation rules are documented there (and byte-exactly in
// seaport.test.ts). Malformed data returns null: skip, never guess.

function addressFromTopic(topic) {
  if (!topic || topic.length < 66) return null;
  return ("0x" + topic.slice(26)).toLowerCase();
}

function dataWords(data) {
  if (!data || !data.startsWith("0x")) return null;
  const h = data.slice(2);
  if (h.length === 0 || h.length % 64 !== 0) return null;
  const out = [];
  try {
    for (let i = 0; i < h.length; i += 64) out.push(BigInt("0x" + h.slice(i, i + 64)));
  } catch {
    return null;
  }
  return out;
}

function addressWord(w) {
  if (w >= 1n << 160n) return null;
  return "0x" + w.toString(16).padStart(40, "0");
}

function decodeOrderFulfilled(log) {
  const offerer = addressFromTopic(log.topics?.[1]);
  const zone = addressFromTopic(log.topics?.[2]);
  if (!offerer || zone === null) return null;
  const w = dataWords(log.data);
  if (!w || w.length < 4) return null;
  const recipient = addressWord(w[1]);
  if (recipient === null) return null;

  const arrayAt = (offsetWord, size) => {
    if (offsetWord % 32n !== 0n) return null;
    const lenIdx = Number(offsetWord / 32n);
    if (!Number.isSafeInteger(lenIdx) || lenIdx >= w.length) return null;
    const len = w[lenIdx];
    if (len > BigInt(MAX_ITEMS)) return null;
    const n = Number(len);
    if (lenIdx + 1 + n * size > w.length) return null;
    const items = [];
    for (let i = 0; i < n; i++) items.push(w.slice(lenIdx + 1 + i * size, lenIdx + 1 + (i + 1) * size));
    return items;
  };

  const offerRaw = arrayAt(w[2], 4);
  const considerationRaw = arrayAt(w[3], 5);
  if (!offerRaw || !considerationRaw) return null;

  const parse = (t, withRecipient) => {
    const token = addressWord(t[1]);
    if (token === null || t[0] > 5n) return null;
    const item = { itemType: t[0], token, identifier: t[2], amount: t[3] };
    if (withRecipient) {
      const r = addressWord(t[4]);
      if (r === null) return null;
      item.recipient = r;
    }
    return item;
  };
  const offer = [];
  for (const t of offerRaw) {
    const item = parse(t, false);
    if (!item) return null;
    offer.push(item);
  }
  const consideration = [];
  for (const t of considerationRaw) {
    const item = parse(t, true);
    if (!item) return null;
    consideration.push(item);
  }

  const isNft = (i) => i.itemType === 2n || i.itemType === 3n;
  const isPay = (i) => i.itemType === 0n || i.itemType === 1n;
  const offerNfts = offer.filter(isNft);
  const considerationNfts = consideration.filter(isNft);
  const bothSides = offerNfts.length > 0 && considerationNfts.length > 0;
  const payment = bothSides ? [] : offerNfts.length > 0 ? consideration.filter(isPay) : offer.filter(isPay);

  let currency = null;
  let priced = false;
  let total = 0n;
  if (payment.length > 0) {
    const keys = new Set(payment.map((p) => (p.itemType === 0n ? "native" : p.token)));
    if (keys.size === 1) {
      priced = true;
      currency = payment[0].itemType === 0n ? null : payment[0].token;
      for (const p of payment) total += p.amount;
    }
  }
  const n = offerNfts.length + considerationNfts.length;
  const base = priced && n > 0 ? total / BigInt(n) : 0n;
  const remainder = priced && n > 0 ? total % BigInt(n) : 0n;

  const legs = [];
  const push = (item, buyer, seller) => {
    const fillIndex = legs.length;
    legs.push({
      fillIndex,
      contract: item.token,
      tokenId: item.identifier.toString(),
      standard: item.itemType === 2n ? "erc721" : "erc1155",
      amount: item.itemType === 2n ? "1" : item.amount.toString(),
      buyer,
      seller,
      priced,
      currency: priced ? currency : null,
      priceRaw: priced ? (base + (fillIndex === 0 ? remainder : 0n)).toString() : "0",
    });
  };
  for (const item of offerNfts) push(item, recipient, offerer);
  for (const item of considerationNfts) push(item, item.recipient, recipient);
  return legs;
}

/** Native/WETH value 1:1 at 18 decimals; other currencies honestly NULL. */
function priceNative(priced, currency, priceRaw) {
  if (!priced) return null;
  if (currency !== null && currency !== WETH) return null;
  const v = Number(priceRaw) / 1e18;
  return Number.isFinite(v) ? v : null;
}

// ------------------------------ database side -------------------------------

let db = null;
if (WRITE) {
  db = new pg.Client({ connectionString: DB_URL });
  await db.connect();
}

async function readCheckpoint() {
  if (!db) return null;
  const { rows } = await db.query(`SELECT value FROM meta WHERE key = $1`, [CHECKPOINT_KEY]);
  const v = rows[0] ? Number(rows[0].value) : NaN;
  return Number.isFinite(v) ? v : null;
}

/**
 * Exact block timestamps from the DB where available (blocks are NEVER pruned
 * — schema-explorer.sql), interpolated between chunk-edge headers otherwise.
 * Header fetches are two per chunk, not one per block — the cheap path.
 */
async function tsForBlocks(blockNumbers, lo, hi) {
  const out = new Map();
  if (db && blockNumbers.length > 0) {
    const { rows } = await db.query(`SELECT number, ts FROM blocks WHERE number = ANY($1)`, [blockNumbers]);
    for (const r of rows) out.set(Number(r.number), Number(r.ts));
  }
  if (blockNumbers.every((n) => out.has(n))) return out;
  const [a, b] = await Promise.all([
    rpc("eth_getBlockByNumber", [hex(lo), false]),
    rpc("eth_getBlockByNumber", [hex(hi), false]),
  ]);
  const tsA = num(a.timestamp);
  const tsB = num(b.timestamp);
  for (const n of blockNumbers) {
    if (out.has(n)) continue;
    out.set(n, hi === lo ? tsA : tsA + Math.round(((n - lo) * (tsB - tsA)) / (hi - lo)));
  }
  return out;
}

/** Patch zero-address parties from the stored same-tx ERC-721 transfer join
 * (write mode only). This is the normalizer's patch from before its evidence
 * rule (NftSaleNormalizer.provenLeg): zero parties only, and a row with no
 * transfer to patch from keeps its honest zeroes instead of being dropped. */
async function patchParties(rows) {
  if (!db) return rows;
  const need = rows.filter((r) => r.buyer === ZERO || r.seller === ZERO);
  if (need.length === 0) return rows;
  const hashes = [...new Set(need.map((r) => r.tx_hash))];
  const { rows: transfers } = await db.query(
    `SELECT tx_hash, contract, token_id, from_addr, to_addr FROM nft_transfers WHERE tx_hash = ANY($1)`,
    [hashes],
  );
  const byKey = new Map(transfers.map((t) => [`${t.tx_hash}|${t.contract}|${t.token_id}`, t]));
  for (const r of need) {
    const t = byKey.get(`${r.tx_hash}|${r.contract}|${r.token_id}`);
    if (!t) continue;
    if (r.buyer === ZERO) r.buyer = t.to_addr;
    if (r.seller === ZERO) r.seller = t.from_addr;
  }
  return rows;
}

async function insertChunk(rows) {
  if (!db || rows.length === 0) return 0;
  // One transaction per chunk; ON CONFLICT DO NOTHING mirrors insertSales.
  await db.query("BEGIN");
  try {
    let inserted = 0;
    // 16 params/row: chunk to stay far under the 60k statement param cap
    // (PG_PARAM_LIMIT, PgExplorerRepositories.ts:39).
    const per = Math.floor(60000 / SALE_COLS.length);
    for (let i = 0; i < rows.length; i += per) {
      const slice = rows.slice(i, i + per);
      const params = [];
      const tuples = slice.map((r) => {
        const vals = SALE_COLS.map((c) => r[c]);
        const marks = vals.map((v) => {
          params.push(v);
          return `$${params.length}`;
        });
        return `(${marks.join(",")})`;
      });
      const res = await db.query(
        `INSERT INTO nft_sales (${SALE_COLS.join(", ")}) VALUES ${tuples.join(", ")}
         ON CONFLICT (tx_hash, log_index, fill_index) DO NOTHING`,
        params,
      );
      inserted += res.rowCount ?? 0;
    }
    await db.query(`INSERT INTO meta (key, value) VALUES ($1, $2)
                    ON CONFLICT(key) DO UPDATE SET value = excluded.value`, [
      CHECKPOINT_KEY, String(rows[rows.length - 1].block_number),
    ]);
    await db.query("COMMIT");
    return inserted;
  } catch (err) {
    await db.query("ROLLBACK");
    throw err;
  }
}

// --------------------------------- sweep ------------------------------------

const head = num(await rpc("eth_blockNumber"));
const TO = TO_ARG ? Number.parseInt(TO_ARG, 10) : head;
let FROM;
if (FROM_ARG) {
  FROM = Number.parseInt(FROM_ARG, 10);
} else {
  const cp = await readCheckpoint();
  FROM = cp !== null ? cp + 1 : 0; // genesis by default
}
if (!Number.isInteger(FROM) || FROM < 0) usage("--from must be a non-negative integer");
if (!Number.isInteger(TO) || TO < FROM) usage("--to must be >= --from");

console.log(
  `${WRITE ? "WRITE" : "DRY-RUN"}: sweeping OrderFulfilled over [${FROM}, ${TO}] ` +
    `chunk=${CHUNK} pace=${PACE_MS}ms venue=${VENUE} emitter=${SEAPORT_SETTLEMENT}`,
);

let totalLogs = 0;
let totalSales = 0;
let totalInserted = 0;
let totalSkipped = 0;
let totalForeign = 0;
let totalSelfTrade = 0;

for (let a = FROM; a <= TO; a += CHUNK) {
  const b = Math.min(TO, a + CHUNK - 1);
  const logs = await fetchLogs(a, b);
  totalLogs += logs.length;

  const rows = [];
  const blockSet = new Set();
  for (const log of logs) {
    // The emitter rule never rests on the provider honoring the address filter.
    if (String(log.address ?? "").toLowerCase() !== SEAPORT_SETTLEMENT) {
      totalForeign += 1;
      continue;
    }
    const legs = decodeOrderFulfilled(log);
    if (legs === null) {
      totalSkipped += 1;
      continue;
    }
    const blockNumber = num(log.blockNumber);
    blockSet.add(blockNumber);
    for (const leg of legs) {
      // The seller's mirror leg (buyer = seller): never a sale, and the live
      // normalizer drops it, so neither may this sweep (header: self-trade rule).
      if (leg.buyer !== ZERO && leg.buyer === leg.seller) {
        totalSelfTrade += 1;
        continue;
      }
      rows.push({
        tx_hash: log.transactionHash.toLowerCase(),
        log_index: num(log.logIndex),
        fill_index: leg.fillIndex,
        block_number: blockNumber,
        ts: 0, // resolved below
        contract: leg.contract,
        token_id: leg.tokenId,
        standard: leg.standard,
        amount: leg.amount,
        buyer: leg.buyer,
        seller: leg.seller,
        venue: VENUE,
        kind: "sale",
        currency: leg.priced ? leg.currency : null,
        price_raw: leg.priced ? leg.priceRaw : "0",
        price_native: priceNative(leg.priced, leg.currency, leg.priceRaw),
      });
    }
  }
  totalSales += rows.length;

  if (rows.length > 0 && WRITE) {
    const tsMap = await tsForBlocks([...blockSet], a, b);
    for (const r of rows) r.ts = tsMap.get(r.block_number) ?? 0;
    await patchParties(rows);
    totalInserted += await insertChunk(rows);
  }
  console.log(
    `[${a}-${b}] logs=${logs.length} sales=${rows.length}` +
      (WRITE ? ` inserted(chunk-total)=${totalInserted}` : "") +
      (totalSkipped ? ` skipped=${totalSkipped}` : "") +
      (totalForeign ? ` foreignEmitter=${totalForeign}` : "") +
      (totalSelfTrade ? ` selfTrade=${totalSelfTrade}` : ""),
  );
  if (PACE_MS > 0 && b < TO) await sleep(PACE_MS);
}

console.log(
  `DONE: logs=${totalLogs} saleRows=${totalSales} ` +
    (WRITE ? `inserted=${totalInserted} ` : "(dry-run, nothing written) ") +
    `undecodable=${totalSkipped} foreignEmitter=${totalForeign} selfTrade=${totalSelfTrade}`,
);
if (db) await db.end();

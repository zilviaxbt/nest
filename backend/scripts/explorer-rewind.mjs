#!/usr/bin/env node
/**
 * Explorer rewind: remove every explorer row above a block, reverse the
 * derived tables those rows fed, and move the explorer's cursors back, so the
 * explorer re-ingests the range from the canonical chain.
 *
 * Built for the 2026-10-11 node divergence. The Nitro node served its own fork
 * for blocks 86,103,573 .. 86,164,138 (the stored hashes differ from the
 * official chain from 86,103,573 on; 86,103,572 matches) and the explorer,
 * which reads the node only and has no reorg handling, stored them. Every
 * insert in CoreIndexer.persistWindow is ON CONFLICT DO NOTHING or a partial
 * DO UPDATE, so a re-ingest over the stored rows would neither remove nor
 * replace them; and the additive tables apply a block's effects only when its
 * `blocks` row is new. Hence: reverse, delete, re-ingest.
 *
 *   node scripts/explorer-rewind.mjs --to 86103572 [--expect-hash 0x...]
 *   node scripts/explorer-rewind.mjs --to 86103572 --write --dir ~/explorer-rewind/<stamp>
 *   node scripts/explorer-rewind.mjs --undo ~/explorer-rewind/<stamp> [--write]
 *
 * Dry run by default: it reads the cursors, counts the rows above --to, plans
 * every DELETE with EXPLAIN, computes each reversal, and writes nothing.
 *
 * What --write does, each step once (the state file in --dir records it, so a
 * stopped run resumes where it was, and no reversal is applied twice):
 *   1. backup: every row above --to of each range table, to CSV in --dir
 *      (docker exec <container> psql COPY ... TO STDOUT);
 *   2. token_balances: subtracts the deltas CoreIndexer.balanceDeltasFor added
 *      for the stored token_transfers (balanceDeltas.ts: +amount to the
 *      recipient, -amount from the sender, the integer part of the amount);
 *   3. address_stats: subtracts sent/recv/created_contracts the way
 *      persistWindow's touches added them (one sent per tx from, one recv per
 *      tx to, one created per contract creation's creator), then removes the
 *      rows first seen above --to that hold nothing else. first/last seen and
 *      is_contract are LEAST/GREATEST and stay;
 *   4. nft_1155_balances: subtracts aggregate1155Deltas' deltas (burn
 *      addresses excluded, zero amounts skipped). last_* stay;
 *   5. nft_tokens: every token whose owner was last set above --to gets the
 *      owner of its newest stored transfer below the range, or is removed when
 *      it has none (nft_transfers rows above --to are deleted in step 7);
 *   6. address_relationships: subtracts what RelationshipAggregator's sweep
 *      added for the blocks above --to it has covered (explorerRelBlock),
 *      computed with aggregateTxRange/aggregateTransferRange's own SQL and the
 *      RelationshipDeltaAccumulator arithmetic; rows left with no tx and no
 *      transfer are removed. first/last ts stay;
 *   7. deletes, in block batches: nft_sales, nft_1155_transfers, nft_transfers,
 *      token_transfers, logs, native_transfers, contract_creations,
 *      explorer_blocked_blocks, transactions, and blocks last;
 *   8. meta: explorerLastBlock = --to; explorerRelBlock and
 *      explorer:nft_sales_block to at most --to; nftStatsLastSeenBlock and
 *      nftStatsLastEdgeTs removed, so NftStatsJob re-seeds on the next boot.
 *      The alerts cursors re-anchor by themselves (AlertsEvaluator).
 *
 * Every reversal's deltas are written to CSV in --dir before they are applied,
 * and --undo <dir> puts everything back: the CSV rows (COPY FROM), the deltas
 * with the opposite sign, the nft_tokens rows, and the meta keys. It refuses
 * once any block above --to has been re-ingested, because the re-ingested
 * blocks' effects would then be counted twice.
 *
 * Safety: --write needs the explorer role stopped (pm2, or --explorer-stopped
 * where pm2 cannot be read), refuses inside the 00:30-05:45Z dump window and
 * stops before its next transaction once it opens (exit 3; rerun with the
 * same --dir), holds before every transaction while the DEX live tail is more
 * than 500 blocks behind (resumes at 350 or less; the lag is read from the
 * :9090 monitor, since the box's RPC_URL is the node) and ends after 5
 * unreadable probes (exit 4). statement_timeout and lock_timeout are set per
 * transaction. The explorer lag gate does not apply: the explorer is stopped.
 *
 * Never touched: the DEX tables, alerts (notifications and dedup rows for
 * events of the bad chain stay; most of those events exist on the canonical
 * chain too, so their dedup rows prevent a second delivery), nft_collections
 * and nft_collection_stats (NftStatsJob recomputes them from nft_sales and
 * nft_tokens once re-seeded), and the retention, storage and delta floors.
 *
 * Node ESM, no imports from src/: the mirrored SQL and arithmetic cite their
 * source, and the test suite checks them against it.
 */
import { execFileSync, spawn } from "node:child_process";
import {
  closeSync,
  createReadStream,
  createWriteStream,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

// ------------------------------- constants --------------------------------

/** CoreIndexer META_EXPLORER_LAST_BLOCK; relationshipCoverage META_REL_BLOCK; NftSaleNormalizer META_NFT_SALES_BLOCK; NftStatsJob keys. */
export const META_EXPLORER_LAST_BLOCK = "explorerLastBlock";
export const META_REL_BLOCK = "explorerRelBlock";
export const META_NFT_SALES_BLOCK = "explorer:nft_sales_block";
export const META_NFT_STATS_LAST_SEEN = "nftStatsLastSeenBlock";
export const META_NFT_STATS_LAST_EDGE = "nftStatsLastEdgeTs";
export const META_DELTA_FLOOR = "explorer:delta_floor_block";
export const META_RETENTION_FLOORS = "explorer:retention_floors";
/** NftRepository NFT_BURN_ADDRESSES. */
export const NFT_BURN_ADDRESSES = Object.freeze([
  "0x0000000000000000000000000000000000000000",
  "0x000000000000000000000000000000000000dead",
]);
/** dexLivePriority: DEX_LIVE_LAG_YIELD_BLOCKS / DEX_LIVE_LAG_RESUME_BLOCKS. */
export const DEX_LAG_YIELD_BLOCKS = 500;
export const DEX_LAG_RESUME_BLOCKS = 350;
/** The nightly dump window, in minutes of the UTC day: 00:30 through 05:45. */
export const DUMP_WINDOW_FIRST_MINUTE = 30;
export const DUMP_WINDOW_LAST_MINUTE = 5 * 60 + 45;
/** Consecutive failed gate probes that end the run. */
export const GATE_MAX_FAILURES = 5;
/** Attempts per transaction when Postgres aborts it for a deadlock, a serialization failure or a lock timeout. */
export const TX_MAX_ATTEMPTS = 3;
const RETRYABLE_SQLSTATES = new Set(["40P01", "40001", "55P03"]);
/** Rows per VALUES list (pg allows 65,535 parameters; the widest list here has 8 per row). */
export const VALUES_CHUNK_ROWS = 5_000;

/** The range tables, in delete order: children of the block first, `blocks` last. */
export const RANGE_TABLES = Object.freeze([
  { table: "nft_sales", column: "block_number" },
  { table: "nft_1155_transfers", column: "block_number" },
  { table: "nft_transfers", column: "block_number" },
  { table: "token_transfers", column: "block_number" },
  { table: "logs", column: "block_number" },
  { table: "native_transfers", column: "block_number" },
  { table: "contract_creations", column: "block_number" },
  { table: "explorer_blocked_blocks", column: "block_number" },
  { table: "transactions", column: "block_number" },
  { table: "blocks", column: "number" },
]);
/** Tables whose DELETE must not plan a sequential scan: they hold hundreds of millions of rows. */
export const NO_SEQ_SCAN_TABLES = Object.freeze(["logs", "token_transfers", "native_transfers", "transactions"]);

/** The steps of a write run, in order. */
export const STEPS = Object.freeze([
  "backup",
  "token_balances",
  "address_stats",
  "nft_1155_balances",
  "nft_tokens",
  "address_relationships",
  "deletes",
  "meta",
]);

export const DEFAULTS = Object.freeze({
  batchBlocks: 2_000,
  pauseMs: 250,
  statementTimeoutMs: 600_000,
  lockTimeoutMs: 10_000,
  gateSleepMs: 5_000,
  monitorUrl: "http://127.0.0.1:9090/metrics.json",
  pgContainer: "nest-pg",
});

// ---------------------------------- SQL -----------------------------------

const SQL_MAX_BLOCK = `SELECT MAX(number) AS hi FROM blocks`;
const SQL_BLOCK_HASHES = `SELECT number, hash, parent_hash FROM blocks WHERE number IN ($1, $2) ORDER BY number`;
const SQL_META_GET = `SELECT key, value FROM meta WHERE key = ANY($1)`;
/** PgMetaRepository.set, unchanged. */
const SQL_META_SET = `INSERT INTO meta (key, value) VALUES ($1, $2) ON CONFLICT(key) DO UPDATE SET value=excluded.value`;
const SQL_META_DELETE = `DELETE FROM meta WHERE key = ANY($1)`;
const SQL_COUNT_RANGE = (t, c) => `SELECT COUNT(*) AS n FROM ${t} WHERE ${c} BETWEEN $1 AND $2`;
const SQL_DELETE_RANGE = (t, c) => `DELETE FROM ${t} WHERE ${c} BETWEEN $1 AND $2`;

/**
 * token_balances (step 2). balanceDeltas.ts parseTransferAmount takes the
 * integer part of the decimal string (BigInt of `split(".")[0]`) and skips a
 * value that is not one; BalanceDeltaAccumulator adds +amount to `to` and
 * -amount to `from`, and keys that net to zero write nothing. The reversal is
 * the same sum with the signs swapped.
 */
const SQL_BALANCE_DELTAS = `WITH t AS (
  SELECT token, from_addr, to_addr,
         CASE WHEN btrim(amount) ~ '^-?[0-9]+(\\.[0-9]*)?$' THEN trunc(btrim(amount)::numeric) END AS amt
  FROM token_transfers WHERE block_number BETWEEN $1 AND $2
), legs AS (
  SELECT token, to_addr AS address, amt AS delta FROM t WHERE amt IS NOT NULL
  UNION ALL
  SELECT token, from_addr AS address, -amt AS delta FROM t WHERE amt IS NOT NULL
)
SELECT token, address, SUM(delta)::text AS delta FROM legs
GROUP BY token, address HAVING SUM(delta) <> 0
ORDER BY token, address`;
const SQL_BALANCES_APPLY = (values) => `UPDATE token_balances b SET balance = b.balance - d.delta
FROM (VALUES ${values}) AS d(token, address, delta)
WHERE b.token = d.token AND b.address = d.address`;

/**
 * address_stats (step 3). persistWindow's touches: for each transaction of a
 * new block, `seen(tx.from).sent += 1` and `seen(tx.to).recv += 1` (nothing
 * for a null `to`); for each contract creation, `seen(cc.creator).created +=
 * 1`. Addresses are lowercased at the write (PgAddressRepository.touchMany).
 */
const SQL_ADDRESS_DELTAS = `WITH tx AS (
  SELECT lower(from_addr) AS from_addr, lower(to_addr) AS to_addr
  FROM transactions WHERE block_number BETWEEN $1 AND $2
), s AS (SELECT from_addr AS address, COUNT(*) AS n FROM tx GROUP BY from_addr),
r AS (SELECT to_addr AS address, COUNT(*) AS n FROM tx WHERE to_addr IS NOT NULL GROUP BY to_addr),
c AS (
  SELECT lower(creator) AS address, COUNT(*) AS n
  FROM contract_creations WHERE block_number BETWEEN $1 AND $2 GROUP BY lower(creator)
), k AS (
  SELECT address FROM s UNION SELECT address FROM r UNION SELECT address FROM c
)
SELECT k.address, COALESCE(s.n, 0)::bigint AS sent, COALESCE(r.n, 0)::bigint AS recv, COALESCE(c.n, 0)::bigint AS created
FROM k LEFT JOIN s USING (address) LEFT JOIN r USING (address) LEFT JOIN c USING (address)
ORDER BY k.address`;
const SQL_ADDRESS_APPLY = (values) => `UPDATE address_stats a SET
  sent_count = GREATEST(0, a.sent_count - d.sent),
  recv_count = GREATEST(0, a.recv_count - d.recv),
  created_contracts = GREATEST(0, a.created_contracts - d.created)
FROM (VALUES ${values}) AS d(address, sent, recv, created)
WHERE a.address = d.address`;
/** An address first seen above --to that holds nothing after the subtraction only ever appeared on the bad chain. */
const SQL_ADDRESS_ORPHANS = `DELETE FROM address_stats
WHERE first_seen_block BETWEEN $1 AND $2 AND sent_count = 0 AND recv_count = 0 AND created_contracts = 0`;

/**
 * nft_1155_balances (step 4). NftRepository.aggregate1155Deltas: BigInt(amount),
 * a value it cannot parse or a zero contributes nothing; +amount to `to` and
 * -amount to `from` unless the address is a burn address.
 */
const SQL_1155_DELTAS = `WITH t AS (
  SELECT contract, token_id, from_addr, to_addr, amount::numeric AS amt
  FROM nft_1155_transfers
  WHERE block_number BETWEEN $1 AND $2 AND amount ~ '^[0-9]+$' AND amount::numeric <> 0
), legs AS (
  SELECT contract, token_id, to_addr AS owner, amt AS delta FROM t WHERE to_addr <> ALL($3)
  UNION ALL
  SELECT contract, token_id, from_addr AS owner, -amt AS delta FROM t WHERE from_addr <> ALL($3)
)
SELECT contract, token_id, owner, SUM(delta)::text AS delta FROM legs
GROUP BY contract, token_id, owner HAVING SUM(delta) <> 0
ORDER BY contract, token_id, owner`;
const SQL_1155_APPLY = (values) => `UPDATE nft_1155_balances b
SET amount = (b.amount::numeric - d.delta)::text
FROM (VALUES ${values}) AS d(contract, token_id, owner, delta)
WHERE b.contract = d.contract AND b.token_id = d.token_id AND b.owner = d.owner`;

/** nft_tokens (step 5): the rows whose owner was last set in the range, and each token's newest transfer below it. */
const SQL_NFT_TOKENS_IN_RANGE = `SELECT contract, token_id, owner, last_block, last_log_index, last_ts
FROM nft_tokens WHERE last_block BETWEEN $1 AND $2 ORDER BY contract, token_id`;
const SQL_NFT_PREVIOUS_OWNERS = (values) => `SELECT DISTINCT ON (n.contract, n.token_id)
  n.contract, n.token_id, n.to_addr AS owner, n.block_number, n.log_index, n.ts
FROM nft_transfers n JOIN (VALUES ${values}) AS k(contract, token_id)
  ON k.contract = n.contract AND k.token_id = n.token_id
WHERE n.block_number < $1
ORDER BY n.contract, n.token_id, n.block_number DESC, n.log_index DESC`;
/** The owner write of PgNftRepository.upsertTransfers, without its latest-wins guard: these rows are being moved back. */
const SQL_NFT_TOKENS_SET = (values) => `UPDATE nft_tokens t SET
  owner = d.owner, last_block = d.last_block, last_log_index = d.last_log_index, last_ts = d.last_ts
FROM (VALUES ${values}) AS d(contract, token_id, owner, last_block, last_log_index, last_ts)
WHERE t.contract = d.contract AND t.token_id = d.token_id`;
const SQL_NFT_TOKENS_DELETE = (values) => `DELETE FROM nft_tokens t
USING (VALUES ${values}) AS d(contract, token_id)
WHERE t.contract = d.contract AND t.token_id = d.token_id`;
/** Undo: put a removed or moved row back as it was (token_uri/image/metadata of a removed row are lost; NftImageJob refetches). */
const SQL_NFT_TOKENS_RESTORE = (values) => `INSERT INTO nft_tokens (contract, token_id, owner, last_block, last_log_index, last_ts)
VALUES ${values}
ON CONFLICT(contract, token_id) DO UPDATE SET
  owner = excluded.owner, last_block = excluded.last_block, last_log_index = excluded.last_log_index, last_ts = excluded.last_ts`;

/**
 * address_relationships (step 6). PgRelationshipRepository.aggregateTxRange and
 * aggregateTransferRange, unchanged, and the RelationshipDeltaAccumulator
 * fold in foldRelationshipAggs below.
 */
const SQL_REL_TX_AGG = `SELECT from_addr AS src, to_addr AS dst,
              COUNT(*) AS tx,
              SUM(CASE WHEN status = 1 THEN 1 ELSE 0 END) AS success,
              SUM(CASE WHEN status = 0 THEN 1 ELSE 0 END) AS fail,
              SUM(CAST(value AS DOUBLE PRECISION)) AS "nativeVal",
              SUM(CASE WHEN input != '0x' THEN 1 ELSE 0 END) AS calls,
              MIN(ts) AS "firstTs", MAX(ts) AS "lastTs"
       FROM transactions
       WHERE block_number BETWEEN $1 AND $2 AND to_addr IS NOT NULL
       GROUP BY from_addr, to_addr`;
const SQL_REL_TRANSFER_AGG = `SELECT from_addr AS src, to_addr AS dst,
              COUNT(*) AS tt, MIN(ts) AS "firstTs", MAX(ts) AS "lastTs"
       FROM token_transfers
       WHERE block_number BETWEEN $1 AND $2 AND from_addr != to_addr
       GROUP BY from_addr, to_addr`;
const SQL_REL_APPLY = (values) => `UPDATE address_relationships r SET
  tx_count = GREATEST(0, r.tx_count - d.tx),
  success_count = GREATEST(0, r.success_count - d.success),
  fail_count = GREATEST(0, r.fail_count - d.fail),
  contract_calls = GREATEST(0, r.contract_calls - d.calls),
  token_transfer_count = GREATEST(0, r.token_transfer_count - d.tt),
  native_value = GREATEST(0, r.native_value::numeric - d.native)::text
FROM (VALUES ${values}) AS d(src, dst, tx, success, fail, calls, tt, native)
WHERE r.src = d.src AND r.dst = d.dst`;
const SQL_REL_ORPHANS = (values) => `DELETE FROM address_relationships r
USING (VALUES ${values}) AS d(src, dst)
WHERE r.src = d.src AND r.dst = d.dst AND r.tx_count = 0 AND r.token_transfer_count = 0`;
/** Undo: PgRelationshipRepository.applyDeltas' upsert, unchanged. */
const SQL_REL_RESTORE = (values) => `INSERT INTO address_relationships
  (src, dst, first_ts, last_ts, tx_count, success_count, fail_count, native_value, token_transfer_count, contract_calls)
VALUES ${values}
ON CONFLICT(src, dst) DO UPDATE SET
          first_ts=LEAST(NULLIF(address_relationships.first_ts, 0), excluded.first_ts),
          last_ts=GREATEST(address_relationships.last_ts, excluded.last_ts),
          tx_count=address_relationships.tx_count + excluded.tx_count,
          success_count=address_relationships.success_count + excluded.success_count,
          fail_count=address_relationships.fail_count + excluded.fail_count,
          native_value=(address_relationships.native_value::numeric + excluded.native_value::numeric)::text,
          token_transfer_count=address_relationships.token_transfer_count + excluded.token_transfer_count,
          contract_calls=address_relationships.contract_calls + excluded.contract_calls`;
/** Undo of steps 2-4: the writers' own additive upserts (PgTokenTransferRepository.applyBalanceDeltas and friends), with the delta re-added. */
const SQL_BALANCES_RESTORE = (values) => `INSERT INTO token_balances (token, address, balance) VALUES ${values}
ON CONFLICT(token, address) DO UPDATE SET balance = token_balances.balance + excluded.balance`;
const SQL_ADDRESS_RESTORE = (values) => `INSERT INTO address_stats (address, first_seen_ts, last_seen_ts, first_seen_block, last_seen_block, sent_count, recv_count, is_contract, created_contracts)
VALUES ${values}
ON CONFLICT(address) DO UPDATE SET
          first_seen_ts=LEAST(address_stats.first_seen_ts, excluded.first_seen_ts),
          last_seen_ts=GREATEST(address_stats.last_seen_ts, excluded.last_seen_ts),
          first_seen_block=LEAST(address_stats.first_seen_block, excluded.first_seen_block),
          last_seen_block=GREATEST(address_stats.last_seen_block, excluded.last_seen_block),
          sent_count=address_stats.sent_count + excluded.sent_count,
          recv_count=address_stats.recv_count + excluded.recv_count,
          is_contract=GREATEST(address_stats.is_contract, excluded.is_contract),
          created_contracts=address_stats.created_contracts + excluded.created_contracts`;
const SQL_1155_RESTORE = (values) => `INSERT INTO nft_1155_balances (contract, token_id, owner, amount) VALUES ${values}
ON CONFLICT(contract, token_id, owner) DO UPDATE SET
  amount = (nft_1155_balances.amount::numeric + excluded.amount::numeric)::text`;

export const SQL = Object.freeze({
  MAX_BLOCK: SQL_MAX_BLOCK,
  BLOCK_HASHES: SQL_BLOCK_HASHES,
  META_GET: SQL_META_GET,
  META_SET: SQL_META_SET,
  META_DELETE: SQL_META_DELETE,
  COUNT_RANGE: SQL_COUNT_RANGE,
  DELETE_RANGE: SQL_DELETE_RANGE,
  BALANCE_DELTAS: SQL_BALANCE_DELTAS,
  BALANCES_APPLY: SQL_BALANCES_APPLY,
  BALANCES_RESTORE: SQL_BALANCES_RESTORE,
  ADDRESS_DELTAS: SQL_ADDRESS_DELTAS,
  ADDRESS_APPLY: SQL_ADDRESS_APPLY,
  ADDRESS_ORPHANS: SQL_ADDRESS_ORPHANS,
  ADDRESS_RESTORE: SQL_ADDRESS_RESTORE,
  NFT_1155_DELTAS: SQL_1155_DELTAS,
  NFT_1155_APPLY: SQL_1155_APPLY,
  NFT_1155_RESTORE: SQL_1155_RESTORE,
  NFT_TOKENS_IN_RANGE: SQL_NFT_TOKENS_IN_RANGE,
  NFT_PREVIOUS_OWNERS: SQL_NFT_PREVIOUS_OWNERS,
  NFT_TOKENS_SET: SQL_NFT_TOKENS_SET,
  NFT_TOKENS_DELETE: SQL_NFT_TOKENS_DELETE,
  NFT_TOKENS_RESTORE: SQL_NFT_TOKENS_RESTORE,
  REL_TX_AGG: SQL_REL_TX_AGG,
  REL_TRANSFER_AGG: SQL_REL_TRANSFER_AGG,
  REL_APPLY: SQL_REL_APPLY,
  REL_ORPHANS: SQL_REL_ORPHANS,
  REL_RESTORE: SQL_REL_RESTORE,
});

// ------------------------------ pure functions ------------------------------

export class RefusedError extends Error {}
export class StoppedError extends Error {
  constructor(message, reason) {
    super(message);
    this.reason = reason;
  }
}

/** True inside the nightly dump window (UTC 00:30:00 through 05:45:59). */
export function inDumpWindow(date) {
  const minute = date.getUTCHours() * 60 + date.getUTCMinutes();
  return minute >= DUMP_WINDOW_FIRST_MINUTE && minute <= DUMP_WINDOW_LAST_MINUTE;
}

/** Consecutive [from, to] batches of at most `size` blocks over [lo, hi]. */
export function planBatches(lo, hi, size) {
  const out = [];
  for (let from = lo; from <= hi; from += size) out.push([from, Math.min(hi, from + size - 1)]);
  return out;
}

/**
 * RelationshipDeltaAccumulator.addTxAggs + addTransferAggs (relationshipDeltas.ts),
 * unchanged: one delta per (src, dst), native value as BigInt(Math.round(the
 * double sum)) per aggregate row, rows without a dst skipped.
 */
export function foldRelationshipAggs(txAggs, transferAggs) {
  const deltas = new Map();
  const ensure = (src, dst) => {
    const key = `${src}|${dst}`;
    let d = deltas.get(key);
    if (!d) {
      d = { src, dst, tx: 0, success: 0, fail: 0, calls: 0, tt: 0, native: 0n };
      deltas.set(key, d);
    }
    return d;
  };
  for (const row of txAggs) {
    if (!row.dst) continue;
    const d = ensure(row.src, row.dst);
    d.tx += Number(row.tx);
    d.success += Number(row.success);
    d.fail += Number(row.fail);
    d.calls += Number(row.calls);
    const nativeVal = row.nativeVal == null ? 0 : Number(row.nativeVal);
    d.native += BigInt(Math.round(Number.isFinite(nativeVal) ? nativeVal : 0));
  }
  for (const row of transferAggs) {
    if (!row.dst) continue;
    ensure(row.src, row.dst).tt += Number(row.tt);
  }
  return [...deltas.values()];
}

/** One CSV field: quoted when it holds a comma, a quote or a line break. */
export function csvField(v) {
  const s = v === null || v === undefined ? "" : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** The fields of one CSV line written by csvField (no embedded line breaks are written by this script). */
export function parseCsvLine(line) {
  const out = [];
  let i = 0;
  while (i <= line.length) {
    if (line[i] === '"') {
      let s = "";
      i += 1;
      for (;;) {
        const q = line.indexOf('"', i);
        if (q < 0) throw new Error(`unterminated quote in CSV line: ${line}`);
        s += line.slice(i, q);
        if (line[q + 1] === '"') {
          s += '"';
          i = q + 2;
          continue;
        }
        i = q + 1;
        break;
      }
      out.push(s);
      if (line[i] === ",") i += 1;
      else if (i >= line.length) break;
      else throw new Error(`bad CSV line: ${line}`);
    } else {
      const c = line.indexOf(",", i);
      if (c < 0) {
        out.push(line.slice(i));
        break;
      }
      out.push(line.slice(i, c));
      i = c + 1;
      if (i === line.length) {
        out.push("");
        break;
      }
    }
  }
  return out;
}

/** Positional placeholders for `rows` rows of `width` columns, each cast with `casts`. */
export function valuesList(rowCount, casts) {
  const width = casts.length;
  const parts = [];
  for (let r = 0; r < rowCount; r++) {
    const cells = [];
    for (let c = 0; c < width; c++) cells.push(`$${r * width + c + 1}::${casts[c]}`);
    parts.push(`(${cells.join(", ")})`);
  }
  return parts.join(", ");
}

export function chunk(rows, size) {
  const out = [];
  for (let i = 0; i < rows.length; i += size) out.push(rows.slice(i, i + size));
  return out;
}

/** Exit code: 0 done, 2 refused before any write, 3 stopped at the dump window, 4 aborted. */
export function exitCodeFor({ error }) {
  if (!error) return 0;
  if (error instanceof RefusedError) return 2;
  if (error instanceof StoppedError) return 3;
  return 4;
}

export function parseArgs(argv) {
  const opts = {
    to: null,
    maxBlock: null,
    expectHash: null,
    write: false,
    undo: null,
    dir: null,
    explorerStopped: false,
    noBackup: false,
    batchBlocks: DEFAULTS.batchBlocks,
    pauseMs: DEFAULTS.pauseMs,
    statementTimeoutMs: DEFAULTS.statementTimeoutMs,
    lockTimeoutMs: DEFAULTS.lockTimeoutMs,
    gateSleepMs: DEFAULTS.gateSleepMs,
    monitorUrl: DEFAULTS.monitorUrl,
    pgContainer: DEFAULTS.pgContainer,
    help: false,
  };
  const intArg = (name, v, min) => {
    const n = Number(v);
    if (!Number.isSafeInteger(n) || n < min) throw new Error(`${name} must be an integer >= ${min}`);
    return n;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`${a} needs a value`);
      return argv[++i];
    };
    switch (a) {
      case "--to": opts.to = intArg(a, next(), 0); break;
      case "--max-block": opts.maxBlock = intArg(a, next(), 0); break;
      case "--expect-hash": opts.expectHash = next().toLowerCase(); break;
      case "--write": opts.write = true; break;
      case "--undo": opts.undo = next(); break;
      case "--dir": opts.dir = next(); break;
      case "--explorer-stopped": opts.explorerStopped = true; break;
      case "--no-backup": opts.noBackup = true; break;
      case "--batch-blocks": opts.batchBlocks = intArg(a, next(), 1); break;
      case "--pause-ms": opts.pauseMs = intArg(a, next(), 0); break;
      case "--statement-timeout-ms": opts.statementTimeoutMs = intArg(a, next(), 1_000); break;
      case "--lock-timeout-ms": opts.lockTimeoutMs = intArg(a, next(), 100); break;
      case "--gate-sleep-ms": opts.gateSleepMs = intArg(a, next(), 100); break;
      case "--monitor-url": opts.monitorUrl = next(); break;
      case "--pg-container": opts.pgContainer = next(); break;
      case "-h": case "--help": opts.help = true; break;
      default: throw new Error(`unknown argument ${a}`);
    }
  }
  if (!opts.help) {
    if (opts.undo === null && opts.to === null) throw new Error("--to <last good block> is required (or --undo <dir>)");
    if (opts.undo !== null && opts.to !== null) throw new Error("--undo takes its range from the directory; drop --to");
    if (opts.expectHash !== null && !/^0x[0-9a-f]{64}$/.test(opts.expectHash)) throw new Error("--expect-hash must be a 32-byte hex hash");
    if (opts.maxBlock !== null && opts.to !== null && opts.maxBlock <= opts.to) throw new Error("--max-block must be above --to");
  }
  return opts;
}

export function usage() {
  return `usage: node scripts/explorer-rewind.mjs --to <last good block> [--write] [options]
       node scripts/explorer-rewind.mjs --undo <dir> [--write]
  --to N                 the last block to keep; everything above it is removed
  --max-block N          remove up to this block instead of up to MAX(blocks.number)
  --expect-hash 0x..     refuse unless the stored hash of block --to is this
  --write                apply (default: dry run, nothing written)
  --dir PATH             the run's directory: backups, delta CSVs, state (default ~/explorer-rewind/<stamp>); a rerun with the same --dir resumes
  --explorer-stopped     assert the explorer role is stopped where pm2 cannot be read
  --no-backup            skip the row backups (then --undo cannot restore the rows)
  --batch-blocks N       blocks per DELETE transaction (${DEFAULTS.batchBlocks})
  --pause-ms N           pause between transactions (${DEFAULTS.pauseMs})
  --statement-timeout-ms N, --lock-timeout-ms N, --gate-sleep-ms N
  --monitor-url URL      the :9090 metrics.json the DEX lag gate reads (${DEFAULTS.monitorUrl})
  --pg-container NAME    the Postgres container psql runs in for COPY (${DEFAULTS.pgContainer})`;
}

// ------------------------------- state file --------------------------------

export function readState(dir) {
  const p = path.join(dir, "state.json");
  if (!existsSync(p)) return null;
  return JSON.parse(readFileSync(p, "utf8"));
}

export function writeState(dir, state) {
  const p = path.join(dir, "state.json");
  const tmp = `${p}.tmp`;
  const fd = openSync(tmp, "w");
  try {
    writeSync(fd, JSON.stringify(state, null, 2));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, p);
}

/** Append-and-fsync a whole CSV file before the transaction that uses it. */
function writeCsv(file, header, rows) {
  const fd = openSync(file, "wx");
  try {
    writeSync(fd, `${header.join(",")}\n`);
    for (const r of rows) writeSync(fd, `${r.map(csvField).join(",")}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

async function readCsv(file) {
  const rows = [];
  let header = null;
  const rl = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
  for await (const line of rl) {
    if (line === "") continue;
    const fields = parseCsvLine(line);
    if (header === null) header = fields;
    else rows.push(fields);
  }
  return { header: header ?? [], rows };
}

// --------------------------------- gates -----------------------------------

/**
 * The DEX live-lag gate, read from the monitor: the DEX pipeline's watermark
 * against its source head (the fallback while the node is down). Sticky, as
 * dexLivePriority: hold above 500, resume at 350 or less. Fails closed.
 */
export function makeDexGate({ fetchJson, sleep, now, log, gateSleepMs }) {
  let holding = false;
  let failures = 0;
  const probe = async () => {
    const j = await fetchJson();
    const dex = j?.chain?.pipelines?.dex;
    const wm = Number(dex?.watermark);
    const head = Number(dex?.sourceHead);
    if (!Number.isFinite(wm) || !Number.isFinite(head)) throw new Error("monitor has no dex watermark/sourceHead");
    return { lag: head - wm, state: dex?.state ?? "?" };
  };
  return async function waitForGate() {
    for (;;) {
      if (inDumpWindow(now())) throw new StoppedError("the dump window opened", "window");
      let p;
      try {
        p = await probe();
        failures = 0;
      } catch (err) {
        failures += 1;
        log(`  gate: probe failed (${failures}/${GATE_MAX_FAILURES}): ${err.message}`);
        if (failures >= GATE_MAX_FAILURES) throw new Error(`lag gate unmeasurable ${failures} times in a row`);
        await sleep(gateSleepMs);
        continue;
      }
      if (holding) {
        if (p.lag <= DEX_LAG_RESUME_BLOCKS) {
          holding = false;
          log(`  gate: resuming (dex lag ${p.lag})`);
          return;
        }
      } else if (p.lag <= DEX_LAG_YIELD_BLOCKS) {
        return;
      } else {
        holding = true;
        log(`  gate: holding (dex lag ${p.lag}, yield above ${DEX_LAG_YIELD_BLOCKS}, resume at ${DEX_LAG_RESUME_BLOCKS}; dex ${p.state})`);
      }
      await sleep(gateSleepMs);
    }
  };
}

/** pm2's view of the explorer role: "online", "stopped", ..., or null when pm2 cannot be read. */
export function explorerProcessStatus(exec = execFileSync) {
  try {
    const out = exec("pm2", ["jlist"], { encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "ignore"] });
    const list = JSON.parse(out);
    const p = list.find((x) => x?.name === "nest-explorer");
    return p ? String(p.pm2_env?.status ?? "unknown") : "absent";
  } catch {
    return null;
  }
}

// ------------------------------ transactions -------------------------------

/** One transaction with the run's timeouts, retried on a deadlock, a serialization failure or a lock timeout. */
async function transaction(deps, body) {
  const { client, opts, log } = deps;
  for (let attempt = 1; ; attempt++) {
    try {
      await client.query("BEGIN");
      await client.query(`SET LOCAL statement_timeout = ${Number(opts.statementTimeoutMs)}`);
      await client.query(`SET LOCAL lock_timeout = ${Number(opts.lockTimeoutMs)}`);
      const result = await body(client);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      if (RETRYABLE_SQLSTATES.has(err?.code) && attempt < TX_MAX_ATTEMPTS) {
        log(`  transaction aborted (${err.code}), retrying (${attempt}/${TX_MAX_ATTEMPTS - 1})`);
        continue;
      }
      throw err;
    }
  }
}

/** Before each transaction: the dump window, then the DEX gate. */
async function beforeTransaction(deps) {
  if (inDumpWindow(deps.now())) throw new StoppedError("the dump window opened", "window");
  await deps.waitForGate();
}

// --------------------------------- reads -----------------------------------

async function readMeta(client, keys) {
  const { rows } = await client.query(SQL_META_GET, [keys]);
  const out = {};
  for (const r of rows) out[r.key] = r.value;
  return out;
}

async function countRange(deps, table, column, lo, hi, timeoutMs) {
  const { client } = deps;
  try {
    await client.query(`SET statement_timeout = ${Number(timeoutMs)}`);
    const { rows } = await client.query(SQL_COUNT_RANGE(table, column), [lo, hi]);
    return { n: Number(rows[0].n), exact: true };
  } catch (err) {
    if (err?.code !== "57014") throw err;
    const { rows } = await client.query(`EXPLAIN (FORMAT JSON) ${SQL_COUNT_RANGE(table, column)}`, [lo, hi]);
    const plan = rows[0]["QUERY PLAN"][0].Plan;
    const scan = (plan.Plans ?? [])[0] ?? plan;
    return { n: Number(scan["Plan Rows"] ?? 0), exact: false };
  } finally {
    await client.query(`SET statement_timeout = ${Number(deps.opts.statementTimeoutMs)}`).catch(() => {});
  }
}

/** The plan's scan nodes, as "<Node Type> on <relation>" strings. */
function scanNodes(plan, out = []) {
  if (plan["Relation Name"]) out.push(`${plan["Node Type"]} on ${plan["Relation Name"]}`);
  for (const p of plan.Plans ?? []) scanNodes(p, out);
  return out;
}

async function explainDelete(client, table, column, lo, hi) {
  const { rows } = await client.query(`EXPLAIN (FORMAT JSON) ${SQL_DELETE_RANGE(table, column)}`, [lo, hi]);
  return scanNodes(rows[0]["QUERY PLAN"][0].Plan);
}

// --------------------------------- steps -----------------------------------

async function stepBackup(deps, ctx) {
  const { opts, log } = deps;
  if (opts.noBackup) {
    log("backup: skipped (--no-backup)");
    return { skipped: true };
  }
  const files = {};
  for (const { table, column } of RANGE_TABLES) {
    const file = path.join(ctx.dir, `rows-${table}.csv`);
    if (existsSync(file)) {
      files[table] = file;
      continue;
    }
    const tmp = `${file}.part`;
    await deps.copyOut(`COPY (SELECT * FROM ${table} WHERE ${column} BETWEEN ${ctx.lo} AND ${ctx.hi}) TO STDOUT WITH (FORMAT csv, HEADER)`, tmp);
    const fd = openSync(tmp, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, file);
    files[table] = file;
    log(`backup: ${table} -> ${path.basename(file)}`);
  }
  return { files };
}

/**
 * COPY through psql in the Postgres container (node-postgres has no COPY
 * without pg-copy-streams): a statement's output to a file, or a file into a
 * statement's STDIN. The URL's user and database name select the role.
 */
export function makeDockerCopy(explorerUrl, container) {
  const url = new URL(explorerUrl);
  const user = decodeURIComponent(url.username);
  const db = url.pathname.replace(/^\//, "");
  const psql = (extra, sql) => ["exec", ...extra, container, "psql", "-U", user, "-d", db, "-v", "ON_ERROR_STOP=1", "-q", "-Atc", sql];
  const copyOut = (sql, file) =>
    new Promise((resolve, reject) => {
      const out = createWriteStream(file);
      const child = spawn("docker", psql([], sql), { stdio: ["ignore", "pipe", "pipe"] });
      let stderr = "";
      child.stderr.on("data", (d) => (stderr += d));
      child.stdout.pipe(out);
      child.on("error", reject);
      out.on("error", reject);
      child.on("close", (code) => {
        out.end(() => (code === 0 ? resolve() : reject(new Error(`${sql.slice(0, 60)}... failed (${code}): ${stderr.trim().slice(0, 300)}`))));
      });
    });
  const copyIn = (sql, file) =>
    new Promise((resolve, reject) => {
      const child = spawn("docker", psql(["-i"], sql), { stdio: ["pipe", "ignore", "pipe"] });
      let stderr = "";
      child.stderr.on("data", (d) => (stderr += d));
      createReadStream(file).pipe(child.stdin);
      child.on("error", reject);
      child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`${sql.slice(0, 60)}... failed (${code}): ${stderr.trim().slice(0, 300)}`))));
    });
  return { copyOut, copyIn };
}

async function computeBalanceDeltas(client, ctx) {
  const { rows } = await client.query(SQL_BALANCE_DELTAS, [ctx.lo, ctx.hi]);
  return rows.map((r) => [r.token, r.address, r.delta]);
}

async function stepTokenBalances(deps, ctx, dry) {
  const { client, log } = deps;
  const rows = await computeBalanceDeltas(client, ctx);
  log(`token_balances: ${rows.length} (token, address) keys to move back`);
  if (dry) return { keys: rows.length };
  const file = path.join(ctx.dir, "deltas-token_balances.csv");
  if (!existsSync(file)) writeCsv(file, ["token", "address", "delta"], rows);
  await beforeTransaction(deps);
  const updated = await transaction(deps, async (c) => {
    let n = 0;
    for (const part of chunk(rows, VALUES_CHUNK_ROWS)) {
      const res = await c.query(SQL_BALANCES_APPLY(valuesList(part.length, ["text", "text", "numeric"])), part.flat());
      n += res.rowCount;
    }
    return n;
  });
  if (updated !== rows.length) log(`  WARNING: ${rows.length - updated} keys had no token_balances row`);
  return { keys: rows.length, updated };
}

async function computeAddressDeltas(client, ctx) {
  const { rows } = await client.query(SQL_ADDRESS_DELTAS, [ctx.lo, ctx.hi]);
  return rows.map((r) => [r.address, String(r.sent), String(r.recv), String(r.created)]);
}

async function stepAddressStats(deps, ctx, dry) {
  const { client, log } = deps;
  const rows = await computeAddressDeltas(client, ctx);
  log(`address_stats: ${rows.length} addresses to move back`);
  if (dry) return { addresses: rows.length };
  const file = path.join(ctx.dir, "deltas-address_stats.csv");
  if (!existsSync(file)) writeCsv(file, ["address", "sent", "recv", "created"], rows);
  await beforeTransaction(deps);
  const { updated, orphans } = await transaction(deps, async (c) => {
    let n = 0;
    for (const part of chunk(rows, VALUES_CHUNK_ROWS)) {
      const res = await c.query(SQL_ADDRESS_APPLY(valuesList(part.length, ["text", "bigint", "bigint", "bigint"])), part.flat());
      n += res.rowCount;
    }
    const o = await c.query(SQL_ADDRESS_ORPHANS, [ctx.lo, ctx.hi]);
    return { updated: n, orphans: o.rowCount };
  });
  if (updated !== rows.length) log(`  WARNING: ${rows.length - updated} addresses had no address_stats row`);
  log(`  removed ${orphans} addresses first seen above ${ctx.to} that held nothing else`);
  return { addresses: rows.length, updated, orphans };
}

async function compute1155Deltas(client, ctx) {
  const { rows } = await client.query(SQL_1155_DELTAS, [ctx.lo, ctx.hi, [...NFT_BURN_ADDRESSES]]);
  return rows.map((r) => [r.contract, r.token_id, r.owner, r.delta]);
}

async function stepNft1155Balances(deps, ctx, dry) {
  const { client, log } = deps;
  const rows = await compute1155Deltas(client, ctx);
  log(`nft_1155_balances: ${rows.length} (contract, token, owner) keys to move back`);
  if (dry) return { keys: rows.length };
  const file = path.join(ctx.dir, "deltas-nft_1155_balances.csv");
  if (!existsSync(file)) writeCsv(file, ["contract", "token_id", "owner", "delta"], rows);
  await beforeTransaction(deps);
  const updated = await transaction(deps, async (c) => {
    let n = 0;
    for (const part of chunk(rows, VALUES_CHUNK_ROWS)) {
      const res = await c.query(SQL_1155_APPLY(valuesList(part.length, ["text", "text", "text", "numeric"])), part.flat());
      n += res.rowCount;
    }
    return n;
  });
  if (updated !== rows.length) log(`  WARNING: ${rows.length - updated} keys had no nft_1155_balances row`);
  return { keys: rows.length, updated };
}

async function stepNftTokens(deps, ctx, dry) {
  const { client, log } = deps;
  const { rows: inRange } = await client.query(SQL_NFT_TOKENS_IN_RANGE, [ctx.lo, ctx.hi]);
  const previous = new Map();
  for (const part of chunk(inRange, VALUES_CHUNK_ROWS)) {
    const params = part.flatMap((r) => [r.contract, r.token_id]);
    const { rows } = await client.query(
      SQL_NFT_PREVIOUS_OWNERS(valuesList(part.length, ["text", "text"]).replace(/\$(\d+)/g, (_, n) => `$${Number(n) + 1}`)),
      [ctx.lo, ...params],
    );
    for (const r of rows) previous.set(`${r.contract}|${r.token_id}`, r);
  }
  const moved = [];
  const removed = [];
  for (const r of inRange) {
    const p = previous.get(`${r.contract}|${r.token_id}`);
    if (p) moved.push([r.contract, r.token_id, p.owner, String(p.block_number), String(p.log_index), String(p.ts)]);
    else removed.push([r.contract, r.token_id]);
  }
  log(`nft_tokens: ${inRange.length} tokens last moved above ${ctx.to}: ${moved.length} back to their previous owner, ${removed.length} removed (first seen there)`);
  if (dry) return { tokens: inRange.length, moved: moved.length, removed: removed.length };
  const file = path.join(ctx.dir, "rows-nft_tokens.csv");
  if (!existsSync(file)) {
    writeCsv(
      file,
      ["contract", "token_id", "owner", "last_block", "last_log_index", "last_ts"],
      inRange.map((r) => [r.contract, r.token_id, r.owner, String(r.last_block), String(r.last_log_index), String(r.last_ts)]),
    );
  }
  await beforeTransaction(deps);
  await transaction(deps, async (c) => {
    for (const part of chunk(moved, VALUES_CHUNK_ROWS)) {
      await c.query(SQL_NFT_TOKENS_SET(valuesList(part.length, ["text", "text", "text", "bigint", "integer", "bigint"])), part.flat());
    }
    for (const part of chunk(removed, VALUES_CHUNK_ROWS)) {
      await c.query(SQL_NFT_TOKENS_DELETE(valuesList(part.length, ["text", "text"])), part.flat());
    }
  });
  return { tokens: inRange.length, moved: moved.length, removed: removed.length };
}

async function computeRelationshipDeltas(client, lo, hi) {
  const tx = await client.query(SQL_REL_TX_AGG, [lo, hi]);
  const tt = await client.query(SQL_REL_TRANSFER_AGG, [lo, hi]);
  return foldRelationshipAggs(tx.rows, tt.rows).map((d) => [
    d.src, d.dst, String(d.tx), String(d.success), String(d.fail), String(d.calls), String(d.tt), d.native.toString(),
  ]);
}

async function stepRelationships(deps, ctx, dry) {
  const { client, log } = deps;
  const relBlock = ctx.meta[META_REL_BLOCK] === undefined ? -1 : Number(ctx.meta[META_REL_BLOCK]);
  const hi = Math.min(relBlock, ctx.hi);
  if (hi < ctx.lo) {
    log(`address_relationships: the sweep (${META_REL_BLOCK} ${relBlock}) has not reached ${ctx.lo}; nothing to move back`);
    return { pairs: 0, sweptTo: relBlock };
  }
  const rows = await computeRelationshipDeltas(client, ctx.lo, hi);
  log(`address_relationships: ${rows.length} (src, dst) pairs to move back for blocks ${ctx.lo}..${hi} (the sweep's coverage)`);
  if (dry) return { pairs: rows.length, sweptTo: hi };
  const file = path.join(ctx.dir, "deltas-address_relationships.csv");
  if (!existsSync(file)) writeCsv(file, ["src", "dst", "tx", "success", "fail", "calls", "tt", "native"], rows);
  await beforeTransaction(deps);
  const { updated, orphans } = await transaction(deps, async (c) => {
    let n = 0;
    let o = 0;
    for (const part of chunk(rows, VALUES_CHUNK_ROWS)) {
      const res = await c.query(
        SQL_REL_APPLY(valuesList(part.length, ["text", "text", "bigint", "bigint", "bigint", "bigint", "bigint", "numeric"])),
        part.flat(),
      );
      n += res.rowCount;
      const del = await c.query(SQL_REL_ORPHANS(valuesList(part.length, ["text", "text"])), part.flatMap((r) => [r[0], r[1]]));
      o += del.rowCount;
    }
    return { updated: n, orphans: o };
  });
  if (updated !== rows.length) log(`  WARNING: ${rows.length - updated} pairs had no address_relationships row`);
  log(`  removed ${orphans} pairs left with no transaction and no transfer`);
  return { pairs: rows.length, sweptTo: hi, updated, orphans };
}

async function stepDeletes(deps, ctx, state) {
  const { client, log, opts } = deps;
  const progress = state.deletes ?? {};
  const totals = {};
  for (const { table, column } of RANGE_TABLES) {
    const start = progress[table] ?? ctx.lo;
    let deleted = state.deleted?.[table] ?? 0;
    for (const [from, to] of planBatches(start, ctx.hi, opts.batchBlocks)) {
      await beforeTransaction(deps);
      const n = await transaction(deps, async (c) => (await c.query(SQL_DELETE_RANGE(table, column), [from, to])).rowCount);
      deleted += n;
      progress[table] = to + 1;
      state.deletes = progress;
      state.deleted = { ...(state.deleted ?? {}), [table]: deleted };
      writeState(ctx.dir, state);
      if (opts.pauseMs > 0) await deps.sleep(opts.pauseMs);
    }
    log(`deletes: ${table} ${deleted} rows`);
    totals[table] = deleted;
  }
  return totals;
}

async function stepMeta(deps, ctx) {
  const { log } = deps;
  const before = ctx.meta;
  const sets = [[META_EXPLORER_LAST_BLOCK, String(ctx.to)]];
  for (const key of [META_REL_BLOCK, META_NFT_SALES_BLOCK]) {
    if (before[key] !== undefined && Number(before[key]) > ctx.to) sets.push([key, String(ctx.to)]);
  }
  const deletes = [META_NFT_STATS_LAST_SEEN, META_NFT_STATS_LAST_EDGE].filter((k) => before[k] !== undefined);
  await beforeTransaction(deps);
  await transaction(deps, async (c) => {
    for (const [k, v] of sets) await c.query(SQL_META_SET, [k, v]);
    if (deletes.length > 0) await c.query(SQL_META_DELETE, [deletes]);
  });
  for (const [k, v] of sets) log(`meta: ${k} ${before[k] ?? "(absent)"} -> ${v}`);
  for (const k of deletes) log(`meta: ${k} ${before[k]} -> (removed; NftStatsJob re-seeds on boot)`);
  return { sets, deletes };
}

// ---------------------------------- run ------------------------------------

const META_KEYS = [
  META_EXPLORER_LAST_BLOCK, META_REL_BLOCK, META_NFT_SALES_BLOCK, META_NFT_STATS_LAST_SEEN, META_NFT_STATS_LAST_EDGE,
  META_DELTA_FLOOR, META_RETENTION_FLOORS,
];

/** The run's facts, read before anything else: cursors, the range, the hashes at its edge. */
async function preflight(deps, opts, dir, state = null) {
  const { client, log } = deps;
  const meta = await readMeta(client, META_KEYS);
  const to = opts.to;
  const lo = to + 1;
  const { rows: m } = await client.query(SQL_MAX_BLOCK);
  const stored = Number(m[0]?.hi ?? 0);
  const hi = state ? state.hi : (opts.maxBlock ?? stored);
  const { rows: hashes } = await client.query(SQL_BLOCK_HASHES, [to, lo]);
  const atTo = hashes.find((r) => Number(r.number) === to);
  const atLo = hashes.find((r) => Number(r.number) === lo);
  log(`cursors: ${META_KEYS.filter((k) => k !== META_RETENTION_FLOORS).map((k) => `${k}=${meta[k] ?? "(absent)"}`).join("  ")}`);
  log(`range: keeping <= ${to}, removing ${lo}..${hi} (${hi >= lo ? hi - lo + 1 : 0} blocks; stored max ${stored})`);
  log(`block ${to}: hash ${atTo?.hash ?? "(no row)"}; block ${lo}: hash ${atLo?.hash ?? "(no row)"}, parent ${atLo?.parent_hash ?? "-"}`);
  if (!atTo) throw new RefusedError(`block ${to} is not stored`);
  if (opts.expectHash !== null && atTo.hash.toLowerCase() !== opts.expectHash) {
    throw new RefusedError(`block ${to} is stored with hash ${atTo.hash}, not ${opts.expectHash}`);
  }
  if (atLo && atLo.parent_hash && atLo.parent_hash.toLowerCase() !== atTo.hash.toLowerCase()) {
    log(`  note: block ${lo}'s stored parent_hash does not match block ${to}'s hash`);
  }
  if (hi < lo && !state) throw new RefusedError(`nothing above ${to} is stored`);
  const last = Number(meta[META_EXPLORER_LAST_BLOCK]);
  if (!Number.isFinite(last)) throw new RefusedError(`${META_EXPLORER_LAST_BLOCK} is missing; this store never ran the explorer`);
  if (hi < last && !state) throw new RefusedError(`${META_EXPLORER_LAST_BLOCK} is ${last}, above the range's end ${hi}: the explorer would resume on removed blocks (raise --max-block or drop it)`);
  const deltaFloor = Number(meta[META_DELTA_FLOOR]);
  if (Number.isFinite(deltaFloor) && deltaFloor > lo) {
    throw new RefusedError(`${META_DELTA_FLOOR} ${deltaFloor} is above ${lo}: blocks below it never fed token_balances, and the reversal would subtract what was never added`);
  }
  let floors = {};
  try {
    floors = JSON.parse(meta[META_RETENTION_FLOORS] ?? "{}").floors ?? {};
  } catch {
    throw new RefusedError(`${META_RETENTION_FLOORS} is unreadable`);
  }
  for (const [t, f] of Object.entries(floors)) {
    if (Number(f) > lo) throw new RefusedError(`retention floor of ${t} (${f}) is above ${lo}: re-ingested rows below it would not be stored`);
  }
  const counts = {};
  for (const { table, column } of RANGE_TABLES) {
    const c = await countRange(deps, table, column, lo, hi, 120_000);
    counts[table] = c;
    const plan = await explainDelete(client, table, column, lo, hi);
    const seq = plan.some((p) => p.startsWith("Seq Scan"));
    log(`  ${table}: ${c.exact ? "" : "~"}${c.n} rows; DELETE plan: ${plan.join(", ") || "(none)"}`);
    if (seq && NO_SEQ_SCAN_TABLES.includes(table)) throw new RefusedError(`the DELETE on ${table} would scan the whole table`);
  }
  return { to, lo, hi, meta, counts, dir };
}

export async function run(deps) {
  const { opts, log } = deps;
  const dry = !opts.write;
  const dir = opts.dir ?? path.join(os.homedir(), "explorer-rewind", new Date().toISOString().replace(/[:.]/g, "-").slice(0, 16) + "Z");
  let state = readState(dir);
  if (state) {
    if (state.to !== opts.to) throw new RefusedError(`${dir} belongs to a run with --to ${state.to}`);
    log(`resuming ${dir}: done ${Object.keys(state.steps).filter((s) => state.steps[s]).join(", ") || "(nothing)"}`);
  } else if (!dry && existsSync(dir) && readdirSync(dir).length > 0) {
    throw new RefusedError(`${dir} exists and holds no state.json; use an empty or new --dir`);
  }
  const status = explorerProcessStatus(deps.exec);
  log(`explorer role (pm2): ${status ?? "unreadable"}`);
  if (!dry) {
    if (status === "online") throw new RefusedError("the explorer role is online; stop it first (pm2 stop nest-explorer)");
    if (status === null && !opts.explorerStopped) throw new RefusedError("pm2 cannot be read; pass --explorer-stopped once the explorer role is stopped");
  }
  const ctx = await preflight(deps, opts, dir, state);
  if (state) ctx.meta = state.metaBefore;
  if (dry) {
    log("DRY RUN: computing each reversal (read-only)");
    const r = {
      token_balances: await stepTokenBalances(deps, ctx, true),
      address_stats: await stepAddressStats(deps, ctx, true),
      nft_1155_balances: await stepNft1155Balances(deps, ctx, true),
      nft_tokens: await stepNftTokens(deps, ctx, true),
      address_relationships: await stepRelationships(deps, ctx, true),
    };
    const sets = [`${META_EXPLORER_LAST_BLOCK} -> ${ctx.to}`];
    for (const key of [META_REL_BLOCK, META_NFT_SALES_BLOCK]) if (Number(ctx.meta[key]) > ctx.to) sets.push(`${key} -> ${ctx.to}`);
    for (const key of [META_NFT_STATS_LAST_SEEN, META_NFT_STATS_LAST_EDGE]) if (ctx.meta[key] !== undefined) sets.push(`${key} -> (removed)`);
    log(`meta (would set): ${sets.join("; ")}`);
    log(`DONE (DRY-RUN, nothing written) range ${ctx.lo}..${ctx.hi}`);
    return { dry: true, ctx, reversals: r };
  }
  mkdirSync(dir, { recursive: true });
  if (!state) {
    state = { to: ctx.to, lo: ctx.lo, hi: ctx.hi, startedAt: deps.now().toISOString(), metaBefore: ctx.meta, steps: {}, results: {} };
    writeState(dir, state);
  }
  log(`WRITE: removing ${ctx.lo}..${ctx.hi}; state in ${dir}`);
  const runStep = async (name, fn) => {
    if (state.steps[name]) {
      log(`${name}: done earlier`);
      return;
    }
    const result = await fn();
    state.steps[name] = true;
    state.results[name] = result;
    writeState(dir, state);
  };
  await runStep("backup", () => stepBackup(deps, ctx));
  await runStep("token_balances", () => stepTokenBalances(deps, ctx, false));
  await runStep("address_stats", () => stepAddressStats(deps, ctx, false));
  await runStep("nft_1155_balances", () => stepNft1155Balances(deps, ctx, false));
  await runStep("nft_tokens", () => stepNftTokens(deps, ctx, false));
  await runStep("address_relationships", () => stepRelationships(deps, ctx, false));
  await runStep("deletes", () => stepDeletes(deps, ctx, state));
  await runStep("meta", () => stepMeta(deps, ctx));
  state.finishedAt = deps.now().toISOString();
  writeState(dir, state);
  log(`DONE (WRITE) removed ${ctx.lo}..${ctx.hi}; the explorer resumes at ${ctx.to + 1} on its next start`);
  return { dry: false, ctx, state };
}

// ---------------------------------- undo -----------------------------------

export async function runUndo(deps) {
  const { opts, client, log } = deps;
  const dir = opts.undo;
  const state = readState(dir);
  if (!state) throw new RefusedError(`${dir} holds no state.json`);
  const { to, lo, hi } = state;
  const dry = !opts.write;
  log(`undo of ${dir}: --to ${to}, range ${lo}..${hi}; steps done: ${STEPS.filter((s) => state.steps[s]).join(", ")}`);
  const status = explorerProcessStatus(deps.exec);
  log(`explorer role (pm2): ${status ?? "unreadable"}`);
  if (!dry) {
    if (status === "online") throw new RefusedError("the explorer role is online; stop it first (pm2 stop nest-explorer)");
    if (status === null && !opts.explorerStopped) throw new RefusedError("pm2 cannot be read; pass --explorer-stopped once the explorer role is stopped");
  }
  if (state.steps.deletes) {
    const { rows } = await client.query(SQL_COUNT_RANGE("blocks", "number"), [lo, hi]);
    if (Number(rows[0].n) > 0) {
      throw new RefusedError(`${rows[0].n} blocks in ${lo}..${hi} are stored again: the range has been re-ingested, and the undo would count their effects twice`);
    }
  }
  const undone = state.undo ?? {};
  const mark = (name) => {
    undone[name] = true;
    state.undo = undone;
    writeState(dir, state);
  };
  // Rows first, the writers' order: a restored transfer row is what the balance rows explain.
  if (state.steps.deletes && !undone.rows) {
    for (const { table } of [...RANGE_TABLES].reverse()) {
      const file = path.join(dir, `rows-${table}.csv`);
      if (!existsSync(file)) throw new RefusedError(`${file} is missing (was the run --no-backup?)`);
      if (dry) {
        log(`  would COPY ${table} FROM ${path.basename(file)}`);
        continue;
      }
      await beforeTransaction(deps);
      await deps.copyIn(`COPY ${table} FROM STDIN WITH (FORMAT csv, HEADER)`, file);
      log(`  restored ${table} rows`);
    }
    if (!dry) mark("rows");
  }
  const restoreDeltas = async (name, file, header, sql, casts, map) => {
    if (!state.steps[name] || undone[name]) return;
    const p = path.join(dir, file);
    if (!existsSync(p)) {
      log(`  ${name}: no deltas file (nothing was applied)`);
      if (!dry) mark(name);
      return;
    }
    const { rows } = await readCsv(p);
    log(`  ${name}: ${rows.length} rows to re-add${dry ? " (dry run)" : ""}`);
    if (dry) return;
    await beforeTransaction(deps);
    await transaction(deps, async (c) => {
      for (const part of chunk(rows, VALUES_CHUNK_ROWS)) {
        await c.query(sql(valuesList(part.length, casts)), part.flatMap(map));
      }
    });
    mark(name);
  };
  await restoreDeltas("token_balances", "deltas-token_balances.csv", null, SQL_BALANCES_RESTORE, ["text", "text", "numeric"], (r) => [r[0], r[1], r[2]]);
  await restoreDeltas(
    "address_stats", "deltas-address_stats.csv", null, SQL_ADDRESS_RESTORE,
    ["text", "bigint", "bigint", "bigint", "bigint", "bigint", "bigint", "smallint", "bigint"],
    // first seen at the range's end and last seen at its start: LEAST/GREATEST keep whatever an existing row holds.
    (r) => [r[0], "0", "0", String(hi), String(lo), r[1], r[2], "0", r[3]],
  );
  await restoreDeltas("nft_1155_balances", "deltas-nft_1155_balances.csv", null, SQL_1155_RESTORE, ["text", "text", "text", "text"], (r) => [r[0], r[1], r[2], r[3]]);
  if (state.steps.nft_tokens && !undone.nft_tokens) {
    const p = path.join(dir, "rows-nft_tokens.csv");
    if (!existsSync(p)) throw new RefusedError(`${p} is missing`);
    const { rows } = await readCsv(p);
    log(`  nft_tokens: ${rows.length} rows to put back${dry ? " (dry run)" : ""}`);
    if (!dry) {
      await beforeTransaction(deps);
      await transaction(deps, async (c) => {
        for (const part of chunk(rows, VALUES_CHUNK_ROWS)) {
          await c.query(SQL_NFT_TOKENS_RESTORE(valuesList(part.length, ["text", "text", "text", "bigint", "integer", "bigint"])), part.flat());
        }
      });
      mark("nft_tokens");
    }
  }
  await restoreDeltas(
    "address_relationships", "deltas-address_relationships.csv", null, SQL_REL_RESTORE,
    ["text", "text", "bigint", "bigint", "bigint", "bigint", "bigint", "text", "bigint", "bigint"],
    // (src, dst, first_ts, last_ts, tx, success, fail, native, tt, calls); ts 0 so LEAST(NULLIF(..,0)) / GREATEST keep the row's.
    (r) => [r[0], r[1], "0", "0", r[2], r[3], r[4], r[7], r[6], r[5]],
  );
  if (state.steps.meta && !undone.meta) {
    const before = state.metaBefore;
    const keys = [META_EXPLORER_LAST_BLOCK, META_REL_BLOCK, META_NFT_SALES_BLOCK, META_NFT_STATS_LAST_SEEN, META_NFT_STATS_LAST_EDGE];
    log(`  meta: ${keys.map((k) => `${k} -> ${before[k] ?? "(absent)"}`).join("; ")}${dry ? " (dry run)" : ""}`);
    if (!dry) {
      await beforeTransaction(deps);
      await transaction(deps, async (c) => {
        for (const k of keys) {
          if (before[k] === undefined) await c.query(SQL_META_DELETE, [[k]]);
          else await c.query(SQL_META_SET, [k, before[k]]);
        }
      });
      mark("meta");
    }
  }
  log(dry ? "DONE (UNDO DRY-RUN, nothing written)" : "DONE (UNDO)");
  return { dry, state };
}

// ---------------------------------- main -----------------------------------

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`ERROR: ${err.message}\n${usage()}`);
    process.exit(1);
  }
  if (opts.help) {
    console.log(usage());
    process.exit(0);
  }
  if (inDumpWindow(new Date())) {
    console.error("REFUSED: inside the 00:30-05:45 UTC dump window. Run it outside the window.");
    process.exit(2);
  }
  const { config: loadDotenv } = await import("dotenv");
  const here = path.dirname(fileURLToPath(import.meta.url));
  loadDotenv({ path: path.join(here, "..", ".env") });
  const explorerUrl = process.env.EXPLORER_DATABASE_URL?.trim();
  if (!explorerUrl) {
    console.error("ERROR: EXPLORER_DATABASE_URL not set in backend/.env");
    process.exit(1);
  }
  const { default: pg } = await import("pg");
  const client = new pg.Client({ connectionString: explorerUrl });
  const log = (line) => console.log(line);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const fetchJson = async () => {
    const res = await fetch(opts.monitorUrl, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status} from the monitor`);
    return res.json();
  };
  const now = () => new Date();
  const waitForGate = makeDexGate({ fetchJson, sleep, now, log, gateSleepMs: opts.gateSleepMs });
  let code = 0;
  try {
    await client.connect();
    await client.query(`SET statement_timeout = ${Number(opts.statementTimeoutMs)}`);
    const { copyOut, copyIn } = makeDockerCopy(explorerUrl, opts.pgContainer);
    const deps = { opts, client, log, sleep, now, waitForGate, exec: execFileSync, copyOut, copyIn };
    if (opts.undo !== null) await runUndo(deps);
    else await run(deps);
  } catch (err) {
    const kind = err instanceof RefusedError ? "REFUSED" : err instanceof StoppedError ? "STOPPED" : "ABORTED";
    console.error(`${kind}: ${err instanceof Error ? err.message : String(err)}`);
    if (err instanceof StoppedError) console.error("Rerun the same command with the same --dir after 05:45Z; it continues where it stopped.");
    code = exitCodeFor({ error: err });
  } finally {
    await client.end().catch(() => {});
  }
  process.exit(code);
}

// Run only when executed, so tests can import the pure pieces and run().
const isMain = (() => {
  try {
    return Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
})();
if (isMain) main();

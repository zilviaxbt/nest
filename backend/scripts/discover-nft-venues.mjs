#!/usr/bin/env node
/**
 * Discover candidate NFT venue (marketplace/AMM) contracts from data the
 * explorer has ALREADY stored — zero RPC, database reads only, and NO writes
 * of any kind: this script only prints a report. Its output is used by a HUMAN
 * to fill the empty venue entries in backend/src/nft/venueRegistry.ts
 * (rhino / hood / clutch / anvil-amm) with verified settlement contracts and
 * fill-event topic0s. ABIs are never guessed from this output alone — verify
 * the contract source before writing a decoder.
 *
 * METHOD
 *  1. Cluster tx.to over nft_transfers x transactions (and the 1155 twin) in
 *     the retention window: a transfer between two distinct non-burn parties
 *     whose transaction targets a THIRD contract (not either party, not the
 *     collection itself) is a mediated movement — the mediator is a venue
 *     candidate. Candidates are ranked by mediated-transfer count.
 *  2. For each candidate, print the topic0s it emitted in those same
 *     transactions (its fill events are in there) plus sample tx hashes for
 *     manual inspection in the explorer.
 *
 * DOCTRINE (fill-explorer-gap.mjs): standalone operator script, plain Node
 * ESM, no imports from src/. Mirrored constants cite their source of truth.
 *
 * USAGE
 *   node scripts/discover-nft-venues.mjs [--days 7] [--top 20] [--samples 3]
 *
 * Requires EXPLORER_DATABASE_URL in backend/.env (postgres explorer store).
 */

import path from "node:path";
import { fileURLToPath } from "node:url";
import { config as loadDotenv } from "dotenv";
import pg from "pg";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
loadDotenv({ path: path.join(__dirname, "..", ".env") });

// ------------------------------- CLI parsing --------------------------------

const args = process.argv.slice(2);
function flag(name, fallback) {
  const i = args.indexOf(name);
  if (i === -1) return fallback;
  return args[i + 1] ?? fallback;
}
if (args.includes("--help") || args.includes("-h")) {
  console.error("Usage: node scripts/discover-nft-venues.mjs [--days 7] [--top 20] [--samples 3]");
  process.exit(0);
}

const DAYS = Number.parseInt(flag("--days", "7"), 10);
const TOP = Number.parseInt(flag("--top", "20"), 10);
const SAMPLES = Number.parseInt(flag("--samples", "3"), 10);
const DB_URL = process.env.EXPLORER_DATABASE_URL;

if (!Number.isInteger(DAYS) || DAYS < 1) throw new Error("--days must be a positive integer");
if (!Number.isInteger(TOP) || TOP < 1) throw new Error("--top must be a positive integer");
if (!DB_URL) throw new Error("EXPLORER_DATABASE_URL not set in backend/.env");

// Mirrors NFT_BURN_ADDRESSES, src/database/repositories/explorer/NftRepository.ts:15-18.
const BURN = ["0x0000000000000000000000000000000000000000", "0x000000000000000000000000000000000000dead"];
// Registry topics already claimed (venueRegistry.ts) — flagged in the output
// so a rediscovered Seaport instance is not mistaken for a new venue.
// keccak256 OrderFulfilled — src/nft/decoders/seaport.ts:10.
const KNOWN_TOPICS = new Map([
  ["0x9d9af8e38d66c62e2c12f0225249fd9d721c54b83f48d9352c97c6cacdcb6f31", "seaport OrderFulfilled"],
]);

const since = Math.floor(Date.now() / 1000) - DAYS * 86_400;

const client = new pg.Client({ connectionString: DB_URL });
await client.connect();

console.log(`# NFT venue discovery — last ${DAYS}d (ts >= ${since}), read-only`);
console.log(`# Candidates ranked by mediated NFT movements; fill venueRegistry.ts by hand.\n`);

/**
 * Mediated movements per tx-target, one standard at a time (721 + 1155 legs
 * summed in JS). "Mediated" = the tx targets a contract that is neither party
 * nor the collection — the marketplace-settlement shape.
 */
async function mediated(table) {
  const { rows } = await client.query(
    `SELECT t.to_addr AS venue,
            COUNT(*) AS moves,
            COUNT(DISTINCT n.contract) AS collections
     FROM ${table} n
     JOIN transactions t ON t.hash = n.tx_hash
     WHERE n.ts >= $1
       AND n.from_addr <> ALL($2) AND n.to_addr <> ALL($2)
       AND n.from_addr <> n.to_addr
       AND t.to_addr IS NOT NULL
       AND t.to_addr <> n.from_addr AND t.to_addr <> n.to_addr AND t.to_addr <> n.contract
     GROUP BY t.to_addr`,
    [since, BURN],
  );
  return rows;
}

const byVenue = new Map();
for (const table of ["nft_transfers", "nft_1155_transfers"]) {
  for (const r of await mediated(table)) {
    const cur = byVenue.get(r.venue) ?? { moves: 0, collections: 0 };
    cur.moves += Number(r.moves);
    cur.collections = Math.max(cur.collections, Number(r.collections));
    byVenue.set(r.venue, cur);
  }
}

const ranked = [...byVenue.entries()]
  .sort((a, b) => b[1].moves - a[1].moves)
  .slice(0, TOP);

if (ranked.length === 0) {
  console.log("No mediated NFT movements in the window — nothing to report.");
} else {
  for (const [venue, agg] of ranked) {
    console.log(`## ${venue}`);
    console.log(`   mediated moves: ${agg.moves}   collections touched: ${agg.collections}`);

    // The fill events this contract emitted inside its mediated txs — the
    // topic0 a registry entry needs. Only events emitted BY the candidate
    // count (l.address = candidate), so router-forwarded noise drops out.
    const { rows: topics } = await client.query(
      `SELECT l.topic0, COUNT(*) AS c
       FROM logs l
       JOIN transactions t ON t.hash = l.tx_hash
       WHERE t.to_addr = $1 AND l.address = $1 AND l.ts >= $2 AND l.topic0 IS NOT NULL
       GROUP BY l.topic0 ORDER BY c DESC LIMIT 5`,
      [venue, since],
    );
    for (const t of topics) {
      const known = KNOWN_TOPICS.get(t.topic0);
      console.log(`   topic0 ${t.topic0}  x${t.c}${known ? `  <-- ${known} (already in registry)` : ""}`);
    }

    const { rows: samples } = await client.query(
      `SELECT DISTINCT n.tx_hash FROM nft_transfers n
       JOIN transactions t ON t.hash = n.tx_hash
       WHERE t.to_addr = $1 AND n.ts >= $2 LIMIT $3`,
      [venue, since, SAMPLES],
    );
    for (const s of samples) console.log(`   sample tx ${s.tx_hash}`);
    console.log("");
  }
}

await client.end();

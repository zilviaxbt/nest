#!/usr/bin/env node
/**
 * Archive-grade preflight for the Nitro node — the checks verify-sync.mjs does
 * NOT cover, sized to what Nest actually does the moment it cuts over:
 *
 *   - archive depth: eth_getBalance at block 0x1 and at ~30 days back. A
 *     pruned node answers head-window queries fine and only fails when the
 *     DEX backfill or an explorer page reaches into history ("missing trie
 *     node" at 2am). Must PASS before the flip, not after.
 *   - eth_getBlockReceipts("latest"): EXPLORER_LIVE_RECEIPTS=true switches the
 *     hot ingest loop onto this call; HttpChainClient probes it lazily and
 *     falls back silently, so a node without it would quietly halve ingest.
 *   - a LOG_CHUNK_SIZE-sized eth_getLogs range: prove the configured chunk is
 *     actually servable end-to-end. This gate earned its keep on 2026-08-11 —
 *     the cutover config wanted to raise the chunk to 20000 and this check
 *     caught that the response exceeds V8's max string length (~512 MB) and
 *     dies in the CLIENT, not the node. LogPoller's bisect-on-rejection does
 *     not cover that, because the node never rejects anything.
 *   - fork check: our node's block hash at head-100 must equal the public
 *     RPC's hash for the same number. A silently-forked archive would index
 *     garbage with every other check green.
 *   - tunnel latency: p50/p95 of 20 sequential eth_blockNumber calls. Over
 *     WireGuard, p95 > 150ms changes the concurrency math (raise in-flight to
 *     cover RTT) — measured now so tuning isn't guesswork later.
 *
 * Every request carries a 10s AbortSignal timeout: a blackholed WireGuard peer
 * sends no RST, and without the timeout this script would hang forever —
 * which is also exactly the failure signature to remember for the app itself.
 *
 *   node scripts/verify-archive.mjs --rpc http://<WG-IP>:8547
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// HostDudes production hold (2026-08-12): while ../HOLD exists, this script is
// FORBIDDEN traffic — it calls eth_getBalance, eth_getBlockReceipts, and
// eth_getLogs, none of which are on the hold's permitted-methods list. Delete
// the HOLD file only upon their separate written release.
const holdFile = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "HOLD");
if (fs.existsSync(holdFile)) {
  console.error("BLOCKED: HostDudes production HOLD is in effect.");
  console.error(`Read the terms: ${holdFile}`);
  console.error("This script sends traffic the hold forbids (getLogs/getBlockReceipts/getBalance).");
  process.exit(1);
}

const args = process.argv.slice(2);
function flag(name, fallback) {
  const i = args.indexOf(name);
  if (i === -1) return fallback;
  return args[i + 1] ?? fallback;
}

const rpcUrl = flag("--rpc", process.env.NITRO_RPC_URL || "http://127.0.0.1:8547");
const publicRpc = flag("--public", "https://rpc.mainnet.chain.robinhood.com");
const TIMEOUT_MS = 10_000;
/** ~10 blk/s chain: one day ≈ 864k blocks, 30 days ≈ 25.9M. */
const BLOCKS_30D = 25_920_000;
/**
 * Must mirror LOG_CHUNK_SIZE in backend/.env — the point of the check is to
 * exercise the range the indexer will really ask for. Override with --log-range
 * when trialling a different chunk size.
 */
const LOG_RANGE = Number.parseInt(flag("--log-range", "2000"), 10);
/** A full chunk of this chain is ~65 MB of JSON and takes ~5s; 10s is too tight. */
const LOG_TIMEOUT_MS = 45_000;
const LATENCY_SAMPLES = 20;
const P95_BUDGET_MS = 150;
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

let id = 0;
async function rpc(url, method, params = [], timeoutMs = TIMEOUT_MS) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
  const body = await res.json();
  if (body.error) throw new Error(`${method}: ${JSON.stringify(body.error)}`);
  return body.result;
}

const hex = (n) => `0x${n.toString(16)}`;
const num = (h) => Number.parseInt(h, 16);

console.log(`Node RPC:   ${rpcUrl}`);
console.log(`Public RPC: ${publicRpc}\n`);

let failed = 0;
const fail = (msg) => {
  console.error(`FAIL ${msg}`);
  failed += 1;
};
const ok = (msg) => console.log(`OK   ${msg}`);

let head;
try {
  head = num(await rpc(rpcUrl, "eth_blockNumber"));
  ok(`head=${head}`);
} catch (err) {
  console.error(`FAIL cannot reach node: ${err.message}`);
  process.exit(1);
}

// 1. Archive depth.
//
// Two distinct failures wear the same error text, and they are NOT equally bad:
//
//   a) state fails even at HEAD  -> the node is broken or pruning aggressively.
//      Always fatal; Nest reads live state constantly.
//   b) state works at head but not deeper -> Nitro is still building its state
//      history index ("state histories haven't been fully indexed yet"). This
//      is a capability gap, not a correctness risk for Nest TODAY: every state
//      read in the backend is at `latest` (IChainClient.getBalance/getCode take
//      no block argument, and Contracts.ts calls client.call(addr, data) with
//      no block tag). Historical access is all logs/blocks/receipts, which a
//      still-indexing node serves fine.
//
// (b) therefore blocks only historical-state FEATURES, not the cutover — but it
// stays a FAIL by default so nobody flips the RPC while assuming they bought
// archive depth they don't yet have. Pass --allow-pending-state to acknowledge
// it and downgrade to WARN.
const allowPendingState = args.includes("--allow-pending-state");
const PENDING_STATE_RE = /state histories haven't been fully indexed|missing trie node|state.*not available/i;

let headStateOk = false;
try {
  await rpc(rpcUrl, "eth_getBalance", [ZERO_ADDRESS, "latest"]);
  ok("live state at head (this is what Nest actually reads)");
  headStateOk = true;
} catch (err) {
  fail(`live state at head: ${err.message} — node cannot serve the reads Nest makes on every block`);
}

for (const [label, block] of [
  ["block 0x1 (genesis-adjacent)", 1],
  [`~30 days back (head-${BLOCKS_30D})`, Math.max(1, head - BLOCKS_30D)],
]) {
  try {
    await rpc(rpcUrl, "eth_getBalance", [ZERO_ADDRESS, hex(block)]);
    ok(`archive state at ${label}`);
  } catch (err) {
    const pending = headStateOk && PENDING_STATE_RE.test(err.message);
    if (pending && allowPendingState) {
      console.warn(
        `WARN archive state at ${label} unavailable — node is still indexing state history. ` +
          `Acknowledged via --allow-pending-state: Nest reads only \`latest\` state, so ingest is ` +
          `unaffected, but historical-state features stay unavailable until indexing finishes.`,
      );
    } else if (pending) {
      fail(
        `archive state at ${label}: still indexing state history. Nest's own reads are all at ` +
          `\`latest\`, so this does NOT break ingest — re-run with --allow-pending-state to cut ` +
          `over deliberately without archive depth.`,
      );
    } else {
      fail(`archive state at ${label}: ${err.message} — node is NOT archive-grade`);
    }
  }
}

// 2. eth_getBlockReceipts
try {
  const receipts = await rpc(rpcUrl, "eth_getBlockReceipts", ["latest"]);
  if (Array.isArray(receipts)) ok(`eth_getBlockReceipts (${receipts.length} receipts at head)`);
  else fail(`eth_getBlockReceipts returned non-array: ${JSON.stringify(receipts).slice(0, 80)}`);
} catch (err) {
  fail(`eth_getBlockReceipts: ${err.message} — EXPLORER_LIVE_RECEIPTS would silently fall back`);
}

// 3. Wide getLogs range
try {
  const from = Math.max(1, head - LOG_RANGE);
  const t0 = Date.now();
  const logs = await rpc(
    rpcUrl,
    "eth_getLogs",
    [{ fromBlock: hex(from), toBlock: hex(head) }],
    LOG_TIMEOUT_MS,
  );
  const ms = Date.now() - t0;
  ok(
    `eth_getLogs over ${LOG_RANGE} blocks (${logs.length} logs, ${ms}ms, ` +
      `${Math.round(LOG_RANGE / (ms / 1000))} blk/s vs ~10 blk/s chain)`,
  );
} catch (err) {
  // The client, not the node, is the usual failure here: a chunk big enough to
  // return >512 MB of JSON blows V8's max string length while the node happily
  // serves it. Nothing downstream recovers from that — LogPoller only bisects
  // when the NODE rejects — so it is always fatal and always means "smaller
  // LOG_CHUNK_SIZE", never "raise a node limit".
  if (/Cannot create a string longer than|Invalid string length/i.test(err.message)) {
    fail(
      `eth_getLogs over ${LOG_RANGE} blocks exceeded V8's max string length — the NODE is fine, ` +
        `the client cannot parse the response. Lower LOG_CHUNK_SIZE (2000 is the measured-safe value).`,
    );
  } else if (/exceeds limit|query returned more than|response size/i.test(err.message)) {
    console.warn(
      `WARN eth_getLogs over ${LOG_RANGE} blocks hit a matched-logs cap (${err.message.slice(0, 90)}) — LogPoller bisects, but consider raising the node's --rpc log limits or lowering LOG_CHUNK_SIZE`,
    );
  } else {
    fail(`eth_getLogs over ${LOG_RANGE} blocks: ${err.message} — lower LOG_CHUNK_SIZE if the node caps ranges`);
  }
}

// 4. Fork check vs public RPC
try {
  const at = hex(head - 100);
  const [ours, theirs] = await Promise.all([
    rpc(rpcUrl, "eth_getBlockByNumber", [at, false]),
    rpc(publicRpc, "eth_getBlockByNumber", [at, false]),
  ]);
  if (ours?.hash && ours.hash === theirs?.hash) ok(`hash match with public RPC at head-100`);
  else fail(`hash MISMATCH at head-100: ours=${ours?.hash} public=${theirs?.hash} — do not cut over`);
} catch (err) {
  fail(`fork check: ${err.message}`);
}

// 5. Latency profile
try {
  const samples = [];
  for (let i = 0; i < LATENCY_SAMPLES; i++) {
    const t0 = performance.now();
    await rpc(rpcUrl, "eth_blockNumber");
    samples.push(performance.now() - t0);
  }
  samples.sort((a, b) => a - b);
  const p50 = samples[Math.floor(samples.length * 0.5)];
  const p95 = samples[Math.floor(samples.length * 0.95)];
  const line = `latency p50=${p50.toFixed(0)}ms p95=${p95.toFixed(0)}ms over ${LATENCY_SAMPLES} calls`;
  if (p95 <= P95_BUDGET_MS) ok(line);
  else console.warn(`WARN ${line} (budget ${P95_BUDGET_MS}ms) — not fatal, but raise concurrency to cover the RTT`);
} catch (err) {
  fail(`latency probe: ${err.message}`);
}

if (failed) {
  console.error(`\n${failed} check(s) failed — NOT safe to cut over.`);
  process.exit(1);
}
console.log("\nArchive node passes all cutover gates.");
process.exit(0);

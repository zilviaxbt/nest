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
 *   - a LOG_CHUNK_SIZE-sized eth_getLogs range (20000 blocks): the cutover
 *     config raises the chunk 10x; prove the node serves it before relying on
 *     it.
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
const LOG_RANGE = 20_000;
const LATENCY_SAMPLES = 20;
const P95_BUDGET_MS = 150;

let id = 0;
async function rpc(url, method, params = []) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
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

// 1. Archive depth
for (const [label, block] of [
  ["block 0x1 (genesis-adjacent)", 1],
  [`~30 days back (head-${BLOCKS_30D})`, Math.max(1, head - BLOCKS_30D)],
]) {
  try {
    await rpc(rpcUrl, "eth_getBalance", [
      "0x0000000000000000000000000000000000000000",
      hex(block),
    ]);
    ok(`archive state at ${label}`);
  } catch (err) {
    fail(`archive state at ${label}: ${err.message} — node is NOT archive-grade or still syncing state`);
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
  const logs = await rpc(rpcUrl, "eth_getLogs", [
    { fromBlock: hex(from), toBlock: hex(head) },
  ]);
  ok(`eth_getLogs over ${LOG_RANGE} blocks (${logs.length} logs, ${Date.now() - t0}ms)`);
} catch (err) {
  // A RESULT-SET cap ("matched logs exceeds limit") is survivable: LogPoller
  // bisects the range on rejection, so ingest degrades to smaller windows
  // instead of failing. A RANGE rejection or timeout is the fatal kind.
  if (/exceeds limit|query returned more than|response size/i.test(err.message)) {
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

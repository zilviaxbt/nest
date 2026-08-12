#!/usr/bin/env node
/**
 * Verify a local (or remote) Robinhood Nitro node before Nest cutover.
 *
 * Checks:
 *   - eth_chainId === 4663
 *   - eth_syncing === false  (pass --allow-syncing to only report lag)
 *   - local eth_blockNumber within --max-lag of public tip
 *
 *   node scripts/verify-sync.mjs
 *   node scripts/verify-sync.mjs --rpc http://127.0.0.1:8547
 *   node scripts/verify-sync.mjs --allow-syncing
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// HostDudes production hold (2026-08-12): while ../HOLD exists, this script is
// FORBIDDEN traffic — its capability probe calls eth_getLogs, which is not on
// the hold's permitted-methods list. Delete the HOLD file only upon their
// separate written release.
const holdFile = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "HOLD");
if (fs.existsSync(holdFile)) {
  console.error("BLOCKED: HostDudes production HOLD is in effect.");
  console.error(`Read the terms: ${holdFile}`);
  console.error("This script's eth_getLogs probe is traffic the hold forbids.");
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
const maxLag = Number.parseInt(flag("--max-lag", "50"), 10);
const allowSyncing = args.includes("--allow-syncing");
const EXPECTED_CHAIN_ID = 4663;

async function rpc(url, method, params = []) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    // A blackholed WireGuard peer sends no RST — without a timeout this
    // script hangs forever instead of reporting the tunnel is down.
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} talking to ${url}`);
  const body = await res.json();
  if (body.error) throw new Error(`${method}: ${JSON.stringify(body.error)}`);
  return body.result;
}

function hexToNum(hex) {
  return Number.parseInt(hex, 16);
}

console.log(`Local RPC:  ${rpcUrl}`);
console.log(`Public RPC: ${publicRpc}`);
console.log(`Max lag:    ${maxLag} blocks\n`);

let failed = 0;

try {
  const chainIdHex = await rpc(rpcUrl, "eth_chainId");
  const chainId = hexToNum(chainIdHex);
  if (chainId !== EXPECTED_CHAIN_ID) {
    console.error(`FAIL eth_chainId=${chainId} (expected ${EXPECTED_CHAIN_ID})`);
    failed += 1;
  } else {
    console.log(`OK   eth_chainId=${chainId}`);
  }
} catch (err) {
  console.error(`FAIL cannot reach local RPC: ${err.message}`);
  console.error("     Start Nitro first: cd infra/robinhood-nitro && docker compose up -d");
  process.exit(1);
}

try {
  const syncing = await rpc(rpcUrl, "eth_syncing");
  if (syncing === false) {
    console.log("OK   eth_syncing=false (fully synced)");
  } else if (allowSyncing) {
    console.log(`WARN eth_syncing still in progress: ${JSON.stringify(syncing)}`);
  } else {
    console.error(`FAIL eth_syncing still in progress: ${JSON.stringify(syncing)}`);
    console.error("     Do not cut Nest over until this returns false.");
    failed += 1;
  }
} catch (err) {
  console.error(`FAIL eth_syncing: ${err.message}`);
  failed += 1;
}

try {
  const localHex = await rpc(rpcUrl, "eth_blockNumber");
  const publicHex = await rpc(publicRpc, "eth_blockNumber");
  const local = hexToNum(localHex);
  const pub = hexToNum(publicHex);
  const lag = pub - local;
  if (lag <= maxLag) {
    console.log(`OK   blockNumber local=${local} public=${pub} lag=${lag}`);
  } else if (allowSyncing) {
    console.log(`WARN blockNumber local=${local} public=${pub} lag=${lag} (> ${maxLag})`);
  } else {
    console.error(`FAIL blockNumber local=${local} public=${pub} lag=${lag} (max ${maxLag})`);
    failed += 1;
  }
} catch (err) {
  console.error(`FAIL block comparison: ${err.message}`);
  failed += 1;
}

// Light capability probe Nest cares about
try {
  await rpc(rpcUrl, "eth_getLogs", [{ fromBlock: "latest", toBlock: "latest" }]);
  console.log("OK   eth_getLogs responds");
} catch (err) {
  console.error(`FAIL eth_getLogs: ${err.message}`);
  failed += 1;
}

if (failed) {
  console.error(`\n${failed} check(s) failed — Nest cutover not safe yet.`);
  process.exit(1);
}
console.log("\nNode looks ready for Nest cutover.");
process.exit(0);

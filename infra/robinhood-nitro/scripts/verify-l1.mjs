#!/usr/bin/env node
/**
 * Smoke-test Ethereum L1 execution + beacon endpoints required by Nitro.
 *
 *   ETH_L1_RPC=... ETH_BEACON_URL=... node scripts/verify-l1.mjs
 *   # or load from ../.env automatically
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function loadDotEnv() {
  const p = path.join(__dirname, "..", ".env");
  if (!fs.existsSync(p)) return;
  for (const line of fs.readFileSync(p, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    const key = m[1];
    let val = m[2].trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = val;
  }
}

loadDotEnv();

const l1 = process.env.ETH_L1_RPC?.trim();
const beacon = process.env.ETH_BEACON_URL?.trim();

if (!l1 || !beacon) {
  console.error("Set ETH_L1_RPC and ETH_BEACON_URL (or create infra/robinhood-nitro/.env).");
  process.exit(1);
}

async function rpc(url, method, params = []) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
  const body = await res.json();
  if (body.error) throw new Error(JSON.stringify(body.error));
  return body.result;
}

async function beaconGet(base, route) {
  const url = `${base.replace(/\/$/, "")}${route}`;
  const res = await fetch(url, { headers: { Accept: "application/json" } });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
  return res.json();
}

let failed = 0;

try {
  const chainId = await rpc(l1, "eth_chainId");
  const block = await rpc(l1, "eth_blockNumber");
  const id = Number.parseInt(chainId, 16);
  if (id !== 1) {
    console.error(`FAIL L1 chainId=${id} (expected 1 / Ethereum mainnet)`);
    failed += 1;
  } else {
    console.log(`OK   L1 execution chainId=1 block=${Number.parseInt(block, 16)}`);
  }
} catch (err) {
  console.error(`FAIL L1 execution: ${err.message}`);
  failed += 1;
}

try {
  const syncing = await beaconGet(beacon, "/eth/v1/node/syncing");
  const isSyncing = Boolean(syncing?.data?.is_syncing);
  if (isSyncing) {
    console.error("FAIL beacon is still syncing — wait before starting Nitro");
    failed += 1;
  } else {
    console.log("OK   beacon /eth/v1/node/syncing → not syncing");
  }
} catch (err) {
  console.error(`FAIL beacon: ${err.message}`);
  console.error("     Tip: URL must be a beacon API base that serves blobs (EIP-4844).");
  failed += 1;
}

if (failed) {
  console.error(`\n${failed} L1 check(s) failed.`);
  process.exit(1);
}
console.log("\nL1 endpoints look usable for Nitro.");
process.exit(0);

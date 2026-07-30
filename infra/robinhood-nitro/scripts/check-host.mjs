#!/usr/bin/env node
/**
 * Host readiness checklist for a Robinhood Chain Nitro archive node.
 * Run on the target Linux server (or any machine) before `docker compose up`.
 *
 * Exit 0 = hard requirements met (or --soft). Exit 1 = blocking gaps.
 *
 *   node scripts/check-host.mjs
 *   node scripts/check-host.mjs --soft   # warn-only, always exit 0
 */

import { execSync } from "node:child_process";
import os from "node:os";
import fs from "node:fs";

const soft = process.argv.includes("--soft");
const lines = [];
let blocking = 0;

function ok(msg) {
  lines.push(`  OK   ${msg}`);
}
function warn(msg) {
  lines.push(`  WARN ${msg}`);
}
function fail(msg) {
  lines.push(`  FAIL ${msg}`);
  blocking += 1;
}

function sh(cmd) {
  try {
    return execSync(cmd, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
}

console.log("Robinhood Nitro archive — host checklist\n");

// CPU
const cpus = os.cpus()?.length ?? 0;
if (cpus >= 16) ok(`CPU cores: ${cpus} (recommended)`);
else if (cpus >= 8) ok(`CPU cores: ${cpus} (minimum)`);
else fail(`CPU cores: ${cpus} — need ≥ 8 (16 recommended)`);

// RAM
const ramGb = Math.round(os.totalmem() / (1024 ** 3));
if (ramGb >= 128) ok(`RAM: ${ramGb} GB (recommended)`);
else if (ramGb >= 64) warn(`RAM: ${ramGb} GB — 128 GB preferred for archive`);
else fail(`RAM: ${ramGb} GB — need ≥ 64 GB (128 GB recommended)`);

// Platform
const plat = `${os.platform()} ${os.arch()}`;
if (os.platform() === "linux" && (os.arch() === "x64" || os.arch() === "x86_64")) {
  ok(`Platform: ${plat}`);
} else {
  warn(`Platform: ${plat} — production target is Linux x86_64`);
}

// Docker
const docker = sh("docker --version");
if (docker) ok(`Docker: ${docker}`);
else fail("Docker not found — install Docker Engine");

const compose = sh("docker compose version") || sh("docker-compose --version");
if (compose) ok(`Compose: ${compose}`);
else fail("Docker Compose not found — install Compose v2 plugin");

// Clock / chrony hint
if (os.platform() === "linux") {
  const chrony = sh("systemctl is-active chrony 2>/dev/null") || sh("systemctl is-active chronyd 2>/dev/null");
  const ntp = sh("systemctl is-active systemd-timesyncd 2>/dev/null") || sh("systemctl is-active ntp 2>/dev/null");
  if (chrony === "active" || ntp === "active") ok(`Time sync: ${chrony || ntp}`);
  else warn("Time sync service not obviously active — enable chrony/ntp (skew stalls Nitro)");
}

// Disk: report mounts; user must ensure NVMe for NITRO_DATA_DIR
try {
  const df = sh("df -hT 2>/dev/null || df -h");
  if (df) {
    ok("Disk mounts (confirm NITRO_DATA_DIR is local NVMe, several TB free):");
    for (const row of df.split("\n").slice(0, 12)) lines.push(`       ${row}`);
  }
} catch {
  /* ignore */
}

// Env presence (when run from infra/robinhood-nitro with .env loaded manually)
const envPath = new URL("../.env", import.meta.url);
const examplePath = new URL("../.env.example", import.meta.url);
if (fs.existsSync(envPath)) {
  const env = fs.readFileSync(envPath, "utf8");
  const hasL1 = /^\s*ETH_L1_RPC=\S+/m.test(env) && !/example\.com/i.test(env.match(/^\s*ETH_L1_RPC=(.*)$/m)?.[1] ?? "");
  const hasBeacon = /^\s*ETH_BEACON_URL=\S+/m.test(env);
  const hasData = /^\s*NITRO_DATA_DIR=\S+/m.test(env);
  if (hasL1) ok("ETH_L1_RPC set in .env");
  else fail("ETH_L1_RPC missing or still placeholder in .env");
  if (hasBeacon) ok("ETH_BEACON_URL set in .env");
  else fail("ETH_BEACON_URL missing in .env");
  if (hasData) ok("NITRO_DATA_DIR set in .env");
  else fail("NITRO_DATA_DIR missing in .env");
} else if (fs.existsSync(examplePath)) {
  warn("No .env yet — copy .env.example → .env and fill L1 + NITRO_DATA_DIR");
} else {
  warn("No .env.example found (run from infra/robinhood-nitro)");
}

console.log(lines.join("\n"));
console.log("");

if (blocking > 0 && !soft) {
  console.error(`Blocking issues: ${blocking}. Fix before starting Nitro.`);
  process.exit(1);
}
if (blocking > 0 && soft) {
  console.log(`Soft mode: ${blocking} issue(s) reported; continuing.`);
}
console.log("Host checklist finished.");
process.exit(0);

#!/usr/bin/env node
/**
 * Apply Nest RPC cutover to the local Nitro archive.
 *
 * Default: dry-run (prints the planned backend/.env edits).
 *   node scripts/apply-cutover.mjs
 *   node scripts/apply-cutover.mjs --write
 *
 * Requires verify-sync to pass unless --force is set.
 * Preserves the previous RPC_URL as a commented Dwellir/fallback line.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "../../..");
const backendEnv = path.join(root, "backend", ".env");
const write = process.argv.includes("--write");
const force = process.argv.includes("--force");
const localRpc = "http://127.0.0.1:8547";

if (!force) {
  const verify = spawnSync(process.execPath, [path.join(__dirname, "verify-sync.mjs")], {
    stdio: "inherit",
  });
  if (verify.status !== 0) {
    console.error("\nCutover aborted — fix sync (or pass --force).");
    process.exit(verify.status ?? 1);
  }
} else {
  console.warn("WARNING: --force skips verify-sync.mjs\n");
}

if (!fs.existsSync(backendEnv)) {
  console.error(`Missing ${backendEnv}`);
  process.exit(1);
}

let text = fs.readFileSync(backendEnv, "utf8");
const rpcMatch = text.match(/^\s*RPC_URL=(.*)$/m);
const prevRpc = rpcMatch?.[1]?.trim();

if (prevRpc === localRpc) {
  console.log("RPC_URL already points at local Nitro. Ensuring rate-limit knobs…");
}

function upsertLine(src, key, value) {
  const re = new RegExp(`^\\s*${key}=.*$`, "m");
  const line = `${key}=${value}`;
  if (re.test(src)) return src.replace(re, line);
  return `${src.trimEnd()}\n${line}\n`;
}

let next = text;
if (prevRpc && prevRpc !== localRpc && !text.includes(`# FALLBACK_RPC_URL=${prevRpc}`)) {
  next = next.replace(
    /^\s*RPC_URL=.*$/m,
    `# FALLBACK_RPC_URL=${prevRpc}\n# (emergency: uncomment FALLBACK into RPC_URL if Nitro dies)\nRPC_URL=${localRpc}`,
  );
} else {
  next = upsertLine(next, "RPC_URL", localRpc);
}

next = upsertLine(next, "RPC_MONTHLY_CAP", "0");
next = upsertLine(next, "RPC_MAX_RPS", "400");
next = upsertLine(next, "RPC_MAX_CONCURRENCY", "400");

console.log("--- planned backend/.env changes ---");
console.log(`RPC_URL -> ${localRpc}`);
if (prevRpc && prevRpc !== localRpc) console.log(`fallback kept: ${prevRpc}`);
console.log("RPC_MONTHLY_CAP -> 0");
console.log("RPC_MAX_RPS -> 400");
console.log("RPC_MAX_CONCURRENCY -> 400");

if (!write) {
  console.log("\nDry-run only. Re-run with --write to apply.");
  process.exit(0);
}

fs.writeFileSync(backendEnv, next.endsWith("\n") ? next : `${next}\n`, "utf8");
console.log(`\nWrote ${backendEnv}`);
console.log("Restart Nest roles (indexer / explorer / api), then watch the ops dashboard.");
console.log("Also set ROBINHOOD_RPC_URL=http://127.0.0.1:8547 in the web .env.local if desired.");
process.exit(0);

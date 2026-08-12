#!/usr/bin/env node
/**
 * Apply Nest RPC cutover to the self-hosted Nitro archive node.
 *
 * Default: dry-run (prints the planned backend/.env edits).
 *   node scripts/apply-cutover.mjs --rpc http://<WG-IP>:8547
 *   node scripts/apply-cutover.mjs --rpc http://<WG-IP>:8547 --write
 *
 * The node is normally reached over WireGuard, so --rpc (or NITRO_RPC_URL) is
 * how you point this at the tunnel IP. THE SAME URL is used for the verify
 * gates and for the written RPC_URL — an earlier version verified whatever
 * NITRO_RPC_URL said and then wrote a hardcoded http://127.0.0.1:8547, which
 * is exactly the kind of trap that detonates at 1am. Localhost remains the
 * default only for the node-and-app-on-one-host topology.
 *
 * Gates: verify-sync.mjs AND verify-archive.mjs must both pass against the
 * target URL unless --force is set. Writes a timestamped backend/.env backup
 * before modifying anything.
 *
 * Written values track backend/src/config/env.ts semantics:
 *   RPC_MAX_RPS=0            pacing OFF (landed 2026-07-31; env.ts resolves 0
 *                            as "no pacing" — the old 400 predates that)
 *   RPC_MAX_CONCURRENCY=128  the README's starting band for a WG link; raise
 *                            deliberately (128 -> 200 -> 400) while watching
 *                            node CPU/IO, don't start at the ceiling
 *   LOG_CHUNK_SIZE=2000      NOT raised, despite the node having no per-call
 *                            weight limits. Measured against the live node
 *                            2026-08-11: this chain emits ~56 logs/block, so a
 *                            20000-block getLogs returns >512 MB of JSON and
 *                            dies in the CLIENT with "Cannot create a string
 *                            longer than 0x1fffffe8" (V8's max string) — the
 *                            node answered fine. Throughput is also flat across
 *                            sizes (375 blk/s at 2000 vs 495 at 10000), while
 *                            per-request JSON grows 65 MB -> 268 MB and is
 *                            multiplied by RPC_MAX_CONCURRENCY. 2000 already
 *                            sustains ~32M blocks/day against a chain that
 *                            produces ~864k/day, so there is nothing to buy.
 *   EXPLORER_MAX_LAG_BLOCKS=0  disable the fast-forward gap valve — with an
 *                            unthrottled node a stall should back up, not
 *                            silently skip blocks (the 9.4M-gap lesson)
 *   EXPLORER_LIVE_RECEIPTS=true      per-block receipts in the live path
 *   EXPLORER_RECEIPT_BACKFILL_ENABLED=true  plus concurrency/batch for drain
 *   RPC_FALLBACK_URL=<previous paid endpoint>  arms automatic failover: the
 *                            backend's FailoverChainClient reroutes to the paid
 *                            endpoint while the node is unhealthy (and probes
 *                            its way back), and the ops dashboard raises an
 *                            "RPC FALLBACK MODE" health alert while it lasts.
 *                            The paid endpoint's old RPS/concurrency move to
 *                            RPC_FALLBACK_MAX_RPS / RPC_FALLBACK_MAX_CONCURRENCY
 *                            so failover traffic still respects its rate limits.
 *
 * NOT handled here (deliberately):
 *   - The ops-dashboard receipt-backfill toggle: it persists in the meta table
 *     and OVERRIDES env. If it was switched off, flip it on in the dashboard
 *     after restart or the enricher stays dormant regardless of env.
 *   - Web .env.local: RPC_URL / ROBINHOOD_RPC_URL may move to the node ONLY if
 *     the web host is on the WireGuard network. NEXT_PUBLIC_RPC_URL must NEVER
 *     move — it is handed to user wallets (wallet_addEthereumChain) and
 *     browsers cannot reach a tunnel IP.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "../../..");
const backendEnv = path.join(root, "backend", ".env");

// HostDudes production hold (2026-08-12): while ../HOLD exists, the cutover is
// blocked outright — production traffic must stay on the paid RPC, and even the
// verify gates this script spawns are forbidden traffic under the hold. Delete
// the HOLD file only upon HostDudes' separate written release. Deliberately NOT
// bypassable via --force: --force skips OUR gates, not THEIR hold.
const holdMarker = path.join(__dirname, "..", "HOLD");
if (fs.existsSync(holdMarker)) {
  console.error("BLOCKED: HostDudes production HOLD is in effect.");
  console.error(`Read the terms: ${holdMarker}`);
  process.exit(1);
}

const args = process.argv.slice(2);
function flag(name, fallback) {
  const i = args.indexOf(name);
  if (i === -1) return fallback;
  return args[i + 1] ?? fallback;
}

const write = args.includes("--write");
const force = args.includes("--force");
const targetRpc = flag("--rpc", process.env.NITRO_RPC_URL || "http://127.0.0.1:8547");
// Ramp knob (HostDudes release 2026-08-12: "ramp, don't flood" — the node
// measurably falls behind under disk competition, so start the in-flight
// ceiling low and raise it deliberately while watching the head gap).
// 128 remains the full-cutover default from the README's starting band.
const concurrency = Number.parseInt(flag("--concurrency", "128"), 10);
if (!Number.isFinite(concurrency) || concurrency < 1) {
  console.error(`Invalid --concurrency "${flag("--concurrency", "128")}" — must be a positive integer.`);
  process.exit(1);
}

try {
  const u = new URL(targetRpc);
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("not http(s)");
} catch (err) {
  console.error(`Invalid --rpc URL "${targetRpc}": ${err.message}`);
  process.exit(1);
}

// Pass-through acknowledgements for the two "node is still working on it"
// states. Both are deliberately opt-in: they let the operator cut over onto a
// node that is still catching up / still building its state-history index,
// which is safe for Nest (all its state reads are at `latest`) but must never
// happen by accident.
const passThrough = [];
if (args.includes("--allow-syncing")) passThrough.push("--allow-syncing");
if (args.includes("--allow-pending-state")) passThrough.push("--allow-pending-state");

if (!force) {
  for (const script of ["verify-sync.mjs", "verify-archive.mjs"]) {
    const verify = spawnSync(
      process.execPath,
      [path.join(__dirname, script), "--rpc", targetRpc, ...passThrough],
      { stdio: "inherit" },
    );
    if (verify.status !== 0) {
      console.error(`\nCutover aborted — ${script} failed against ${targetRpc} (or pass --force).`);
      process.exit(verify.status ?? 1);
    }
  }
} else {
  console.warn("WARNING: --force skips verify-sync.mjs AND verify-archive.mjs\n");
}

if (!fs.existsSync(backendEnv)) {
  console.error(`Missing ${backendEnv}`);
  process.exit(1);
}

const text = fs.readFileSync(backendEnv, "utf8");
const rpcMatch = text.match(/^\s*RPC_URL=(.*)$/m);
const prevRpc = rpcMatch?.[1]?.trim();
// The paid endpoint's budget follows it into the fallback slot: on failover
// EVERY role's traffic lands on it at once, so the same pacing that protected
// it as the primary must keep protecting it as the fallback. Unset or 0 means
// "let env.ts defaults (25 rps / 3 concurrent) apply" — safe, not fast.
const prevRps = text.match(/^\s*RPC_MAX_RPS=(.*)$/m)?.[1]?.trim();
const prevConcurrency = text.match(/^\s*RPC_MAX_CONCURRENCY=(.*)$/m)?.[1]?.trim();

function upsertLine(src, key, value) {
  const re = new RegExp(`^\\s*${key}=.*$`, "m");
  const line = `${key}=${value}`;
  if (re.test(src)) return src.replace(re, line);
  return `${src.trimEnd()}\n${line}\n`;
}

// The RPC swap and the receipt drain are two different risks wearing one
// change. Swapping the RPC only moves load OFF a metered endpoint; the drain
// pushes ~60M rows of new writes INTO Postgres. --defer-receipt-drain lets the
// RPC cut over on its own so the two can be de-risked separately (use it when
// the database is not currently healthy enough to absorb the drain).
const deferDrain = args.includes("--defer-receipt-drain");

const PLAN = [
  ["RPC_MONTHLY_CAP", "0"],
  ["RPC_MAX_RPS", "0"],
  ["RPC_MAX_CONCURRENCY", String(concurrency)],
  ["LOG_CHUNK_SIZE", "2000"],
  ["EXPLORER_MAX_LAG_BLOCKS", "0"],
  ["EXPLORER_LIVE_RECEIPTS", "true"],
  ["EXPLORER_RECEIPT_BACKFILL_ENABLED", deferDrain ? "false" : "true"],
  ["EXPLORER_RECEIPT_BACKFILL_CONCURRENCY", "16"],
  ["EXPLORER_RECEIPT_BACKFILL_BATCH", "48"],
];

// Arm automatic failover only on the actual swap run (when RPC_URL still points
// at the paid endpoint). On re-runs prevRpc === targetRpc, so an already-armed
// RPC_FALLBACK_URL is left untouched.
const fallbackPlan = [];
if (prevRpc && prevRpc !== targetRpc) {
  fallbackPlan.push(["RPC_FALLBACK_URL", prevRpc]);
  if (prevRps && Number(prevRps) > 0) fallbackPlan.push(["RPC_FALLBACK_MAX_RPS", prevRps]);
  if (prevConcurrency && Number(prevConcurrency) > 0) {
    fallbackPlan.push(["RPC_FALLBACK_MAX_CONCURRENCY", prevConcurrency]);
  }
}

let next = text;
if (prevRpc && prevRpc !== targetRpc && !text.includes("# Automatic failover:")) {
  next = next.replace(
    /^\s*RPC_URL=.*$/m,
    `# Automatic failover: RPC_FALLBACK_URL keeps the paid endpoint on retainer —\n# the backend reroutes to it while the node is unhealthy and the ops dashboard\n# raises "RPC FALLBACK MODE" (health alert, component rpc) until it recovers.\n# Manual FULL rollback (if the node is gone for good): swap RPC_FALLBACK_URL\n# back into RPC_URL, restore RPC_MAX_RPS=${prevRps || "98"}\n# RPC_MAX_CONCURRENCY=${prevConcurrency || "180"} EXPLORER_MAX_LAG_BLOCKS=100000, drop\n# EXPLORER_LIVE_RECEIPTS, and turn the dashboard receipt toggle OFF.\n# LOG_CHUNK_SIZE stays 2000 either way — it is a client memory limit, not a\n# provider limit.\nRPC_URL=${targetRpc}`,
  );
} else {
  next = upsertLine(next, "RPC_URL", targetRpc);
}
for (const [k, v] of [...PLAN, ...fallbackPlan]) next = upsertLine(next, k, v);

console.log("--- planned backend/.env changes ---");
console.log(`RPC_URL -> ${targetRpc}`);
for (const [k, v] of PLAN) console.log(`${k} -> ${v}`);
if (fallbackPlan.length > 0) {
  console.log("--- automatic failover (paid endpoint stays on retainer) ---");
  for (const [k, v] of fallbackPlan) console.log(`${k} -> ${v}`);
}

if (!write) {
  console.log("\nDry-run only. Re-run with --write to apply.");
  process.exit(0);
}

const backup = `${backendEnv}.bak-${new Date().toISOString().replace(/[:.]/g, "-")}`;
fs.copyFileSync(backendEnv, backup);
console.log(`\nBackup: ${backup}`);

fs.writeFileSync(backendEnv, next.endsWith("\n") ? next : `${next}\n`, "utf8");
console.log(`Wrote ${backendEnv}`);
console.log(`
Next steps (in order):
  1. Restart the Nest roles (indexer / explorer / api).
  2. ${
    deferDrain
      ? `Receipt drain DEFERRED (--defer-receipt-drain). Leave the ops-dashboard
     toggle OFF. When the database is healthy enough, set
     EXPLORER_RECEIPT_BACKFILL_ENABLED=true AND flip the toggle ON at :9090.`
      : `Flip the ops-dashboard receipt-backfill toggle ON (:9090) — the persisted
     toggle overrides env; without this the 60M-receipt drain never starts.`
  }
  3. Web .env.local (ONLY if the web host is on the WG network):
       RPC_URL and ROBINHOOD_RPC_URL -> ${targetRpc}
     NEVER change NEXT_PUBLIC_RPC_URL — it is handed to user wallets.
  4. Watch: dashboard rpcHost shows the node; watermarks advancing; zero 429s;
     fresh tx pages show gas/status immediately; and NO "RPC FALLBACK MODE"
     alert on :9090 — if that alert is up, traffic is back on the paid
     endpoint and the node needs attention (the breaker recovers on its own
     once the node answers again).`);
process.exit(0);

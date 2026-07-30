// Dev launcher for the role-split backend. Spawns the indexer, explorer, and API
// as separate processes (each `tsx watch src/index.ts` with a different
// NEST_ROLE) so no subsystem's heavy synchronous work blocks another's event
// loop. They coordinate only through the shared WAL SQLite file — no IPC.
//
// Usage:
//   node scripts/dev.mjs            # indexer + explorer + api (npm run dev)
//   node scripts/dev.mjs indexer    # DEX indexer only         (npm run dev:indexer)
//   node scripts/dev.mjs explorer   # explorer core only       (npm run dev:explorer)
//   node scripts/dev.mjs api        # api only                 (npm run dev:api)
//   node scripts/dev.mjs all        # legacy single process    (npm run dev:mono)
//
// No third-party dependencies — just Node's child_process.

import { spawn } from "node:child_process";

const arg = (process.argv[2] ?? "").toLowerCase();

// Which roles to launch, and in what order. The DEX indexer starts first and owns
// schema creation/migration; the explorer and API (which open the DB without
// migrating) are staggered so the schema exists before their repositories prepare.
const PLANS = {
  "": [
    { role: "indexer", delayMs: 0 },
    { role: "explorer", delayMs: 2500 },
    { role: "api", delayMs: 3500 },
  ],
  indexer: [{ role: "indexer", delayMs: 0 }],
  explorer: [{ role: "explorer", delayMs: 0 }],
  api: [{ role: "api", delayMs: 0 }],
  all: [{ role: "all", delayMs: 0 }],
};

const plan = PLANS[arg];
if (!plan) {
  console.error(`Unknown role "${arg}". Use one of: (blank) | indexer | explorer | api | all`);
  process.exit(1);
}

const TAGS = {
  indexer: "\x1b[36m[indexer] \x1b[0m ",
  explorer: "\x1b[33m[explorer]\x1b[0m ",
  api: "\x1b[35m[api]     \x1b[0m ",
  all: "\x1b[32m[all]     \x1b[0m ",
};

const children = [];
let shuttingDown = false;

function prefixWrite(stream, tag, chunk) {
  const text = chunk.toString();
  // Prefix each non-empty line so interleaved output stays readable.
  const out = text
    .split("\n")
    .map((line, i, arr) => (line.length || i < arr.length - 1 ? tag + line : line))
    .join("\n");
  stream.write(out);
}

function launch(role) {
  // `shell: true` lets the local node_modules/.bin/tsx resolve on PATH (npm adds
  // it for scripts) across Windows/macOS/Linux. Pass the whole command as one
  // string (args are static) to avoid Node's DEP0190 shell-args warning.
  const child = spawn("tsx watch src/index.ts", {
    cwd: process.cwd(),
    env: { ...process.env, NEST_ROLE: role },
    stdio: ["inherit", "pipe", "pipe"],
    shell: true,
  });
  const tag = TAGS[role] ?? `[${role}] `;
  child.stdout.on("data", (d) => prefixWrite(process.stdout, tag, d));
  child.stderr.on("data", (d) => prefixWrite(process.stderr, tag, d));
  child.on("exit", (code, signal) => {
    if (shuttingDown) return;
    console.error(`${tag}exited (code=${code} signal=${signal}) — shutting down siblings.`);
    shutdown(code ?? 1);
  });
  children.push(child);
}

function shutdown(code) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const c of children) {
    try {
      c.kill("SIGTERM");
    } catch {
      // already gone
    }
  }
  // Give children a moment to exit cleanly, then force-exit this launcher.
  setTimeout(() => process.exit(code), 1500);
}

process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));

for (const { role, delayMs } of plan) {
  if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
  launch(role);
}

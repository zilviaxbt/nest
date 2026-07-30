// Bring up local infra (Postgres + Redis) and wait until Postgres accepts
// connections. Used by `npm run dev` so a machine reboot / Docker Desktop lag
// doesn't race the backend into a fatal ECONNREFUSED exit.
//
// Usage:
//   node scripts/ensure-infra.mjs
//
// Always exits 0 so the backend launcher can still start — PgDatabase.init
// retries on its own if Postgres is still coming up.

import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const WAIT_MS = 90_000;
const POLL_MS = 1_500;

function run(command, args, opts = {}) {
  return spawnSync(command, args, {
    cwd: ROOT,
    shell: true,
    encoding: "utf8",
    ...opts,
  });
}

function dockerAvailable() {
  const r = run("docker", ["info"], { stdio: "pipe" });
  return (r.status ?? 1) === 0;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  if (!dockerAvailable()) {
    console.warn(
      "[ensure-infra] Docker is not reachable — start Docker Desktop, then re-run. " +
        "Continuing without infra check (backend will retry Postgres on its own).",
    );
    return;
  }

  console.log("[ensure-infra] docker compose up -d");
  const up = run("docker", ["compose", "up", "-d"], { stdio: "inherit" });
  if ((up.status ?? 1) !== 0) {
    console.warn(
      "[ensure-infra] docker compose up failed — continuing; backend will retry Postgres.",
    );
    return;
  }

  const deadline = Date.now() + WAIT_MS;
  while (Date.now() < deadline) {
    const ready = run(
      "docker",
      ["exec", "nest-pg", "pg_isready", "-U", "nest", "-d", "nest"],
      { stdio: "pipe" },
    );
    if ((ready.status ?? 1) === 0) {
      console.log("[ensure-infra] Postgres ready");
      return;
    }
    await sleep(POLL_MS);
  }

  console.warn(
    `[ensure-infra] Postgres not ready after ${WAIT_MS / 1000}s — ` +
      "check `docker compose ps` / Docker Desktop. Backend will keep retrying.",
  );
}

main().catch((err) => {
  console.warn("[ensure-infra] unexpected error:", err instanceof Error ? err.message : err);
});

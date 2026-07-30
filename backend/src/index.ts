import cluster from "node:cluster";

import { Application } from "./Application";

/**
 * How many API workers to fork. Only the pure `api` role is safe to cluster:
 * the `indexer`/`all` roles own the single writer connection and bind the
 * monitor port (:9090), so they must stay single-process. API workers are
 * read-only against the shared WAL file and share the listening socket.
 */
function apiWorkerCount(): number {
  const role = (process.env.NEST_ROLE || "all").trim().toLowerCase();
  if (role !== "api") return 1;
  const n = Number.parseInt(process.env.API_WORKERS || "1", 10);
  return Number.isFinite(n) && n > 1 ? n : 1;
}

/**
 * Entry point. Builds the application object graph and starts it. Any fatal error
 * during startup is logged to stderr and exits non-zero.
 *
 * When `API_WORKERS > 1` (api role), the primary process forks worker processes
 * that each run their own `Application` and share the API port via Node cluster.
 */
async function main(): Promise<void> {
  const workers = apiWorkerCount();

  if (workers > 1 && cluster.isPrimary) {
    // eslint-disable-next-line no-console
    console.log(`[api] primary ${process.pid} forking ${workers} workers`);
    for (let i = 0; i < workers; i++) cluster.fork();
    cluster.on("exit", (worker, code, signal) => {
      // eslint-disable-next-line no-console
      console.error(
        `[api] worker ${worker.process.pid} exited (${signal || code}) — respawning`,
      );
      cluster.fork();
    });
    return;
  }

  const app = new Application();
  await app.start();
}

main().catch((err) => {
  // The logger may not exist yet if config failed to load, so fall back to console.
  // eslint-disable-next-line no-console
  console.error("Fatal startup error:", err instanceof Error ? err.stack ?? err.message : err);
  process.exit(1);
});

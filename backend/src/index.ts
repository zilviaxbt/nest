import cluster from "node:cluster";
import { readdirSync, statSync } from "node:fs";
import path from "node:path";

import { Application } from "./Application";

/**
 * Refuse to boot a stale compiled build. pm2 and the systemd units execute
 * dist/index.js directly — npm lifecycle hooks never run on those paths — and a
 * dist that predates src boots fine while silently running weeks-old logic. That
 * is exactly the failure mode for a server migration: copy the working tree,
 * `pm2 start`, and nothing ever says the build is old. (A fresh clone fails loud
 * instead — dist/ is gitignored — so this guard only has to catch copied or
 * partially rebuilt working trees.)
 *
 * Runs only when executing from dist/ (dev runs tsx against src/ directly) and
 * only when a sibling src/ exists. DIST_FRESHNESS_CHECK=off skips it for
 * emergency restarts where src was incidentally touched.
 */
function assertDistFresh(): void {
  if (!__dirname.split(path.sep).includes("dist")) return;
  if (process.env.DIST_FRESHNESS_CHECK === "off") return;

  const root = path.resolve(__dirname, "..");
  const srcDir = path.join(root, "src");
  let newestSrc = 0;
  let newestFile = "";
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".ts")) {
        const mtime = statSync(full).mtimeMs;
        if (mtime > newestSrc) {
          newestSrc = mtime;
          newestFile = full;
        }
      }
    }
  };
  try {
    walk(srcDir);
  } catch {
    return; // no src/ next to dist/ (artifact-only deploy) — nothing to compare
  }

  const distMtime = statSync(path.join(__dirname, "index.js")).mtimeMs;
  // A minute of slack absorbs file-copy timestamp jitter without masking a
  // genuinely stale build (real staleness is hours to weeks, not seconds).
  if (newestSrc > distMtime + 60_000) {
    throw new Error(
      `Compiled build is stale: ${path.relative(root, newestFile)} is newer than dist/. ` +
        `Run \`npm run build\` before starting, or set DIST_FRESHNESS_CHECK=off to override.`,
    );
  }
}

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
  assertDistFresh();
  const workers = apiWorkerCount();

  if (workers > 1 && cluster.isPrimary) {
     
    console.log(`[api] primary ${process.pid} forking ${workers} workers`);
    for (let i = 0; i < workers; i++) cluster.fork();
    cluster.on("exit", (worker, code, signal) => {
       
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
   
  console.error("Fatal startup error:", err instanceof Error ? err.stack ?? err.message : err);
  process.exit(1);
});

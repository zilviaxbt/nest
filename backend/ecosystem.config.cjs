/**
 * PM2 production process file for the Nest backend role split.
 *
 * Usage (from backend/ after `npm run build`):
 *   pm2 start ecosystem.config.cjs
 *   pm2 save && pm2 startup
 *
 * Each role is its own Node process sharing the same Postgres + SQLite files.
 * Do NOT run NEST_ROLE=all in production — a single event loop will contend
 * under load (DEX poller + explorer ingest + API reads).
 *
 * RPC budget: set RPC_MAX_RPS / RPC_MAX_CONCURRENCY in .env, plus the
 * RPC_BUDGET_SHARE_* knobs so each role takes its fair share of the key.
 * Live explorer ingestion alone is ~26M getBlock/month at 10 blk/s — size
 * your Dwellir plan accordingly before going 24/7.
 *
 * MONITOR_INGEST_TOKEN is required for all ops routes (except minimal health).
 * Monitor defaults to loopback; explicitly configure MONITOR_HOST for remote
 * ingest and mirror the token as NEST_OPS_INGEST_TOKEN in the Next.js env.
 */
module.exports = {
  apps: [
    {
      name: "nest-indexer",
      cwd: __dirname,
      script: "dist/index.js",
      instances: 1,
      exec_mode: "fork",
      env: {
        NODE_ENV: "production",
        NEST_ROLE: "indexer",
      },
      max_memory_restart: "4000M",
      time: true,
    },
    {
      name: "nest-explorer",
      cwd: __dirname,
      script: "dist/index.js",
      instances: 1,
      exec_mode: "fork",
      env: {
        NODE_ENV: "production",
        NEST_ROLE: "explorer",
      },
      // Explorer holds the heaviest RPC + DB write load during history backfill.
      max_memory_restart: "2500M",
      time: true,
    },
    {
      name: "nest-api",
      cwd: __dirname,
      script: "dist/index.js",
      instances: 1,
      exec_mode: "fork",
      env: {
        NODE_ENV: "production",
        NEST_ROLE: "api",
      },
      max_memory_restart: "1000M",
      time: true,
    },
  ],
};

/**
 * Gating + upstream location for the War Room page and its aggregation route.
 *
 * Enabled by default outside production; in production BOTH the page and
 * /api/warroom require NEST_WARROOM_ENABLED=true and answer a bare 404
 * otherwise, so the page's existence leaks nothing.
 *
 * Env vars are read directly (same precedent as lib/observability/
 * traffic-reporter.ts for the NEST_OPS_* family) rather than through lib/env —
 * both are operator toggles with safe defaults, not validated deploy config.
 */

/** Pure gate for tests: explicit true/false wins, else non-production only. */
export function isWarroomEnabled(nodeEnv: string | undefined, flag: string | undefined): boolean {
  const v = (flag ?? "").trim().toLowerCase();
  if (v === "true" || v === "1") return true;
  if (v === "false" || v === "0") return false;
  return nodeEnv !== "production";
}

export function warroomEnabled(): boolean {
  return isWarroomEnabled(process.env.NODE_ENV, process.env.NEST_WARROOM_ENABLED);
}

const DEFAULT_MONITOR_URL = "http://127.0.0.1:9090";

/**
 * Base URL of the ops monitor (the :9090 server) — loopback on this
 * single-host deploy, shared with the telemetry push in traffic-reporter.
 * Server-only; the browser never talks to the monitor.
 */
export function monitorBaseUrl(): string {
  const raw = (process.env.NEST_OPS_INGEST_URL ?? "").trim().replace(/\/$/, "");
  return raw || DEFAULT_MONITOR_URL;
}

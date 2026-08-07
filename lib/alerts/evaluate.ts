/**
 * alerts/evaluate — pure evaluation for the client-side alert engine v1.
 *
 * docs/AURORA.md → "New features" P1 Alerts Center. The engine
 * (components/alerts/AlertsEngine.tsx) subscribes to the SHARED pools cache
 * (lib/hooks/usePoolsData — one poller for the whole app, no new ones) and
 * runs `evaluateAlerts` against every fresh payload. Everything here is
 * side-effect-free and unit-tested in evaluate.test.ts; the only state is
 * the caller-owned `lastSeen` map that powers cross detection.
 *
 * Semantics per kind:
 *   price-cross  — fires when the price CROSSES the level in the configured
 *                  direction: previous observation strictly on the other
 *                  side, current at/past the level. The previous observation
 *                  seeds from the record's creation-time baseline, so an
 *                  alert created with price already past the level arms
 *                  silently instead of firing instantly.
 *   pct-move     — level condition: fires when |24h Δ%| ≥ threshold.
 *   volume-spike — level condition: fires when 24h volume USD ≥ threshold.
 *
 * Missing data NEVER fires: a pool absent from the cache (fell out of the
 * top list) or a null metric simply skips — shown as "untracked" by the
 * Alerts Center, never guessed at here.
 */

import type { Pool } from "@/lib/types";
import { formatUsdCompact, formatUsdPrice, toFiniteNumber } from "@/lib/format";
import { formatDelta } from "@/lib/market-format";
import type { AlertRecord } from "./store";

/** Metrics the alert kinds evaluate on, extracted from one cached pool row. */
export interface PoolMetrics {
  /** USD price of the display-base token (the payload's price_usd). */
  price: number | null;
  /** 24h price change in percent points (signed). */
  pct24h: number | null;
  /** 24h volume in USD. */
  vol24h: number | null;
}

/** Extract alert metrics from a cached pool row (string-or-number tolerant). */
export function poolMetrics(pool: Pool): PoolMetrics {
  const ext = pool as Pool & {
    price_usd?: number | string | null;
    price_change_24h?: number | string | null;
  };
  return {
    price: toFiniteNumber(ext.price_usd),
    pct24h: toFiniteNumber(ext.price_change_24h),
    vol24h: toFiniteNumber(pool.volume_24h_usd),
  };
}

/** Index cached pools by pool_name for evaluation lookups. */
export function metricsByPoolName(pools: readonly Pool[]): Map<string, PoolMetrics> {
  const map = new Map<string, PoolMetrics>();
  for (const pool of pools) map.set(pool.pool_name, poolMetrics(pool));
  return map;
}

export interface AlertFire {
  alert: AlertRecord;
  /** The metric value observed at fire time. */
  value: number;
}

/**
 * Evaluate every live alert against the current pools payload. Muted and
 * already-fired alerts are skipped. `lastSeen` (alert id → last observed
 * price) is owned by the caller and UPDATED IN PLACE — it is the cross
 * detector's memory between payloads.
 */
export function evaluateAlerts(
  alerts: readonly AlertRecord[],
  pools: readonly Pool[],
  lastSeen: Map<string, number>
): AlertFire[] {
  const metrics = metricsByPoolName(pools);
  const fires: AlertFire[] = [];

  for (const alert of alerts) {
    if (alert.muted || alert.firedAt != null) continue;
    const m = metrics.get(alert.poolName);
    if (!m) continue;

    if (alert.kind === "price-cross") {
      const price = m.price;
      if (price == null) continue;
      const prev = lastSeen.get(alert.id) ?? alert.baselineValue ?? null;
      lastSeen.set(alert.id, price);
      // No baseline and never observed: this payload arms the detector.
      if (prev == null) continue;
      const t = alert.threshold;
      const crossed =
        alert.direction === "below"
          ? prev > t && price <= t
          : prev < t && price >= t;
      if (crossed) fires.push({ alert, value: price });
    } else if (alert.kind === "pct-move") {
      if (m.pct24h == null) continue;
      if (Math.abs(m.pct24h) >= alert.threshold) fires.push({ alert, value: m.pct24h });
    } else {
      if (m.vol24h == null) continue;
      if (m.vol24h >= alert.threshold) fires.push({ alert, value: m.vol24h });
    }
  }

  return fires;
}

/* ── Display helpers (one voice for list rows and toasts) ────────────── */

/** Percent-point threshold with the delta formatter's decimal bands. */
function pctThresholdText(threshold: number): string {
  return `${threshold.toFixed(threshold < 10 ? 1 : 0)}%`;
}

/** The alert's condition, e.g. "Price ≥ $0.0042" / "24h move ≥ 25%". */
export function describeAlertCondition(alert: AlertRecord): string {
  switch (alert.kind) {
    case "price-cross":
      return `Price ${alert.direction === "below" ? "≤" : "≥"} ${formatUsdPrice(alert.threshold)}`;
    case "pct-move":
      return `24h move ≥ ${pctThresholdText(alert.threshold)}`;
    case "volume-spike":
      return `24h volume ≥ ${formatUsdCompact(alert.threshold)}`;
  }
}

/** A fired/observed metric value in the alert's own unit. */
export function alertValueText(alert: AlertRecord, value: number): string {
  switch (alert.kind) {
    case "price-cross":
      return formatUsdPrice(value);
    case "pct-move":
      return formatDelta(value);
    case "volume-spike":
      return formatUsdCompact(value);
  }
}

/** Short human label per kind (chips, type selector). */
export const ALERT_KIND_LABELS: Record<AlertRecord["kind"], string> = {
  "price-cross": "Price cross",
  "pct-move": "24h move",
  "volume-spike": "Volume",
};

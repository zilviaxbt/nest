"use client";

import { useEffect, useState } from "react";

type CacheEntry = { at: number; points: SparkPoint[] };
const cache = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<SparkPoint[]>>();
const TTL_MS = 60_000;

/**
 * Cap on simultaneous candle requests.
 *
 * A table of sparklines mounts every row at once — /defi enables 24 — and
 * `/api/candles` is rate limited per IP per minute. Firing the whole table in
 * one burst spent most of that budget on a single paint, so a reload or a tab
 * switch pushed the rest into 429s and the column went blank. Queueing here
 * costs a little latency on the last rows and keeps the page inside its budget.
 */
const MAX_CONCURRENT = 4;
let active = 0;
const waiting: Array<() => void> = [];

function acquireSlot(): Promise<void> {
  if (active < MAX_CONCURRENT) {
    active += 1;
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    waiting.push(() => {
      active += 1;
      resolve();
    });
  });
}

function releaseSlot(): void {
  active -= 1;
  waiting.shift()?.();
}

/**
 * One plotted point: the close plus the bucket's OWN timestamp.
 *
 * The timestamp is why this is a shape, not just a list. Candles exist only
 * for hours that actually traded, so spacing points evenly by INDEX drew a
 * token that traded at 2am and again at 11pm exactly like one that traded two
 * hours running — inventing a smooth line across a nine-hour silence (owner
 * ruling 2026-08-26: the chart must not imply activity that never happened).
 * With real time on x, that silence renders as the long flat run it was.
 */
export interface SparkPoint {
  t: number;
  v: number;
}

function pointsFrom(data: unknown): SparkPoint[] {
  const rows = Array.isArray(data)
    ? data
    : Array.isArray((data as { candles?: unknown })?.candles)
      ? (data as { candles: unknown[] }).candles
      : [];
  const points: SparkPoint[] = [];
  for (const c of rows) {
    const row = c as { close?: number; c?: number; time?: number; t?: number };
    const close = Number(row.close ?? row.c);
    const time = Number(row.time ?? row.t);
    if (Number.isFinite(close) && close > 0) {
      points.push({ t: Number.isFinite(time) ? time : Number.NaN, v: close });
    }
  }
  // Oldest → newest, so x always runs left-to-right no matter how the API
  // ordered the payload.
  points.sort((a, b) => a.t - b.t);
  return points;
}

async function fetchSparkPoints(poolId: string): Promise<SparkPoint[]> {
  const key = poolId.toLowerCase();
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.points;
  const existing = inflight.get(key);
  if (existing) return existing;

  const p = (async (): Promise<SparkPoint[]> => {
    await acquireSlot();
    try {
      const r = await fetch(
        `/api/candles?pool=${encodeURIComponent(poolId)}&interval=1h&limit=24`
      );
      // Only a real answer is worth remembering. Caching a 429 or a network
      // blip used to pin the empty placeholder in place for the full TTL, long
      // after the endpoint would have served the data.
      if (!r.ok) return [];
      const points = pointsFrom(await r.json());
      cache.set(key, { at: Date.now(), points });
      return points;
    } catch {
      return [];
    } finally {
      releaseSlot();
      inflight.delete(key);
    }
  })();

  inflight.set(key, p);
  return p;
}

/**
 * Points → SVG path, with X as REAL TIME across the window so an hour without
 * trades occupies an hour of width. Pure and exported so the honesty rule
 * (silence must look like silence) is testable without a DOM.
 *
 * Falls back to index spacing when a payload carries no usable timestamps
 * (older API shapes) or when every point shares one bucket — never divides by
 * a zero span.
 */
export function sparkGeometry(
  points: SparkPoint[],
  width: number,
  height: number,
): { d: string; last: { x: number; y: number }; byTime: boolean } {
  const values = points.map((p) => p.v);
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;
  const pad = 2;
  const innerW = width - pad * 2;
  const innerH = height - pad * 2;

  const t0 = points[0].t;
  const timeSpan = points[points.length - 1].t - t0;
  const byTime = Number.isFinite(timeSpan) && timeSpan > 0;

  const xy = points.map((p, i) => ({
    x: pad + (byTime ? (p.t - t0) / timeSpan : i / (points.length - 1)) * innerW,
    y: pad + (1 - (p.v - min) / span) * innerH,
  }));
  return {
    d: xy
      .map((p, i) => `${i === 0 ? "M" : "L"}${p.x.toFixed(1)},${p.y.toFixed(1)}`)
      .join(" "),
    last: xy[xy.length - 1],
    byTime,
  };
}

/** Tiny 1D price sparkline from Nest candles. */
export function Sparkline({
  poolId,
  positive,
  width = 96,
  height = 32,
  enabled = true,
}: {
  poolId: string | null | undefined;
  /** When true, stroke green; false red; null muted */
  positive: boolean | null;
  width?: number;
  height?: number;
  /** Skip network fetch (e.g. rows below the fold). */
  enabled?: boolean;
}) {
  const [points, setPoints] = useState<SparkPoint[]>(() => {
    if (!poolId) return [];
    return cache.get(poolId.toLowerCase())?.points ?? [];
  });

  useEffect(() => {
    if (!poolId || !enabled) {
      if (!poolId) setPoints([]);
      return;
    }
    let cancelled = false;
    fetchSparkPoints(poolId).then((pts) => {
      if (!cancelled) setPoints(pts);
    });
    return () => {
      cancelled = true;
    };
  }, [poolId, enabled]);

  if (points.length < 2) {
    return (
      <div
        className="rounded bg-muted/30"
        style={{ width, height }}
        aria-hidden
      />
    );
  }

  const { d, last } = sparkGeometry(points, width, height);

  // Data-viz rules: stroke color = direction of the visible window via the
  // market tokens (never raw literals); 1.5px stroke; 3px terminal dot at
  // the last point, no halo; no fill below 40px height.
  const toneClass =
    positive == null
      ? "text-muted-foreground/50"
      : positive
        ? "text-positive"
        : "text-negative";

  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      className={toneClass}
      aria-hidden
    >
      <path
        d={d}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle
        cx={last.x.toFixed(1)}
        cy={last.y.toFixed(1)}
        r="1.5"
        fill="currentColor"
      />
    </svg>
  );
}

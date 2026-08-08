"use client";

import { useEffect, useState } from "react";

type CacheEntry = { at: number; points: number[] };
const cache = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<number[]>>();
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

function pointsFrom(data: unknown): number[] {
  const rows = Array.isArray(data)
    ? data
    : Array.isArray((data as { candles?: unknown })?.candles)
      ? (data as { candles: unknown[] }).candles
      : [];
  const points: number[] = [];
  for (const c of rows) {
    const close = Number(
      (c as { close?: number; c?: number }).close ?? (c as { c?: number }).c
    );
    if (Number.isFinite(close) && close > 0) points.push(close);
  }
  return points;
}

async function fetchSparkPoints(poolId: string): Promise<number[]> {
  const key = poolId.toLowerCase();
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.points;
  const existing = inflight.get(key);
  if (existing) return existing;

  const p = (async (): Promise<number[]> => {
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
  const [points, setPoints] = useState<number[]>(() => {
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

  const min = Math.min(...points);
  const max = Math.max(...points);
  const span = max - min || 1;
  const pad = 2;
  const innerW = width - pad * 2;
  const innerH = height - pad * 2;
  const xy = points.map((v, i) => ({
    x: pad + (i / (points.length - 1)) * innerW,
    y: pad + (1 - (v - min) / span) * innerH,
  }));
  const d = xy
    .map((p, i) => `${i === 0 ? "M" : "L"}${p.x.toFixed(1)},${p.y.toFixed(1)}`)
    .join(" ");
  const last = xy[xy.length - 1];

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

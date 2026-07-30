"use client";

import { useEffect, useState } from "react";

type CacheEntry = { at: number; points: number[] };
const cache = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<number[]>>();
const TTL_MS = 60_000;

async function fetchSparkPoints(poolId: string): Promise<number[]> {
  const key = poolId.toLowerCase();
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.points;
  const existing = inflight.get(key);
  if (existing) return existing;

  const p = fetch(
    `/api/candles?pool=${encodeURIComponent(poolId)}&interval=1h&limit=24`
  )
    .then((r) => (r.ok ? r.json() : []))
    .then((data: unknown) => {
      const rows = Array.isArray(data)
        ? data
        : Array.isArray((data as { candles?: unknown })?.candles)
          ? (data as { candles: unknown[] }).candles
          : [];
      const points: number[] = [];
      for (const c of rows) {
        const close = Number(
          (c as { close?: number; c?: number }).close ??
            (c as { c?: number }).c
        );
        if (Number.isFinite(close) && close > 0) points.push(close);
      }
      cache.set(key, { at: Date.now(), points });
      return points;
    })
    .catch(() => {
      cache.set(key, { at: Date.now(), points: [] });
      return [] as number[];
    })
    .finally(() => inflight.delete(key));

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
  const d = points
    .map((v, i) => {
      const x = pad + (i / (points.length - 1)) * innerW;
      const y = pad + (1 - (v - min) / span) * innerH;
      return `${i === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");

  const stroke =
    positive == null
      ? "currentColor"
      : positive
        ? "rgb(34 197 94)"
        : "rgb(239 68 68)";

  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      className={positive == null ? "text-muted-foreground/50" : undefined}
      aria-hidden
    >
      <path
        d={d}
        fill="none"
        stroke={stroke}
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

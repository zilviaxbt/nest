"use client";

import { useEffect, useState } from "react";

/**
 * Batch token holder counts for the fan cards' Hodl stat. Module-level cache
 * (counts move slowly; 5-minute client TTL on top of the BFF's shared cache),
 * one batched fetch per unseen-id set, address-shaped ids only.
 */

const ADDR_RE = /^0x[a-f0-9]{40}$/;
const TTL_MS = 5 * 60_000;

const cache = new Map<string, { count: number; at: number }>();
let inflight: Promise<void> | null = null;
let pending = new Set<string>();

async function flushPending(): Promise<void> {
  const ids = [...pending].slice(0, 30);
  pending = new Set([...pending].slice(30));
  if (ids.length === 0) return;
  try {
    const r = await fetch(`/api/token-holders?ids=${ids.join(",")}`);
    if (!r.ok) return;
    const data = (await r.json()) as { counts?: Record<string, number> };
    const now = Date.now();
    for (const id of ids) {
      // Absent = zero holders known; cache it either way to stop refetching.
      cache.set(id, { count: data.counts?.[id] ?? 0, at: now });
    }
  } catch {
    /* transient — next mount retries */
  }
}

export function useHolderCounts(ids: readonly (string | null | undefined)[]): Record<string, number> {
  const [counts, setCounts] = useState<Record<string, number>>({});

  const key = ids
    .filter((id): id is string => !!id && ADDR_RE.test(id.toLowerCase()))
    .map((id) => id.toLowerCase())
    .sort()
    .join(",");

  useEffect(() => {
    if (!key) {
      setCounts({});
      return;
    }
    let cancelled = false;
    const wanted = key.split(",");
    const apply = () => {
      if (cancelled) return;
      const out: Record<string, number> = {};
      for (const id of wanted) {
        const hit = cache.get(id);
        if (hit) out[id] = hit.count;
      }
      setCounts(out);
    };

    const now = Date.now();
    const missing = wanted.filter((id) => {
      const hit = cache.get(id);
      return !hit || now - hit.at > TTL_MS;
    });
    apply();
    if (missing.length === 0) return;

    for (const id of missing) pending.add(id);
    // Serialize batches so simultaneous fans coalesce instead of racing.
    inflight = (inflight ?? Promise.resolve()).then(flushPending).then(apply);

    return () => {
      cancelled = true;
    };
  }, [key]);

  return counts;
}

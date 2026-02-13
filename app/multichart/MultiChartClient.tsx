"use client";

import { useEffect, useState, useCallback } from "react";
import Image from "next/image";
import { PriceChart } from "@/components/chart/PriceChart";
import { tokenDisplayName, encodePoolNameForUrl } from "@/lib/utils";
import type { Pool } from "@/lib/types";
import type { Candle } from "@/lib/types";

const INTERVALS = ["1m", "5m", "1h", "1d"] as const;
type Interval = (typeof INTERVALS)[number];

type ChartSlot = {
  pool: Pool;
  candles: Candle[];
  interval: Interval;
  loading: boolean;
};

function PoolSelector({
  pools,
  onSelect,
  selectedPoolNames,
}: {
  pools: Pool[];
  onSelect: (pool: Pool) => void;
  selectedPoolNames: Set<string>;
}) {
  const [search, setSearch] = useState("");
  const [open, setOpen] = useState(false);

  const filtered = pools.filter((p) => {
    if (selectedPoolNames.has(p.pool_name)) return false;
    const s = search.toLowerCase();
    if (!s) return true;
    return (
      p.token0.toLowerCase().includes(s) ||
      p.token1.toLowerCase().includes(s) ||
      tokenDisplayName(p.token0).toLowerCase().includes(s) ||
      tokenDisplayName(p.token1).toLowerCase().includes(s)
    );
  });

  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        className="flex items-center gap-1.5 rounded-md border border-border bg-card px-3 py-1.5 text-xs text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground"
      >
        <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
          <circle cx="11" cy="11" r="8" />
          <path d="M21 21l-4.35-4.35" />
        </svg>
        Add Pair (max 4)
      </button>
      {open && (
        <div className="absolute top-full left-0 z-50 mt-1 w-72 rounded-md border border-border bg-card shadow-lg">
          <div className="p-2">
            <input
              type="text"
              placeholder="Search pair..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="w-full rounded border border-border bg-background/60 px-2 py-1.5 text-xs placeholder:text-muted-foreground/60 focus:border-primary/50 focus:outline-none"
              autoFocus
            />
          </div>
          <div className="max-h-64 overflow-y-auto">
            {filtered.length === 0 ? (
              <p className="px-3 py-2 text-xs text-muted-foreground">No pairs found</p>
            ) : (
              filtered.slice(0, 30).map((pool) => (
                <button
                  key={pool.pool_name}
                  type="button"
                  onClick={() => {
                    onSelect(pool);
                    setOpen(false);
                    setSearch("");
                  }}
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs transition-colors hover:bg-primary/10"
                >
                  <span className="text-foreground font-medium">
                    {tokenDisplayName(pool.token0)}
                  </span>
                  <span className="text-muted-foreground/60">/</span>
                  <span className="text-foreground">
                    {tokenDisplayName(pool.token1)}
                  </span>
                  {pool.fee && (
                    <span className="ml-auto text-[10px] text-muted-foreground">
                      {(pool.fee / 10000).toFixed(pool.fee >= 10000 ? 0 : 2)}%
                    </span>
                  )}
                </button>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function ChartPanel({
  slot,
  onRemove,
  onIntervalChange,
}: {
  slot: ChartSlot;
  onRemove: () => void;
  onIntervalChange: (interval: Interval) => void;
}) {
  const sym0 = tokenDisplayName(slot.pool.token0);
  const sym1 = tokenDisplayName(slot.pool.token1);

  return (
    <div className="flex flex-col rounded-lg border border-border bg-card overflow-hidden">
      {/* Chart header */}
      <div className="flex items-center gap-2 border-b border-border px-3 py-1.5">
        <span className="text-xs font-bold text-foreground">{sym0}</span>
        <span className="text-xs text-muted-foreground/60">/</span>
        <span className="text-xs text-foreground">{sym1}</span>
        <span className="text-[10px] text-muted-foreground ml-1">
          {(slot.pool.fee / 10000).toFixed(slot.pool.fee >= 10000 ? 0 : 2)}%
        </span>

        {/* Interval selector */}
        <div className="ml-auto flex items-center gap-0.5">
          {INTERVALS.map((iv) => (
            <button
              key={iv}
              type="button"
              onClick={() => onIntervalChange(iv)}
              className={`rounded px-1.5 py-0.5 text-[10px] font-medium transition-colors ${
                slot.interval === iv
                  ? "bg-primary/15 text-primary"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              {iv}
            </button>
          ))}
        </div>

        {/* Remove button */}
        <button
          type="button"
          onClick={onRemove}
          className="ml-1 rounded p-0.5 text-muted-foreground/50 transition-colors hover:bg-destructive/10 hover:text-destructive"
          title="Remove chart"
        >
          <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M18 6L6 18M6 6l12 12" />
          </svg>
        </button>
      </div>

      {/* Chart area */}
      <div className="flex-1 min-h-0">
        {slot.loading ? (
          <div className="flex items-center justify-center h-full min-h-[440px] text-muted-foreground text-xs">
            Loading chart...
          </div>
        ) : (
          <PriceChart data={slot.candles} height={440} />
        )}
      </div>
    </div>
  );
}

// Default pairs defined by pool_name substring match for precision.
// Each entry has a unique snippet that appears in the desired pool_name.
const DEFAULT_PAIRS = [
  "GALA$Unit$none$none/Token$Unit$MOON$",                           // GALA / MoonLauncher
  "GALA$Unit$none$none/Token$Unit$BENE$",                           // GALA / Benefactor
  "GALA$Unit$none$none/Token$Unit$GDOG$",                           // GALA / GalaDog (GDOG)
  "GALA$Unit$none$none/GUSDT$Unit$none$none/10000",                 // GALA / GUSDT
];

function matchDefaultPool(pools: Pool[], snippet: string): Pool | undefined {
  const lower = snippet.toLowerCase();
  return pools.find((p) => p.pool_name.toLowerCase().includes(lower));
}

export function MultiChartClient() {
  const [pools, setPools] = useState<Pool[]>([]);
  const [slots, setSlots] = useState<ChartSlot[]>([]);
  const [loadingPools, setLoadingPools] = useState(true);
  const [defaultsLoaded, setDefaultsLoaded] = useState(false);

  // Fetch all pools for the selector
  useEffect(() => {
    fetch("/api/pools?limit=100")
      .then((r) => (r.ok ? r.json() : []))
      .then((data: Pool[]) => setPools(Array.isArray(data) ? data : []))
      .catch(() => {})
      .finally(() => setLoadingPools(false));
  }, []);

  // Auto-populate default pairs on first load
  useEffect(() => {
    if (defaultsLoaded || pools.length === 0 || slots.length > 0) return;
    setDefaultsLoaded(true);

    const matched: Pool[] = [];
    for (const snippet of DEFAULT_PAIRS) {
      const pool = matchDefaultPool(pools, snippet);
      if (pool && matched.length < 4) matched.push(pool);
    }
    if (matched.length === 0) return;

    // Create loading slots
    const initial: ChartSlot[] = matched.map((pool) => ({
      pool,
      candles: [],
      interval: "1h" as Interval,
      loading: true,
    }));
    setSlots(initial);

    // Fetch candles for each default slot
    Promise.allSettled(
      matched.map(async (pool) => {
        try {
          const res = await fetch(
            `/api/candles?pool=${encodeURIComponent(pool.pool_name)}&interval=1h&limit=200`
          );
          if (!res.ok) return { poolName: pool.pool_name, candles: [] as Candle[] };
          const data = await res.json();
          return { poolName: pool.pool_name, candles: Array.isArray(data) ? data : [] };
        } catch {
          return { poolName: pool.pool_name, candles: [] as Candle[] };
        }
      })
    ).then((results) => {
      const candleMap = new Map<string, Candle[]>();
      for (const r of results) {
        if (r.status === "fulfilled") {
          candleMap.set(r.value.poolName, r.value.candles);
        }
      }
      setSlots((prev) =>
        prev.map((s) => ({
          ...s,
          candles: candleMap.get(s.pool.pool_name) ?? [],
          loading: false,
        }))
      );
    });
  }, [pools, defaultsLoaded, slots.length]);

  // Fetch candles for a slot
  const fetchCandles = useCallback(async (pool: Pool, interval: Interval): Promise<Candle[]> => {
    try {
      const res = await fetch(
        `/api/candles?pool=${encodeURIComponent(pool.pool_name)}&interval=${interval}&limit=200`
      );
      if (!res.ok) return [];
      const data = await res.json();
      return Array.isArray(data) ? data : [];
    } catch {
      return [];
    }
  }, []);

  const addSlot = useCallback(
    async (pool: Pool) => {
      if (slots.length >= 4) return;
      const newSlot: ChartSlot = { pool, candles: [], interval: "1h", loading: true };
      setSlots((prev) => [...prev, newSlot]);

      const candles = await fetchCandles(pool, "1h");
      setSlots((prev) =>
        prev.map((s) =>
          s.pool.pool_name === pool.pool_name ? { ...s, candles, loading: false } : s
        )
      );
    },
    [slots.length, fetchCandles]
  );

  const removeSlot = useCallback((idx: number) => {
    setSlots((prev) => prev.filter((_, i) => i !== idx));
  }, []);

  const changeInterval = useCallback(
    async (idx: number, interval: Interval) => {
      setSlots((prev) =>
        prev.map((s, i) => (i === idx ? { ...s, interval, loading: true } : s))
      );
      const slot = slots[idx];
      if (!slot) return;
      const candles = await fetchCandles(slot.pool, interval);
      setSlots((prev) =>
        prev.map((s, i) => (i === idx ? { ...s, candles, loading: false } : s))
      );
    },
    [slots, fetchCandles]
  );

  const selectedPoolNames = new Set(slots.map((s) => s.pool.pool_name));

  // Grid class based on number of slots
  const gridClass =
    slots.length <= 1
      ? "grid-cols-1"
      : slots.length === 2
        ? "grid-cols-1 lg:grid-cols-2"
        : "grid-cols-1 lg:grid-cols-2";

  return (
    <div className="space-y-3">
      {/* ─── Toolbar ─── */}
      <div className="rounded-lg border border-border bg-card px-4 py-3">
        <div className="flex items-center gap-4 flex-wrap">
          <h1 className="text-sm font-bold text-foreground">Multi Chart View</h1>

          {/* Slot indicators */}
          <div className="flex items-center gap-1.5">
            {Array.from({ length: 4 }).map((_, i) => (
              <div
                key={i}
                className={`h-2 w-2 rounded-full transition-colors ${
                  i < slots.length ? "bg-primary" : "bg-white/10"
                }`}
                title={i < slots.length ? `Chart ${i + 1}` : `Slot ${i + 1} — empty`}
              />
            ))}
            <span className="text-[10px] text-muted-foreground ml-1">
              {slots.length}/4
            </span>
          </div>

          {/* Add pair button */}
          {!loadingPools && slots.length < 4 && (
            <PoolSelector
              pools={pools}
              onSelect={addSlot}
              selectedPoolNames={selectedPoolNames}
            />
          )}

          {slots.length >= 4 && (
            <span className="text-[10px] text-primary/70 font-medium">All slots filled — remove a chart to swap</span>
          )}

          {/* Premium note */}
          <span className="text-[10px] text-primary/60 border border-primary/20 rounded-full px-2.5 py-0.5">
            Up to 16 charts with trading indicators & tools for Premium users (coming soon)
          </span>
        </div>

        {/* Active chart tags */}
        {slots.length > 0 && (
          <div className="flex items-center gap-2 mt-2 pt-2 border-t border-border/50">
            <span className="text-[10px] text-muted-foreground/50 uppercase tracking-wider">Active:</span>
            {slots.map((slot, idx) => {
              const sym0 = tokenDisplayName(slot.pool.token0);
              const sym1 = tokenDisplayName(slot.pool.token1);
              return (
                <span
                  key={slot.pool.pool_name}
                  className="inline-flex items-center gap-1 text-[10px] bg-white/[0.04] border border-white/[0.06] rounded px-2 py-0.5"
                >
                  <span className="text-foreground font-medium">{sym0}/{sym1}</span>
                  <button
                    type="button"
                    onClick={() => removeSlot(idx)}
                    className="text-muted-foreground/40 hover:text-red-400 transition-colors ml-0.5"
                    title="Remove"
                  >
                    <svg className="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                      <path d="M18 6L6 18M6 6l12 12" />
                    </svg>
                  </button>
                </span>
              );
            })}
          </div>
        )}
      </div>

      {/* Empty state (only if no defaults matched) */}
      {slots.length === 0 && !loadingPools && defaultsLoaded && (
        <div className="flex flex-col items-center justify-center rounded-lg border border-dashed border-border bg-card/50 py-20 gap-3">
          <svg className="h-10 w-10 text-muted-foreground/30" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
            <rect x="2" y="2" width="9" height="9" rx="1" />
            <rect x="13" y="2" width="9" height="9" rx="1" />
            <rect x="2" y="13" width="9" height="9" rx="1" />
            <rect x="13" y="13" width="9" height="9" rx="1" />
          </svg>
          <p className="text-sm text-muted-foreground">
            Select up to 4 pairs to compare charts side by side
          </p>
          <PoolSelector
            pools={pools}
            onSelect={addSlot}
            selectedPoolNames={selectedPoolNames}
          />
        </div>
      )}

      {/* Loading state */}
      {loadingPools && slots.length === 0 && (
        <div className="flex items-center justify-center py-20 text-xs text-muted-foreground">
          Loading pools...
        </div>
      )}

      {/* Chart grid */}
      {slots.length > 0 && (
        <div className={`grid ${gridClass} gap-3`}>
          {slots.map((slot, idx) => (
            <ChartPanel
              key={slot.pool.pool_name}
              slot={slot}
              onRemove={() => removeSlot(idx)}
              onIntervalChange={(iv) => changeInterval(idx, iv)}
            />
          ))}
        </div>
      )}
    </div>
  );
}

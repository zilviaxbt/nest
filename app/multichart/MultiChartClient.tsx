"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { usePoolsData } from "@/lib/hooks/usePoolsData";
import {
  MultiChartCell,
  DEFAULT_MULTICHART_TOKENS,
  MIN_MULTICHART,
  MAX_MULTICHART,
  buildMultiChartSlots,
  type MultiChartSlot,
} from "@/components/mynest/MultiChartGrid";
import { tokensFromPools } from "@/components/mynest/WidgetTokenPicker";
import type { GridWidget, WidgetLayout } from "@/components/mynest/MyNestGrid";
import { multiChartPollScale } from "@/lib/multichart-poll";
import { PremiumGate } from "@/components/PremiumGate";
import { toFiniteNumber } from "@/lib/format";
import { tokenDisplayName } from "@/lib/utils";
import type { Pool } from "@/lib/types";

const MyNestGrid = dynamic(
  () => import("@/components/mynest/MyNestGrid").then((m) => m.MyNestGrid),
  {
    ssr: false,
    loading: () => (
      <div className="space-y-3">
        <div className="h-8 w-64 motion-safe:animate-pulse rounded bg-muted/30" />
        <div className="grid grid-cols-2 gap-3 md:grid-cols-2">
          {Array.from({ length: 4 }).map((_, i) => (
            <div key={i} className="h-[280px] motion-safe:animate-pulse rounded-md bg-muted/20" />
          ))}
        </div>
      </div>
    ),
  },
);

const COUNT_STORAGE_KEY = "nest-multichart-count";
const SLOTS_STORAGE_KEY = "nest-multichart-slots";
const SLOTS_STORAGE_KEY_V2 = "nest-multichart-slots-v2";
const LAYOUT_STORAGE_KEY = "multichart-layout-v1";
const PRESETS = [4, 6, 9, 12, 16] as const;

/** A desk slot: `pinned` means the user picked it explicitly, so auto-fill
 * never touches it. Unpinned slots track the current top tokens. */
type DeskSlot = MultiChartSlot & { pinned?: boolean };

/** Pair-quote assets that shouldn't count as a "top coin" for a chart lane. */
const QUOTE_SYMBOLS = new Set(["WETH", "ETH", "USDC", "USDT", "DAI", "WBTC"]);

function clampCount(n: number) {
  return Math.min(MAX_MULTICHART, Math.max(MIN_MULTICHART, Math.round(n)));
}

/** Top tokens right now: highest 24h-volume pools first, quote assets skipped. */
function topTokensFromPools(pools: Pool[]): MultiChartSlot[] {
  const sorted = [...pools].sort(
    (a, b) =>
      (toFiniteNumber(b.volume_24h_usd) ?? 0) -
      (toFiniteNumber(a.volume_24h_usd) ?? 0),
  );
  const out: MultiChartSlot[] = [];
  const seen = new Set<string>();
  for (const p of sorted) {
    const sides = [
      { id: p.token0_asset_id, sym: tokenDisplayName(p.token0) },
      { id: p.token1_asset_id, sym: tokenDisplayName(p.token1) },
    ];
    for (const s of sides) {
      if (!s.id || !s.sym) continue;
      if (QUOTE_SYMBOLS.has(s.sym.toUpperCase())) continue;
      const key = s.id.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ symbol: s.sym, assetId: s.id });
      if (out.length >= MAX_MULTICHART) return out;
    }
  }
  return out;
}

/** Equal-tile default layout on the 12-col My Nest grid for N charts. */
function layoutForCount(count: number): WidgetLayout[] {
  const n = clampCount(count);
  const cols = n <= 4 ? 2 : n <= 9 ? 3 : 4;
  const colW = 12 / cols;
  const rowH = cols === 2 ? 14 : cols === 3 ? 10 : 8;

  return Array.from({ length: n }, (_, i) => ({
    i: `chart-${i}`,
    x: (i % cols) * colW,
    y: Math.floor(i / cols) * rowH,
    w: colW,
    h: rowH,
    minW: 3,
    minH: 8,
  }));
}

/**
 * Standalone multi-chart desk: each chart is a My Nest–style draggable tile.
 * Count (4–16), slot picks, and tile layout persist locally.
 */
export function MultiChartClient() {
  const { pools } = usePoolsData(100);
  const [count, setCount] = useState(MIN_MULTICHART);
  const [slots, setSlots] = useState<DeskSlot[]>(() =>
    buildMultiChartSlots(DEFAULT_MULTICHART_TOKENS)
  );
  const [hydrated, setHydrated] = useState(false);
  const [slotsReady, setSlotsReady] = useState(false);
  const autoFilledRef = useRef(false);

  useEffect(() => {
    try {
      const rawCount = window.localStorage.getItem(COUNT_STORAGE_KEY);
      if (rawCount) setCount(clampCount(Number(rawCount)));

      const rawV2 = window.localStorage.getItem(SLOTS_STORAGE_KEY_V2);
      if (rawV2) {
        const parsed = JSON.parse(rawV2) as DeskSlot[];
        if (Array.isArray(parsed) && parsed.length > 0) {
          setSlots((prev) => {
            const next = [...prev];
            for (let i = 0; i < Math.min(parsed.length, MAX_MULTICHART); i++) {
              const p = parsed[i];
              if (p && typeof p.assetId === "string") {
                next[i] = {
                  symbol: typeof p.symbol === "string" ? p.symbol : "",
                  assetId: p.assetId,
                  pinned: p.pinned === true,
                };
              }
            }
            return next;
          });
        }
      } else {
        // Legacy slots: only picks that differ from the old static defaults
        // count as explicit; untouched defaults get upgraded to live top
        // tokens by the auto-fill below.
        const rawSlots = window.localStorage.getItem(SLOTS_STORAGE_KEY);
        if (rawSlots) {
          const parsed = JSON.parse(rawSlots) as MultiChartSlot[];
          if (Array.isArray(parsed) && parsed.length > 0) {
            setSlots((prev) => {
              const next = [...prev];
              for (let i = 0; i < Math.min(parsed.length, MAX_MULTICHART); i++) {
                const p = parsed[i];
                if (!p || typeof p.assetId !== "string" || !p.assetId) continue;
                const legacyDefault = DEFAULT_MULTICHART_TOKENS[i];
                const isUntouchedDefault =
                  legacyDefault != null &&
                  (p.symbol ?? "").toUpperCase() ===
                    legacyDefault.symbol.toUpperCase();
                next[i] = {
                  symbol: typeof p.symbol === "string" ? p.symbol : "",
                  assetId: p.assetId,
                  pinned: !isUntouchedDefault,
                };
              }
              return next;
            });
          }
        }
      }
    } catch {
      /* ignore */
    }
    setSlotsReady(true);
    setHydrated(true);
  }, []);

  // Auto-fill: once per visit, point every unpinned slot at the top tokens
  // right now (by 24h volume), skipping tokens already pinned elsewhere.
  useEffect(() => {
    if (!slotsReady || autoFilledRef.current) return;
    const top = topTokensFromPools(pools);
    if (top.length === 0) return;
    autoFilledRef.current = true;

    setSlots((prev) => {
      const pinnedIds = new Set(
        prev
          .filter((s) => s.pinned && s.assetId)
          .map((s) => s.assetId.toLowerCase()),
      );
      const queue = top.filter((t) => !pinnedIds.has(t.assetId.toLowerCase()));
      let qi = 0;
      return prev.map((s) => {
        if (s.pinned && s.assetId) return s;
        const t = queue[qi++];
        return t ? { ...t, pinned: false } : s;
      });
    });
  }, [pools, slotsReady]);

  // Resolve symbol-only pinned slots once the pools feed is available.
  useEffect(() => {
    const bySymbol = new Map<string, string>();
    for (const t of tokensFromPools(pools)) {
      const k = t.symbol.toUpperCase();
      if (!bySymbol.has(k)) bySymbol.set(k, t.assetId);
    }
    if (bySymbol.size === 0) return;

    setSlots((prev) => {
      let changed = false;
      const next = prev.map((s) => {
        if (s.assetId || !s.symbol) return s;
        const id = bySymbol.get(s.symbol.toUpperCase());
        if (!id) return s;
        changed = true;
        return { ...s, assetId: id };
      });
      return changed ? next : prev;
    });
  }, [pools]);

  useEffect(() => {
    if (!slotsReady) return;
    try {
      window.localStorage.setItem(SLOTS_STORAGE_KEY_V2, JSON.stringify(slots));
    } catch {
      /* ignore */
    }
  }, [slots, slotsReady]);

  const updateCount = useCallback((next: number) => {
    const n = clampCount(next);
    setCount(n);
    try {
      window.localStorage.setItem(COUNT_STORAGE_KEY, String(n));
    } catch {
      /* ignore */
    }
  }, []);

  const updateSlot = useCallback((index: number, next: MultiChartSlot) => {
    setSlots((prev) => {
      const copy = [...prev];
      copy[index] = { ...next, pinned: true };
      return copy;
    });
  }, []);

  const defaultLayout = useMemo(() => layoutForCount(count), [count]);

  // Slow every tile's pollers as the desk grows past 9 lanes; offscreen tiles
  // additionally pause entirely (each cell watches its own viewport).
  const pollScale = multiChartPollScale(count);

  const widgets: GridWidget[] = useMemo(
    () =>
      Array.from({ length: count }, (_, i) => {
        const slot = slots[i] ?? { symbol: "", assetId: "" };
        return {
          id: `chart-${i}`,
          node: (
            <MultiChartCell
              pools={pools}
              assetId={slot.assetId}
              fallbackSymbol={slot.symbol}
              index={i}
              variant="desk"
              pollScale={pollScale}
              onChange={(next) => updateSlot(i, next)}
            />
          ),
        };
      }),
    [count, slots, pools, updateSlot, pollScale]
  );

  const countToolbar = (
    <div className="flex flex-wrap items-center gap-2">
      <div
        className="flex items-center gap-0.5 rounded-md border border-border/60 bg-muted/30 p-0.5"
        role="group"
        aria-label="Chart layout presets"
      >
        {PRESETS.map((n) => (
          <button
            key={n}
            type="button"
            onClick={() => updateCount(n)}
            className={`rgl-no-drag min-w-[2rem] rounded px-2 py-1 font-mono text-[11px] font-semibold tabular-nums transition-colors ${
              count === n
                ? "bg-primary text-primary-foreground"
                : "text-muted-foreground hover:bg-muted/60 hover:text-foreground"
            }`}
            title={`${n} charts`}
          >
            {n}
          </button>
        ))}
      </div>

      <div className="flex items-center gap-1 rounded-md border border-border/60 bg-muted/30 p-0.5">
        <button
          type="button"
          onClick={() => updateCount(count - 1)}
          disabled={count <= MIN_MULTICHART}
          className="rgl-no-drag flex h-7 w-7 items-center justify-center rounded font-mono text-sm text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground disabled:opacity-30"
          aria-label="Fewer charts"
        >
          −
        </button>
        <label className="sr-only" htmlFor="multichart-count">
          Chart count
        </label>
        <input
          id="multichart-count"
          type="range"
          min={MIN_MULTICHART}
          max={MAX_MULTICHART}
          value={count}
          onChange={(e) => updateCount(Number(e.target.value))}
          className="rgl-no-drag mx-1 h-1 w-20 cursor-pointer accent-[hsl(var(--primary))] sm:w-28"
        />
        <button
          type="button"
          onClick={() => updateCount(count + 1)}
          disabled={count >= MAX_MULTICHART}
          className="rgl-no-drag flex h-7 w-7 items-center justify-center rounded font-mono text-sm text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground disabled:opacity-30"
          aria-label="More charts"
        >
          +
        </button>
        <span className="min-w-[2.25rem] pr-1.5 text-center font-mono text-[11px] tabular-nums text-foreground">
          {count}
        </span>
      </div>
    </div>
  );

  return (
    <div className="relative flex min-h-[600px] flex-col gap-3">
      {/* Atmosphere — subtle chain grid, theme-safe */}
      <div
        aria-hidden
        className="pointer-events-none absolute inset-0 -z-10 opacity-[0.35]"
        style={{
          backgroundImage: `
            radial-gradient(ellipse 80% 50% at 50% -10%, hsl(var(--primary) / 0.12), transparent 55%),
            linear-gradient(hsl(var(--border) / 0.35) 1px, transparent 1px),
            linear-gradient(90deg, hsl(var(--border) / 0.35) 1px, transparent 1px)
          `,
          backgroundSize: "100% 100%, 56px 28px, 56px 28px",
          maskImage: "linear-gradient(to bottom, black 0%, black 40%, transparent 85%)",
        }}
      />

      <PremiumGate
        featureName="Multi Chart"
        description="Multi Chart is a premium tool for viewing multiple Robinhood Chain DEX charts side by side in real time."
      />

      {/* Slim desk branding strip */}
      <div className="relative flex shrink-0 flex-wrap items-center gap-3 rounded-md border border-border/70 bg-card/50 px-3 py-2 shadow-[inset_0_1px_0_0_hsl(var(--primary)/0.1)] backdrop-blur-sm">
        <div
          aria-hidden
          className="pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-primary/55 to-transparent"
        />
        <div className="flex items-center gap-2.5">
          <div className="relative flex h-8 w-8 items-center justify-center rounded-md border border-primary/25 bg-primary/10 text-primary">
            <svg
              className="h-3.5 w-3.5"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.75"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <rect x="2" y="2" width="9" height="9" rx="1" />
              <rect x="13" y="2" width="9" height="9" rx="1" />
              <rect x="2" y="13" width="9" height="9" rx="1" />
              <rect x="13" y="13" width="9" height="9" rx="1" />
            </svg>
            <span className="absolute -right-0.5 -top-0.5 h-1.5 w-1.5 rounded-sm bg-primary" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <span className="text-sm font-bold tracking-tight text-foreground">Multi Chart</span>
              <span className="hidden font-mono text-[9px] tracking-[0.18em] text-muted-foreground/50 sm:inline">
                DESK
              </span>
            </div>
            <p className="font-mono text-[10px] text-muted-foreground/55">
              {hydrated ? `${count} lanes` : "—"} · RH chain · modular tiles
            </p>
          </div>
        </div>
      </div>

      {hydrated ? (
        <MyNestGrid
          widgets={widgets}
          defaultLayout={defaultLayout}
          storageKey={LAYOUT_STORAGE_KEY}
          toolbar={countToolbar}
          subtitle="Unlock layout to drag and resize chart tiles — like My Nest"
        />
      ) : (
        <div className="space-y-3">
          <div className="h-8 w-64 motion-safe:animate-pulse rounded bg-muted/30" />
          <div className="grid grid-cols-2 gap-3">
            {Array.from({ length: 4 }).map((_, i) => (
              <div key={i} className="h-[280px] motion-safe:animate-pulse rounded-md bg-muted/20" />
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

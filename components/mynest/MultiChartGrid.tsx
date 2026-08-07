"use client";

import { useEffect, useMemo, useState } from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import type { Pool } from "@/lib/types";
import { useInView } from "@/lib/hooks/useInView";
import { multiChartPollScale } from "@/lib/multichart-poll";
import { WidgetTokenPicker, tokensFromPools, type WidgetTokenOption } from "./WidgetTokenPicker";
import { useResolvedPool } from "./useResolvedPool";

const PairDetailClient = dynamic(
  () =>
    import("@/app/pair/[pairAddress]/PairDetailClient").then((m) => m.PairDetailClient),
  {
    ssr: false,
    loading: () => <div className="h-full min-h-[160px] motion-safe:animate-pulse rounded-md bg-muted/30" />,
  },
);

export const MIN_MULTICHART = 4;
export const MAX_MULTICHART = 16;

export interface DefaultChartToken {
  symbol: string;
  /** Known asset id; when omitted it's resolved from the pools feed by symbol. */
  assetId?: string;
}

export type MultiChartSlot = {
  symbol: string;
  assetId: string;
};

/**
 * Seed tokens for the multi-chart view (My Nest chart widget + /multichart).
 * Extra slots beyond this list start empty so the user can pick.
 */
export const DEFAULT_MULTICHART_TOKENS: DefaultChartToken[] = [
  { symbol: "HOODRAT", assetId: "0x8e62f281f282686fca6dcb39288069a93fc23f1c" },
  { symbol: "CASHCAT" },
  { symbol: "JUGGERNAUT" },
  { symbol: "ARROW" },
];

export function buildMultiChartSlots(defaults: DefaultChartToken[]): MultiChartSlot[] {
  const slots: MultiChartSlot[] = defaults.map((d) => ({
    symbol: d.symbol,
    assetId: d.assetId ?? "",
  }));
  while (slots.length < MAX_MULTICHART) {
    slots.push({ symbol: "", assetId: "" });
  }
  return slots;
}

function gridColClass(count: number): string {
  const cols = Math.ceil(Math.sqrt(Math.min(MAX_MULTICHART, Math.max(MIN_MULTICHART, count))));
  if (cols <= 2) return "md:grid-cols-2";
  if (cols === 3) return "md:grid-cols-3";
  return "md:grid-cols-4";
}

/**
 * Single chart lane: token picker + embedded pair detail. Used by the CSS
 * MultiChartGrid (My Nest) and by modular RGL tiles on /multichart.
 */
export function MultiChartCell({
  pools,
  assetId,
  fallbackSymbol,
  index,
  variant = "default",
  pollScale = 1,
  onChange,
  className = "",
}: {
  pools: Pool[];
  assetId: string;
  fallbackSymbol: string;
  index: number;
  variant?: "default" | "desk";
  /** Live-refresh interval multiplier from the grid size (see multiChartPollScale). */
  pollScale?: number;
  onChange: (next: MultiChartSlot) => void;
  className?: string;
}) {
  const [picked, setPicked] = useState<WidgetTokenOption | null>(null);
  const { resolved, loading, error } = useResolvedPool(assetId || null);
  // Pause this tile's pollers while it's scrolled offscreen — usePoll only
  // pauses on tab-hidden, so a 16-tile desk would otherwise poll at full tilt.
  const { ref: viewRef, inView } = useInView<HTMLDivElement>("120px 0px");

  const currentSymbol =
    resolved?.token.asset_type ?? picked?.symbol ?? (fallbackSymbol || "—");
  const currentImage = resolved?.token.asset_image ?? picked?.image ?? null;
  const desk = variant === "desk";

  return (
    <div
      ref={viewRef}
      className={
        (desk
          ? "group relative flex h-full min-h-0 min-w-0 flex-col overflow-hidden rounded-md border border-border/70 bg-card/40 shadow-[inset_0_1px_0_0_hsl(var(--primary)/0.08)] backdrop-blur-[2px] transition-[border-color,box-shadow] hover:border-primary/35 hover:shadow-[inset_0_1px_0_0_hsl(var(--primary)/0.16),0_0_0_1px_hsl(var(--primary)/0.08)]"
          : "flex h-full min-h-0 min-w-0 flex-col overflow-hidden rounded-2xl border border-border/60 bg-background/30 p-2") +
        (className ? ` ${className}` : "")
      }
    >
      {desk ? (
        <div
          aria-hidden
          className="pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-primary/50 to-transparent opacity-70"
        />
      ) : null}

      <div
        className={`flex shrink-0 items-center justify-between gap-2 ${
          desk ? "border-b border-border/50 bg-muted/20 px-2 py-1.5" : "mb-1.5 px-0"
        }`}
      >
        <div className="flex min-w-0 items-center gap-2">
          {desk ? (
            <span className="font-mono text-[9px] tabular-nums tracking-wider text-muted-foreground/45">
              {String(index + 1).padStart(2, "0")}
            </span>
          ) : null}
          <WidgetTokenPicker
            pools={pools}
            value={assetId}
            currentSymbol={currentSymbol || "Select"}
            currentImage={currentImage}
            onSelect={(t) => {
              setPicked(t);
              onChange({ symbol: t.symbol, assetId: t.assetId });
            }}
          />
        </div>
        {resolved ? (
          <Link
            href={`/pair/${resolved.poolAddress}`}
            className={
              desk
                ? "rgl-no-drag shrink-0 font-mono text-[10px] tracking-wide text-muted-foreground/70 transition-colors hover:text-primary"
                : "rgl-no-drag shrink-0 rounded-full px-2 py-1 text-[11px] font-medium text-muted-foreground transition-colors hover:text-primary"
            }
            title="View full chart"
          >
            {desk ? "OPEN ↗" : "Full ↗"}
          </Link>
        ) : null}
      </div>

      <div className={`min-h-0 flex-1 overflow-hidden ${desk ? "p-1.5" : ""}`}>
        {assetId && loading && !resolved ? (
          <div className="h-full motion-safe:animate-pulse rounded-md bg-muted/20" />
        ) : resolved ? (
          <PairDetailClient
            key={resolved.poolAddress}
            pool={resolved.pool}
            poolAddress={resolved.poolAddress}
            embedded
            compact
            stacked
            overviewCollapsible
            live={inView}
            pollScale={pollScale}
            holdersTokenAddress={resolved.token.asset_id}
            baseTokenInfo={{
              assetId: resolved.token.asset_address ?? resolved.token.asset_id,
              supply: resolved.token.supply ?? null,
              decimals: 18,
              holders: null,
            }}
          />
        ) : (
          <div className="flex h-full flex-col items-center justify-center gap-1 px-3 text-center">
            <p className={`text-xs font-medium text-foreground ${desk ? "font-mono tracking-wide" : ""}`}>
              {error ?? (desk ? "EMPTY SLOT" : "Pick a token")}
            </p>
            <p className="text-[11px] text-muted-foreground/70">
              {desk ? "Assign a pooled token to this lane." : "Use the selector above."}
            </p>
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * CSS grid of independent chart panels for My Nest's Chart widget multi view.
 * Slot selections stay mounted up to MAX so changing visible count doesn't wipe picks.
 */
export function MultiChartGrid({
  pools,
  defaults,
  count,
  variant = "default",
  storageKey,
}: {
  pools: Pool[];
  defaults: DefaultChartToken[];
  /** Visible chart count (clamped 4–16). Defaults to `defaults.length` (min 4). */
  count?: number;
  variant?: "default" | "desk";
  /** When set, persist slot picks under this localStorage key. */
  storageKey?: string;
}) {
  const visible = Math.min(
    MAX_MULTICHART,
    Math.max(MIN_MULTICHART, count ?? Math.max(MIN_MULTICHART, defaults.length)),
  );

  const [slots, setSlots] = useState<MultiChartSlot[]>(() => buildMultiChartSlots(defaults));
  const [storageReady, setStorageReady] = useState(!storageKey);

  // Hydrate persisted slot picks after mount (avoids SSR mismatch).
  useEffect(() => {
    if (!storageKey) return;
    try {
      const raw = window.localStorage.getItem(storageKey);
      if (raw) {
        const parsed = JSON.parse(raw) as MultiChartSlot[];
        if (Array.isArray(parsed) && parsed.length > 0) {
          setSlots((prev) => {
            const next = [...prev];
            for (let i = 0; i < Math.min(parsed.length, MAX_MULTICHART); i++) {
              const p = parsed[i];
              if (p && typeof p.assetId === "string" && p.assetId) {
                next[i] = {
                  symbol: typeof p.symbol === "string" ? p.symbol : "",
                  assetId: p.assetId,
                };
              }
            }
            return next;
          });
        }
      }
    } catch {
      /* ignore corrupt storage */
    }
    setStorageReady(true);
  }, [storageKey]);

  // Resolve symbol-only defaults once the pools feed is available.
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
    if (!storageKey || !storageReady || typeof window === "undefined") return;
    try {
      window.localStorage.setItem(storageKey, JSON.stringify(slots));
    } catch {
      /* quota / private mode */
    }
  }, [slots, storageKey, storageReady]);

  const colClass = useMemo(() => gridColClass(visible), [visible]);
  const pollScale = multiChartPollScale(visible);

  return (
    <div className={`grid h-full min-h-0 grid-cols-1 gap-2 ${colClass}`}>
      {slots.slice(0, visible).map((slot, i) => (
        <MultiChartCell
          key={`slot-${i}`}
          pools={pools}
          assetId={slot.assetId}
          fallbackSymbol={slot.symbol}
          index={i}
          variant={variant}
          pollScale={pollScale}
          onChange={(next) => {
            setSlots((prev) => {
              const copy = [...prev];
              copy[i] = next;
              return copy;
            });
          }}
        />
      ))}
    </div>
  );
}

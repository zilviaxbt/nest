"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { encodePoolNameForUrl, tokenDisplayName } from "@/lib/utils";
import { EM_DASH, formatUsdCompact, toFiniteNumber } from "@/lib/format";
import { formatDelta } from "@/lib/market-format";
import { useTokenImages } from "@/lib/token-image-cache";
import { usePriceChanges } from "@/lib/price-change-cache";
import { usePoolsData } from "@/lib/hooks/usePoolsData";
import { useLiveTrades, liveTradeKey, type LiveTrade } from "@/lib/hooks/useLiveTrades";
import { traderWallet } from "@/lib/trade-display";
import { TRENDING_TOKENS } from "@/lib/trending";
import type { Pool } from "@/lib/types";
import { TapeBlock, type TapePrint } from "./TapeBlock";
import { TapeTelemetry } from "./TapeTelemetry";

/**
 * THE TAPE v1 — the honest ticker-tape (docs/AURORA.md → "New features" P0
 * Tape item, "Data-viz rules" → THE TAPE, "Motion table" → The Tape marquee).
 *
 * Prints come from the shared live-trades feed; before the first trades land
 * the strip falls back to trending blocks built from the shared pools feed
 * (curated list when set, else top volume — the old banner's contract).
 * Block WIDTH is the trade's size — sqrt(usd) mapped to 72–200px, capped so
 * whales cannot starve the strip; $50k+ prints carry the token's clamped
 * accent as their heat edge; dust prints are narrow and muted; one wallet
 * occupies at most 2 of any 10 consecutive blocks (whale dedupe).
 *
 * Motion: 25s linear marquee (information-bearing — the only sanctioned
 * infinite motion class), hover pauses (globals.css `.animate-marquee`);
 * reduced motion renders a static strip of the last 8 prints plus a mono
 * "paused" chip. The marquee is aria-hidden with an sr-only summary.
 *
 * Placement (Wave 5 — the shell owns this): the spec's full-bleed h-8 rail
 * ABOVE the header, mounted by AppShell on MARKETS + INTEL routes only
 * (lib/nav-zones); hidden on mobile portrait via the max-sm:portrait
 * variant — the palette and bottom bar carry mobile discovery.
 *
 * Hydration safety (the shell contract this file has always carried): both
 * shared caches are empty during SSR and the first client render — the
 * server deterministically renders the em-dash placeholder branch and the
 * client hydrates it identically; real data arrives via effects.
 */

/* Width law: sqrt(usd) → 72–200px. The cap prevents whale starvation. */
const TAPE_W_MIN = 72;
const TAPE_W_MAX = 200;
/** $50k+ — hits the width cap and earns the token-accent heat edge. */
const WHALE_MIN_USD = 50_000;
/** Below this a print is dust: narrow (min width) and muted. */
const DUST_MAX_USD = 100;
/** Whale dedupe window: one wallet ≤ 2 of any 10 consecutive blocks. */
const WALLET_WINDOW = 10;
const WALLET_MAX_PER_WINDOW = 2;
/** Blocks on the strip (each render 3× for the seamless -33.333% loop). */
const MAX_PRINTS = 20;
/** Reduced motion: static last-8 prints. */
const STATIC_PRINTS = 8;

function tapeWidth(usd: number | null): number {
  if (usd == null || usd <= 0) return TAPE_W_MIN;
  const ratio = Math.min(1, Math.sqrt(usd) / Math.sqrt(WHALE_MIN_USD));
  return Math.round(TAPE_W_MIN + ratio * (TAPE_W_MAX - TAPE_W_MIN));
}

/** Trade prints, newest first, whale-deduped, width-weighted. */
function buildTradePrints(trades: LiveTrade[]): TapePrint[] {
  const prints: TapePrint[] = [];
  const wallets: string[] = []; // parallel to accepted prints, "" when unknown

  for (const t of trades) {
    if (prints.length >= MAX_PRINTS) break;

    const poolName = typeof t._pool_name === "string" ? t._pool_name : null;
    if (!poolName) continue;
    const symbol =
      (typeof t._pool_token0_display === "string" && t._pool_token0_display) ||
      tokenDisplayName(t.swap_token_0_name ?? null);
    if (!symbol || symbol === EM_DASH) continue;

    // Per-window dedupe: one wallet's prints occupy ≤2 of any 10 consecutive
    // blocks, so a single whale cannot own the strip.
    const wallet = traderWallet(t).toLowerCase();
    if (wallet) {
      let seen = 0;
      for (const w of wallets.slice(-(WALLET_WINDOW - 1))) {
        if (w === wallet) seen += 1;
      }
      if (seen >= WALLET_MAX_PER_WINDOW) continue;
    }
    wallets.push(wallet);

    const usd = toFiniteNumber(t.usd_volume);
    prints.push({
      key: liveTradeKey(t),
      symbol,
      assetId: (t.swap_token_0_asset_id as string | null) ?? null,
      imageUrl: (t.swap_token_0_image as string | null) ?? null,
      href: `/pair/${encodePoolNameForUrl(poolName)}`,
      usdText: formatUsdCompact(usd),
      delta: null, // gap-filled from the shared price-change cache
      widthPx: tapeWidth(usd),
      whale: usd != null && usd >= WHALE_MIN_USD,
      dust: usd == null || usd < DUST_MAX_USD,
    });
  }
  return prints;
}

/**
 * Trending fallback (pre-trades): curated list when set, else top pools by
 * 24h volume. Width is weighted by volume, normalized within the strip.
 */
function buildTrendingPrints(pools: Pool[]): TapePrint[] {
  type Seed = {
    symbol: string;
    imageUrl: string | null;
    href: string;
    assetId: string | null;
    vol: number | null;
    delta: number | null;
  };

  let seeds: Seed[];
  if (TRENDING_TOKENS.length > 0) {
    seeds = TRENDING_TOKENS.map((t) => {
      const match = pools.find(
        (p) =>
          p.pool_name.includes(t.collection) ||
          p.token0_asset_id?.toLowerCase() === t.collection.toLowerCase() ||
          p.token0.toUpperCase() === t.symbol.replace(/^\$/, "").toUpperCase()
      );
      return {
        symbol: t.symbol,
        imageUrl: match?.token0_image ?? null,
        href: match
          ? `/pair/${encodePoolNameForUrl(match.pool_name)}`
          : `/search?q=${encodeURIComponent(t.name)}`,
        assetId: match?.token0_asset_id ?? null,
        vol: toFiniteNumber(match?.volume_24h_usd),
        delta: null,
      };
    });
  } else {
    seeds = [...pools]
      .sort(
        (a, b) =>
          (toFiniteNumber(b.volume_24h_usd) ?? 0) -
          (toFiniteNumber(a.volume_24h_usd) ?? 0)
      )
      .slice(0, 10)
      .map((p) => ({
        symbol: `$${p.token0}`,
        imageUrl: p.token0_image ?? null,
        href: `/pair/${encodePoolNameForUrl(p.pool_name)}`,
        assetId: p.token0_asset_id ?? null,
        vol: toFiniteNumber(p.volume_24h_usd),
        delta:
          (p as Pool & { price_change_24h?: number | null }).price_change_24h ?? null,
      }));
  }

  const maxVol = seeds.reduce((m, s) => Math.max(m, s.vol ?? 0), 0);
  return seeds.map((s, idx) => ({
    key: `trend-${s.symbol}-${idx}`,
    symbol: s.symbol,
    assetId: s.assetId,
    imageUrl: s.imageUrl,
    href: s.href,
    usdText: formatUsdCompact(s.vol),
    delta: s.delta,
    widthPx:
      maxVol > 0 && s.vol != null && s.vol > 0
        ? Math.round(
            TAPE_W_MIN + Math.sqrt(s.vol / maxVol) * (TAPE_W_MAX - TAPE_W_MIN)
          )
        : TAPE_W_MIN,
    whale: false,
    dust: false,
  }));
}

/** Post-hydration media-query read — false on the server and first render. */
function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const onChange = () => setReduced(mq.matches);
    onChange();
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);
  return reduced;
}

export function TrendingBanner() {
  const trades = useLiveTrades();
  const { pools } = usePoolsData(100);
  const reduced = usePrefersReducedMotion();

  const tradePrints = useMemo(() => buildTradePrints(trades), [trades]);
  const trendingPrints = useMemo(() => buildTrendingPrints(pools), [pools]);

  const mode: "trades" | "trending" | "empty" =
    tradePrints.length > 0 ? "trades" : trendingPrints.length > 0 ? "trending" : "empty";
  const base = mode === "trades" ? tradePrints : trendingPrints;

  // Gap-fill logos and 24h deltas from the shared enrichment caches.
  const missingImageIds = useMemo(
    () => base.filter((p) => p.assetId && !p.imageUrl).map((p) => p.assetId as string),
    [base]
  );
  const images = useTokenImages(missingImageIds);

  const missingDeltaIds = useMemo(
    () => base.filter((p) => p.assetId && p.delta == null).map((p) => p.assetId as string),
    [base]
  );
  const priceChanges = usePriceChanges(missingDeltaIds);

  const prints = useMemo<TapePrint[]>(
    () =>
      base.map((p) => ({
        ...p,
        imageUrl:
          p.imageUrl || (p.assetId ? images[p.assetId]?.image ?? null : null),
        delta:
          p.delta ??
          (p.assetId != null
            ? priceChanges[p.assetId] ?? priceChanges[p.assetId.toLowerCase()] ?? null
            : null),
      })),
    [base, images, priceChanges]
  );

  // End-cap telemetry — real feed data only (block height + newest print).
  const { blockHeight, lastPrintMs } = useMemo(() => {
    let block: number | null = null;
    let last: number | null = null;
    for (const t of trades) {
      if (typeof t.block_number === "number") {
        block = block == null ? t.block_number : Math.max(block, t.block_number);
      }
      const ms = t.created_at ? new Date(t.created_at).getTime() : NaN;
      if (Number.isFinite(ms)) last = last == null ? ms : Math.max(last, ms);
    }
    return { blockHeight: block, lastPrintMs: last };
  }, [trades]);

  const hasPrints = prints.length > 0;
  const shown = reduced ? prints.slice(0, STATIC_PRINTS) : prints;
  // Three identical copies make the -33.333% marquee loop seamless.
  const looped = hasPrints && !reduced ? [...shown, ...shown, ...shown] : shown;

  const summary = useMemo(() => {
    if (!hasPrints) return "Market tape: waiting for prints.";
    const head = mode === "trades" ? "Live trade tape" : "Trending tape";
    const items = prints.slice(0, STATIC_PRINTS).map((p) => {
      const d = formatDelta(p.delta);
      return `${p.symbol} ${p.usdText}${d !== EM_DASH ? ` ${d}` : ""}`;
    });
    return `${head}: ${items.join(", ")}.`;
  }, [prints, hasPrints, mode]);

  const capHref = mode === "trades" ? "/live-feed" : "/trending";
  const capLabel = mode === "trending" ? "Trending" : "Tape";

  return (
    <div className="relative overflow-hidden border-b border-border/60 bg-sidebar max-sm:portrait:hidden">
      <p className="sr-only">{summary}</p>

      <div className="flex h-8 items-center gap-2 px-3">
        <Link
          href={capHref}
          className="group shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
        >
          <span className="font-mono text-[10px] font-bold uppercase tracking-widest text-primary transition-colors group-hover:text-primary/80">
            {capLabel}
          </span>
        </Link>

        <div aria-hidden className="h-3.5 w-px shrink-0 bg-border/40" />

        {/* The marquee carries market data only; screen readers get the
            summary above, so the moving strip is hidden from the tree and
            its links leave the tab order (tabIndex -1 in TapeBlock). */}
        <div
          aria-hidden
          className={`flex-1 overflow-hidden ${hasPrints && !reduced ? "mask-marquee" : ""}`}
        >
          <div
            className={`flex items-center gap-1.5 ${
              hasPrints && !reduced ? "animate-marquee" : ""
            }`}
          >
            {!hasPrints
              ? // Deterministic placeholder branch (SSR + first client render):
                // em-dash blocks, never skeleton pulse, no motion.
                Array.from({ length: 10 }).map((_, i) => (
                  <span
                    key={`empty-${i}`}
                    className="flex h-6 w-[72px] shrink-0 items-center gap-1.5 rounded border border-dashed border-border/40 bg-card/40 px-2"
                  >
                    <span className="h-4 w-4 shrink-0 rounded-full bg-muted/60" />
                    <span className="num text-[10px] text-muted-foreground/40">
                      {EM_DASH}
                    </span>
                  </span>
                ))
              : looped.map((print, i) => (
                  <TapeBlock key={`${print.key}-${i}`} print={print} />
                ))}
            {reduced && hasPrints && (
              <span className="flex h-5 shrink-0 items-center rounded border border-border/60 px-1.5 font-mono text-[9px] uppercase tracking-[0.1em] text-muted-foreground">
                paused
              </span>
            )}
          </div>
        </div>

        <TapeTelemetry blockHeight={blockHeight} lastPrintMs={lastPrintMs} />

        {/* DEX Boost CTA — the gradient identity is sanctioned (marketing),
            restyled to grammar: token stops (heat → gold), tokenized ink,
            sentence case (uppercase never on buttons), focus ring. h-6, so
            it sits inside the spec's h-8 rail like every other block. */}
        <Link
          href="/dex-boost"
          className="flex h-6 shrink-0 items-center gap-1.5 rounded bg-gradient-to-r from-heat to-gold px-3 text-[10px] font-semibold text-background transition-[filter] duration-150 hover:brightness-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-2 focus-visible:ring-offset-background"
        >
          <svg className="h-3.5 w-3.5 shrink-0" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
            <path d="M12 23c-4.97 0-9-3.58-9-8 0-3.07 2.1-6.13 4.5-8.25.34-.3.87-.05.87.41 0 1.58.89 3.07 2.13 3.84.2.12.45-.05.4-.28-.27-1.12-.2-2.36.3-3.72C12.07 4.63 14.2 2.44 16 1c.3-.24.74-.02.72.36-.1 1.88.42 3.72 1.53 5.14C19.88 8.56 21 10.86 21 13.5c0 5.28-4.03 9.5-9 9.5z" />
          </svg>
          <span>DEX Boost</span>
        </Link>
      </div>
    </div>
  );
}

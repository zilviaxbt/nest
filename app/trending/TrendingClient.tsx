"use client";

/**
 * Trending — Wave 1 MARKETS CORE surface (docs/AURORA.md).
 * Structure unchanged (sponsor strip, trending cards, graduation cards, info
 * panel); skin/organs adopt the grammar: tokens only (heat for "hot"/"live",
 * gold for the moonshot register, positive for graduation), deltas through
 * lib/market-format's signed formatter, mono numerics via .num, em-dash
 * placeholders, no hover transforms or glows, static layout skeletons.
 */

import { useEffect, useState, useMemo } from "react";
import type { CSSProperties } from "react";
import Image from "next/image";
import Link from "next/link";
import { encodePoolNameForUrl } from "@/lib/utils";
import { shouldReversePair } from "@/lib/pair-reverse";
import {
  EM_DASH,
  formatUsdCompact,
  toFiniteNumber,
  tokenAccentTriple,
  tokenAvatarLetter,
} from "@/lib/format";
import { formatDelta } from "@/lib/market-format";
import { useTokenImages } from "@/lib/token-image-cache";
import { usePriceChanges } from "@/lib/price-change-cache";
import { usePoolsData } from "@/lib/hooks/usePoolsData";
import type { Pool, Launch } from "@/lib/types";
import { TRENDING_TOKENS, type TrendingDef } from "@/lib/trending";

const premiumSymbol =
  process.env.NEXT_PUBLIC_PREMIUM_TOKEN_SYMBOL || "NEST";

/* ─── Resolved trending token with all display data ─── */
interface ResolvedTrending {
  def: TrendingDef;
  rank: number;
  imageUrl: string | null;
  href: string;
  priceUsd: number | null;
  change24h: number | null;
  volume24h: number | null;
  tvlUsd: number | null;
  isPlaceholder: boolean;
  isCurated: boolean;
  pairLabel: string;
}

/* ─── Helpers ─── */

function segmentToAssetId(segment: string): string {
  return segment.replace(/\$/g, "/");
}

/* ─── Token image fallback — round market object on the identity var ─── */
function TokenImg({ name, size = 80 }: { name: string; size?: number }) {
  const letter = tokenAvatarLetter(name);
  return (
    <span
      className="inline-flex items-center justify-center rounded-full bg-token-accent/20 font-bold text-token-accent shrink-0"
      style={{ width: size, height: size, fontSize: size * 0.35, "--token-accent": tokenAccentTriple(name) } as CSSProperties}
    >
      {letter}
    </span>
  );
}

/* ─── Token ticker helper ─── */
const FILLER = new Set(["unit", "none", "null", ""]);

/**
 * Extract the short ticker from a token string.
 * e.g. "Token$Unit$NEST$none$none" → "NEST"
 *      "ETH$Unit$none$none" → "ETH"
 *      "Token/Unit/ABC/none" → "ABC"
 * Prefers the type (3rd segment) when it's a real value, otherwise falls
 * back to the first segment (collection).
 */
function tokenTicker(raw: string): string {
  const sep = raw.includes("$") ? "$" : raw.includes("/") ? "/" : null;
  if (!sep) return raw || EM_DASH;
  const parts = raw.split(sep).map((p) => p.trim()).filter(Boolean);
  // 3rd segment = type (MOON, BENE, GDOG, etc.)
  const third = parts[2];
  if (third && !FILLER.has(third.toLowerCase()) && /^[a-zA-Z0-9]+$/.test(third)) {
    return third;
  }
  // Fallback to first segment (collection)
  return parts[0] || raw || EM_DASH;
}

/* ─── Pair label helper ─── */

/**
 * Build a display pair label like "TOKEN/ETH" or "ETH/USDC" — base first, quote
 * second.
 *
 * Extracts tickers from pool_name (which has the full $-separated segments)
 * since pool.token0/token1 may only have collection names.
 *
 * pool_name format: "Token$Unit$ABC$none/ETH$Unit$none$none/3000"
 *
 * Ordering defers to shouldReversePair so this page agrees with the pair and
 * token detail views; that helper derives its quote set from the active chain
 * config rather than a list held here.
 */
function poolPairLabel(pool: Pool): string {
  // Split pool_name by "/" to get token segments + fee
  const segments = pool.pool_name.split("/");
  // The token segments are the $-separated ones; fee is typically a number at the end
  const tokenSegments = segments.filter((s) => s.includes("$"));
  const sym0 = tokenSegments[0] ? tokenTicker(tokenSegments[0]) : tokenTicker(pool.token0);
  const sym1 = tokenSegments[1] ? tokenTicker(tokenSegments[1]) : tokenTicker(pool.token1);

  return shouldReversePair(sym0, sym1) ? `${sym1}/${sym0}` : `${sym0}/${sym1}`;
}

/* ─── Launch / graduation helpers ─── */

function graduationProgress(launch: Launch): number | null {
  const cached = toFiniteNumber((launch as { graduation_progress?: number }).graduation_progress);
  if (cached != null) return cached;
  if (launch.sale_status?.toLowerCase() === "finished") return 100;
  const currentPool = toFiniteNumber(launch.native_token_quantity);
  if (currentPool == null) return null;
  const target = toFiniteNumber((launch as { graduation_target?: number }).graduation_target) ?? 4.2;
  return Math.max(0, Math.min(100, (currentPool / target) * 100));
}

function launchDisplayName(launch: Launch): string {
  const typ = launch.selling_token_type;
  if (typ && typ !== "none" && typ !== "null") return typ;
  const col = launch.selling_token_collection;
  if (col && col !== "none" && col !== "null") {
    if (/^0x[a-fA-F0-9]{40}$/.test(col)) return col.slice(0, 6) + "…" + col.slice(-4);
    return col;
  }
  return "Unknown";
}

function launchAssetId(launch: Launch): string | null {
  const token = (launch as { token_address?: string }).token_address;
  if (token && /^0x[a-fA-F0-9]{40}$/.test(token)) return token;
  const col = launch.selling_token_collection;
  if (col && /^0x[a-fA-F0-9]{40}$/.test(col)) return col;
  return null;
}

function launchHref(launch: Launch): string {
  const pair = (launch as { pair_href?: string }).pair_href;
  if (pair) return pair;
  const pool = (launch as { pool_address?: string }).pool_address ?? launch.vault_address;
  if (pool) return `/pair/${pool}`;
  return (launch as { launchpad_url?: string }).launchpad_url || "https://fun.noxa.fi/rh";
}

/* ─── Graduation progress bar — gold is the moonshot register ─── */
function GradientBar({ percent, height = 4 }: { percent: number; height?: number }) {
  const c = Math.max(0, Math.min(100, percent));
  return (
    <div className="w-full overflow-hidden rounded-full bg-muted/60" style={{ height }}>
      <div
        className="h-full rounded-full transition-all duration-700"
        style={{
          width: `${c}%`,
          background:
            c >= 80
              ? "linear-gradient(90deg, hsl(var(--gold)), hsl(var(--heat)))"
              : c >= 40
                ? "linear-gradient(90deg, hsl(var(--gold) / 0.7), hsl(var(--gold)))"
                : "linear-gradient(90deg, hsl(var(--gold) / 0.3), hsl(var(--gold) / 0.6))",
        }}
      />
    </div>
  );
}

/* ─── Rank marker — gold speaks only for the podium ─── */
function rankColor(rank: number): string {
  if (rank <= 3) return "text-gold";
  return "text-muted-foreground/60";
}

function rankBg(rank: number): string {
  if (rank <= 3) return "border border-gold/30 bg-gold/[0.12]";
  return "border border-border bg-background/70";
}

/* ─── Graduation Card (same box style as trending cards) ─── */
function GraduationCard({
  launch,
  images,
  rank,
}: {
  launch: Launch;
  images: Record<string, { image?: string | null; price_usd?: number | null }>;
  rank: number;
}) {
  const name = launchDisplayName(launch);
  const assetId = launchAssetId(launch);
  const img =
    (launch as { image_url?: string | null }).image_url ??
    (assetId ? images[assetId]?.image ?? null : null);
  const progress = graduationProgress(launch);
  const href = launchHref(launch);
  const external = href.startsWith("http");
  const owner = launch.sale_owner;
  const shortOwner = owner
    ? owner.length > 20
      ? owner.slice(0, 8) + ".." + owner.slice(-4)
      : owner
    : null;

  let priceUsd = toFiniteNumber((launch as { price_usd?: number }).price_usd);
  if (priceUsd == null || priceUsd === 0) {
    priceUsd = assetId ? images[assetId]?.price_usd ?? null : null;
  }
  if (priceUsd != null && !Number.isFinite(priceUsd)) priceUsd = null;
  const mcap = toFiniteNumber((launch as { market_cap_usd?: number }).market_cap_usd);

  return (
    <a
      href={href}
      {...(external ? { target: "_blank", rel: "noopener noreferrer" } : {})}
      className="group relative flex flex-col overflow-hidden rounded-lg border border-border bg-card transition-colors duration-150 hover:border-foreground/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
    >
      {/* Rank badge */}
      <div className="absolute left-1.5 top-1.5 z-10">
        <span
          className={`num flex h-4 w-4 items-center justify-center rounded-full text-[8px] font-bold ${rankBg(rank)} ${rankColor(rank)}`}
        >
          {rank}
        </span>
      </div>

      {/* Status pill — live bonding speaks heat */}
      <div className="absolute right-1.5 top-1.5 z-10">
        <span className="flex items-center gap-0.5 rounded-full bg-heat/[0.12] px-1 py-[1px] text-[7px] font-semibold text-heat">
          <svg className="h-2 w-2" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
            <path d="M22 12h-4l-3 9L9 3l-3 9H2" />
          </svg>
          LIVE
        </span>
      </div>

      {/* Token image hero */}
      <div className="relative aspect-[1/1] w-full overflow-hidden bg-background/40">
        {img ? (
          <Image
            src={img}
            alt={name}
            fill
            unoptimized
            className="object-cover"
            onError={(e) => {
              (e.target as HTMLImageElement).style.display = "none";
            }}
          />
        ) : (
          <div className="absolute inset-0 flex items-center justify-center">
            <TokenImg name={name} size={64} />
          </div>
        )}
        <div className="absolute inset-0 bg-gradient-to-t from-background/80 via-background/10 to-transparent" />

        {/* Bottom overlay info */}
        <div className="absolute bottom-0 left-0 right-0 px-2 pb-1.5 pt-5">
          <div className="truncate text-[11px] font-bold text-foreground transition-colors group-hover:text-primary">
            ${name}
          </div>
          {shortOwner && (
            <div className="num truncate text-[7px] text-muted-foreground/70">by {shortOwner}</div>
          )}
        </div>
      </div>

      {/* Bottom data section */}
      <div className="space-y-0.5 px-1.5 py-1">
        {/* Progress bar */}
        {progress !== null && (
          <div>
            <div className="flex items-center justify-between">
              <span className="font-mono text-[7px] uppercase tracking-[0.1em] text-muted-foreground/50">
                Progress
              </span>
              <span
                className={`num text-[9px] font-semibold ${
                  progress >= 80 ? "text-gold" : "text-foreground/80"
                }`}
              >
                {progress.toFixed(1)}%
              </span>
            </div>
            <GradientBar percent={progress} height={3} />
          </div>
        )}

        {/* Price + Mkt Cap row */}
        <div className="grid grid-cols-2 gap-x-1.5">
          <div>
            <div className="font-mono text-[6px] uppercase tracking-[0.1em] text-muted-foreground/40">
              Price
            </div>
            <div className="num text-[9px] font-medium text-foreground/90">
              {formatUsdCompact(priceUsd)}
            </div>
          </div>
          <div className="text-right">
            <div className="font-mono text-[6px] uppercase tracking-[0.1em] text-muted-foreground/40">
              Mkt Cap
            </div>
            <div className="num text-[9px] font-medium text-foreground/90">
              {formatUsdCompact(Number.isFinite(mcap ?? NaN) ? mcap : null)}
            </div>
          </div>
        </div>
      </div>
    </a>
  );
}

/* ─── Trending Token Card (compact, matching LaunchCard sizing) ─── */
function TrendingCard({ token }: { token: ResolvedTrending }) {
  if (token.isPlaceholder) {
    return (
      <div className="relative flex flex-col overflow-hidden rounded-lg border border-dashed border-border bg-card">
        <div className="relative flex aspect-[1/1] w-full items-center justify-center bg-background/40">
          <div className="absolute left-1.5 top-1.5 z-10">
            <span
              className={`num flex h-4 w-4 items-center justify-center rounded-full text-[8px] font-bold ${rankBg(token.rank)} ${rankColor(token.rank)}`}
            >
              {token.rank}
            </span>
          </div>
          <div className="flex flex-col items-center gap-1 opacity-20">
            <svg className="h-7 w-7 text-muted-foreground" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
              <path d="M12 3l1.5 4.5H18l-3.5 2.7 1.3 4.3L12 12l-3.8 2.5 1.3-4.3L6 7.5h4.5z" />
            </svg>
            <span className="text-[8px] font-medium italic text-muted-foreground">TBD</span>
          </div>
        </div>
        <div className="space-y-0.5 px-1.5 py-1">
          <div className="h-2 w-12 rounded bg-muted/40" />
          <div className="h-1.5 w-8 rounded bg-muted/30" />
        </div>
      </div>
    );
  }

  const deltaText = token.change24h != null ? formatDelta(token.change24h) : null;
  const deltaTone =
    token.change24h != null && token.change24h > 0
      ? "bg-positive/[0.12] text-positive-text"
      : token.change24h != null && token.change24h < 0
        ? "bg-negative/[0.12] text-negative-text"
        : "bg-muted/40 text-muted-foreground";

  return (
    <Link
      href={token.href}
      className="group relative flex flex-col overflow-hidden rounded-lg border border-border bg-card transition-colors duration-150 hover:border-foreground/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
    >
      {/* Rank badge */}
      <div className="absolute left-1.5 top-1.5 z-10">
        <span
          className={`num flex h-4 w-4 items-center justify-center rounded-full text-[8px] font-bold ${rankBg(token.rank)} ${rankColor(token.rank)}`}
        >
          {token.rank}
        </span>
      </div>

      {/* Trending fire badge — only for curated tokens; hot speaks heat */}
      {token.isCurated && (
        <div className="absolute right-1.5 top-1.5 z-10">
          <span className="flex items-center gap-0.5 rounded-full bg-heat/[0.12] px-1 py-[1px] text-[7px] font-semibold text-heat">
            <svg className="h-2 w-2" viewBox="0 0 24 24" fill="currentColor">
              <path d="M12 23c-4.97 0-9-3.58-9-8 0-3.07 2.1-6.13 4.5-8.25.34-.3.87-.05.87.41 0 1.58.89 3.07 2.13 3.84.2.12.45-.05.4-.28-.27-1.12-.2-2.36.3-3.72C12.07 4.63 14.2 2.44 16 1c.3-.24.74-.02.72.36-.1 1.88.42 3.72 1.53 5.14C19.88 8.56 21 10.86 21 13.5c0 5.28-4.03 9.5-9 9.5z" />
            </svg>
            HOT
          </span>
        </div>
      )}

      {/* Token image hero */}
      <div className="relative aspect-[1/1] w-full overflow-hidden bg-background/40">
        {token.imageUrl ? (
          <Image
            src={token.imageUrl}
            alt={token.def.name}
            fill
            unoptimized
            className="object-cover"
            onError={(e) => {
              (e.target as HTMLImageElement).style.display = "none";
            }}
          />
        ) : (
          <div className="absolute inset-0 flex items-center justify-center">
            <TokenImg name={token.def.symbol} size={64} />
          </div>
        )}
        <div className="absolute inset-0 bg-gradient-to-t from-background/80 via-background/10 to-transparent" />

        {/* Bottom overlay info */}
        <div className="absolute bottom-0 left-0 right-0 px-2 pb-1.5 pt-5">
          <div className="truncate text-[11px] font-bold text-foreground transition-colors group-hover:text-primary">
            {token.pairLabel}
          </div>
          <div className="truncate text-[7px] text-muted-foreground/70">{token.def.name}</div>
        </div>
      </div>

      {/* Bottom data section */}
      <div className="space-y-0.5 px-1.5 py-1">
        {/* Price + 24h change row — delta always signed (double encoding) */}
        <div className="flex items-center justify-between">
          <span className="num text-[9px] font-semibold text-foreground/90">
            {formatUsdCompact(token.priceUsd)}
          </span>
          {deltaText != null && (
            <span className={`num rounded px-1 py-[1px] text-[8px] font-bold ${deltaTone}`}>
              {deltaText}
            </span>
          )}
        </div>

        {/* Volume + TVL row */}
        <div className="grid grid-cols-2 gap-x-1.5">
          <div>
            <div className="font-mono text-[6px] uppercase tracking-[0.1em] text-muted-foreground/40">
              Vol 24h
            </div>
            <div className="num text-[9px] font-medium text-foreground/80">
              {formatUsdCompact(token.volume24h)}
            </div>
          </div>
          <div className="text-right">
            <div className="font-mono text-[6px] uppercase tracking-[0.1em] text-muted-foreground/40">
              TVL
            </div>
            <div className="num text-[9px] font-medium text-foreground/80">
              {formatUsdCompact(token.tvlUsd)}
            </div>
          </div>
        </div>
      </div>
    </Link>
  );
}

/* ─── Loading placeholder — geometry-matched skeleton (two-step breathe,
   no pulse); numeric slots land as em dashes, never skeletons ─── */
function CardSkeleton() {
  return (
    <div className="w-[120px] flex-shrink-0 sm:w-[130px]">
      <div className="flex flex-col overflow-hidden rounded-lg border border-border bg-card">
        <div className="skeleton aspect-[1/1] w-full" />
        <div className="space-y-0.5 px-1.5 py-1">
          <div className="skeleton h-2 w-12 rounded" />
          <div className="skeleton h-1.5 w-full rounded" />
        </div>
      </div>
    </div>
  );
}

/* ─── Main Client Component ─── */
export default function TrendingClient() {
  const { pools, loading } = usePoolsData(100);
  const [launches, setLaunches] = useState<Launch[]>([]);
  const [launchesLoading, setLaunchesLoading] = useState(true);

  useEffect(() => {
    fetch("/api/launches")
      .then(async (r) => {
        if (!r.ok) return [];
        const data = await r.json();
        if (Array.isArray(data)) return data;
        return (data.launches ?? []) as Launch[];
      })
      .then((list) => setLaunches(list))
      .catch(() => setLaunches([]))
      .finally(() => setLaunchesLoading(false));
  }, []);

  /* Map trending tokens → pool/asset data */
  const matchMap = useMemo(() => {
    const map = new Map<
      string,
      { assetId: string; href: string; pool: Pool }
    >();
    for (const t of TRENDING_TOKENS) {
      const candidates = pools.filter((p) => p.pool_name.includes(t.collection));
      const match = candidates[0];
      if (match) {
        const href = `/pair/${encodePoolNameForUrl(match.pool_name)}`;
        const parts = match.pool_name.split("/");
        for (const part of parts) {
          if (part.includes(t.collection)) {
            map.set(t.collection, {
              assetId: segmentToAssetId(part),
              href,
              pool: match,
            });
            break;
          }
        }
      }
    }
    return map;
  }, [pools]);

  /* Top pools by 24h volume (to fill remaining slots after curated trending) */
  const trendingCollections = useMemo(
    () => new Set(TRENDING_TOKENS.map((t) => t.collection)),
    []
  );

  const fillerPools = useMemo(() => {
    return [...pools]
      .filter((p) => {
        // Exclude pools that already match a curated trending token
        for (const col of trendingCollections) {
          if (p.pool_name.includes(col)) return false;
        }
        return true;
      })
      .sort((a, b) => (toFiniteNumber(b.volume_24h_usd) ?? 0) - (toFiniteNumber(a.volume_24h_usd) ?? 0))
      .slice(0, 7);
  }, [pools, trendingCollections]);

  /* Helper: pick the display (non-quote) side of a pool */
  function pickDisplaySide(p: Pool): {
    assetId: string | null;
    image: string | null;
    tokenRaw: string;
  } {
    const id0 = p.token0_asset_id ?? null;
    return { assetId: id0 ?? segmentToAssetId(p.token0), image: p.token0_image ?? null, tokenRaw: p.token0 };
  }

  /* Collect all asset IDs we need images for (trending + filler pools) */
  const allAssetIds = useMemo(() => {
    const ids: string[] = [];
    // From curated trending
    for (const m of matchMap.values()) ids.push(m.assetId);
    // From filler pools — grab the non-GALA side asset ID
    for (const p of fillerPools) {
      const side = pickDisplaySide(p);
      if (side.assetId) ids.push(side.assetId);
    }
    return [...new Set(ids)];
  }, [matchMap, fillerPools]);

  const images = useTokenImages(allAssetIds);

  /* 24h price changes — shared module cache (deduped with banner/tables and
     kept fresh by the pools poller + staleness re-ensure) instead of a private
     one-shot fetch into local state. */
  const priceChanges = usePriceChanges(allAssetIds);

  /* Launch asset IDs for image fetching */
  const launchAssetIds = useMemo(() => {
    return launches
      .map((l) => launchAssetId(l))
      .filter((id): id is string => id !== null);
  }, [launches]);
  const launchImages = useTokenImages(launchAssetIds);

  /* Active launches sorted by closest to graduation */
  const hotLaunches = useMemo(
    () =>
      [...launches]
        .filter((l) => {
          const s = l.sale_status?.toLowerCase();
          return s === "ongoing" || s === "active" || s === "live";
        })
        .sort(
          (a, b) => (graduationProgress(b) ?? 0) - (graduationProgress(a) ?? 0)
        ),
    [launches]
  );

  /* Build resolved tokens: curated trending first, then fill with top-volume pools */
  const displayTokens = useMemo<ResolvedTrending[]>(() => {
    // 1. Curated trending tokens
    const curated: ResolvedTrending[] = TRENDING_TOKENS
      .map((t, idx) => {
        const m = matchMap.get(t.collection);
        return {
          def: t,
          rank: idx + 1,
          imageUrl: m ? (images[m.assetId]?.image ?? null) : null,
          href: m ? m.href : `/search?q=${encodeURIComponent(t.name)}`,
          priceUsd: m ? (images[m.assetId]?.price_usd ?? null) : null,
          change24h: m ? (priceChanges[m.assetId] ?? null) : null,
          volume24h: m ? toFiniteNumber(m.pool.volume_24h_usd) : null,
          tvlUsd: m ? toFiniteNumber(m.pool.tvl_usd) : null,
          isPlaceholder: false,
          isCurated: true,
          pairLabel: m ? poolPairLabel(m.pool) : t.symbol,
        };
      });

    // 2. Fill remaining slots with top-volume pools
    const fillers: ResolvedTrending[] = fillerPools.map((p, idx) => {
      const side = pickDisplaySide(p);
      const assetId = side.assetId;
      const ticker = tokenTicker(side.tokenRaw);
      const href = `/pair/${encodePoolNameForUrl(p.pool_name)}`;

      // Image: prefer the direct image from pool overview, then fall back to image cache
      const directImage = side.image;
      const cachedImage = assetId ? (images[assetId]?.image ?? null) : null;
      const imageUrl = directImage || cachedImage;

      return {
        def: { symbol: `$${ticker}`, name: ticker, collection: side.tokenRaw },
        rank: curated.length + idx + 1,
        imageUrl,
        href,
        priceUsd: assetId ? (images[assetId]?.price_usd ?? null) : null,
        change24h: assetId ? (priceChanges[assetId] ?? null) : null,
        volume24h: toFiniteNumber(p.volume_24h_usd),
        tvlUsd: toFiniteNumber(p.tvl_usd),
        isPlaceholder: false,
        isCurated: false,
        pairLabel: poolPairLabel(p),
      };
    });

    return [...curated, ...fillers];
  }, [matchMap, images, priceChanges, fillerPools]);

  return (
    <div className="space-y-6">
      {/* Sponsor banner */}
      <div className="relative overflow-hidden rounded-lg border border-dashed border-primary/30 bg-gradient-to-r from-primary/[0.06] via-transparent to-primary/[0.06]">
        <div className="absolute inset-0 bg-[radial-gradient(ellipse_at_center,hsl(var(--primary)/0.08),transparent_70%)]" />
        <div className="relative flex items-center justify-center gap-3 px-4 py-3">
          <svg className="h-4 w-4 shrink-0 text-primary/60" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
            <rect x="3" y="3" width="18" height="18" rx="2" />
            <path d="M12 8v8" />
            <path d="M8 12h8" />
          </svg>
          <span className="text-xs italic text-muted-foreground/60">
            Sponsor your token here
          </span>
          <Link
            href="/dex-boost"
            className="text-[10px] font-semibold text-primary/70 transition-colors hover:text-primary"
          >
            Learn more →
          </Link>
        </div>
      </div>

      {/* Trending on DEX */}
      <section>
        <div className="mb-3 flex items-center gap-3">
          <h2 className="terminal-title flex items-center gap-1.5 text-foreground">
            <svg className="h-3.5 w-3.5 text-heat" viewBox="0 0 24 24" fill="currentColor">
              <path d="M12 23c-4.97 0-9-3.58-9-8 0-3.07 2.1-6.13 4.5-8.25.34-.3.87-.05.87.41 0 1.58.89 3.07 2.13 3.84.2.12.45-.05.4-.28-.27-1.12-.2-2.36.3-3.72C12.07 4.63 14.2 2.44 16 1c.3-.24.74-.02.72.36-.1 1.88.42 3.72 1.53 5.14C19.88 8.56 21 10.86 21 13.5c0 5.28-4.03 9.5-9 9.5z" />
            </svg>
            Trending on DEX
          </h2>
          <span className="num text-[10px] text-muted-foreground/40">
            {displayTokens.length} tokens tracked
          </span>
        </div>

        {loading ? (
          <div className="scrollbar-none -mt-1 flex gap-2 overflow-x-auto pb-2 pt-1">
            {Array.from({ length: 10 }).map((_, i) => (
              <CardSkeleton key={i} />
            ))}
          </div>
        ) : displayTokens.length === 0 ? (
          <div className="rounded-lg border border-border bg-card p-8 text-center">
            <p className="text-sm text-muted-foreground">
              No trending tokens resolved yet. Pools may still be loading.
            </p>
          </div>
        ) : (
          <div className="scrollbar-none -mt-1 flex gap-2 overflow-x-auto pb-2 pt-1">
            {displayTokens.map((token) => (
              <div key={`${token.def.symbol}-${token.rank}`} className="w-[120px] flex-shrink-0 sm:w-[130px]">
                <TrendingCard token={token} />
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Closest to Graduation */}
      <section>
        <div className="mb-3 flex items-center gap-3">
          <h2 className="terminal-title flex items-center gap-1.5 text-foreground">
            <svg
              className="h-3.5 w-3.5 text-gold"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M22 12h-4l-3 9L9 3l-3 9H2" />
            </svg>
            Closest to Graduation
          </h2>
          {!launchesLoading && hotLaunches.length > 0 && (
            <span className="num text-[10px] text-muted-foreground/40">
              {hotLaunches.length} active
            </span>
          )}
          <Link
            href="/launches"
            className="ml-auto text-[10px] text-muted-foreground transition-colors hover:text-foreground"
          >
            View all →
          </Link>
        </div>

        {launchesLoading ? (
          <div className="scrollbar-none -mt-1 flex gap-2 overflow-x-auto pb-2 pt-1">
            {Array.from({ length: 8 }).map((_, i) => (
              <CardSkeleton key={i} />
            ))}
          </div>
        ) : hotLaunches.length === 0 ? (
          <div className="rounded-lg border border-border bg-card p-8 text-center">
            <p className="text-sm text-muted-foreground">
              No active launches found. Check back soon for new pump tokens approaching graduation.
            </p>
          </div>
        ) : (
          <div className="scrollbar-none -mt-1 flex gap-2 overflow-x-auto pb-2 pt-1">
            {hotLaunches.slice(0, 12).map((launch, i) => (
              <div key={i} className="w-[120px] flex-shrink-0 sm:w-[130px]">
                <GraduationCard
                  launch={launch}
                  images={launchImages}
                  rank={i + 1}
                />
              </div>
            ))}
          </div>
        )}
      </section>

      {/* How to get listed info */}
      <section className="rounded-lg border border-heat/10 bg-gradient-to-br from-heat/[0.04] to-transparent p-6">
        <div className="flex items-start gap-4">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded bg-heat/10 text-heat">
            <svg
              className="h-5 w-5"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.072-2.143-.224-4.054 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.153.433-2.294 1-3a2.5 2.5 0 0 0 2.5 2.5z" />
            </svg>
          </div>
          <div className="space-y-2">
            <h3 className="text-sm font-bold text-foreground">
              Want your token trending?
            </h3>
            <p className="max-w-lg text-xs leading-relaxed text-muted-foreground/70">
              Trending slots are curated by the Nest team. Tokens are
              selected based on trading volume, unique wallets, community
              interest, and overall momentum on Robinhood Chain DEX. High-activity
              tokens get featured automatically.
            </p>
            <div className="mt-1 inline-flex items-center gap-2.5 rounded border border-gold/20 bg-gold/[0.05] px-3 py-2">
              <svg
                className="h-3.5 w-3.5 shrink-0 text-gold"
                viewBox="0 0 24 24"
                fill="currentColor"
              >
                <path d="M12 23c-4.97 0-9-3.58-9-8 0-3.07 2.1-6.13 4.5-8.25.34-.3.87-.05.87.41 0 1.58.89 3.07 2.13 3.84.2.12.45-.05.4-.28-.27-1.12-.2-2.36.3-3.72C12.07 4.63 14.2 2.44 16 1c.3-.24.74-.02.72.36-.1 1.88.42 3.72 1.53 5.14C19.88 8.56 21 10.86 21 13.5c0 5.28-4.03 9.5-9 9.5z" />
              </svg>
              <span className="text-[11px] leading-snug text-muted-foreground">
                Burn{" "}
                <span className="font-bold text-gold">${premiumSymbol}</span> tokens
                to boost your token into the trending section via{" "}
                <Link
                  href="/dex-boost"
                  className="underline underline-offset-2 transition-colors hover:text-foreground"
                >
                  DEX Boost
                </Link>
                .
              </span>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}

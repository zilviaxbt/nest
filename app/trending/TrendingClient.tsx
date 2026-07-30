"use client";

import { useEffect, useState, useMemo } from "react";
import Image from "next/image";
import Link from "next/link";
import { encodePoolNameForUrl } from "@/lib/utils";
import { useTokenImages } from "@/lib/token-image-cache";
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

function toNum(v: string | number | null | undefined): number | null {
  if (v == null) return null;
  const n = typeof v === "string" ? parseFloat(v) : v;
  return Number.isNaN(n) || !Number.isFinite(n) ? null : n;
}

function formatUsd(n: number | null): string {
  if (n == null || n === 0 || !Number.isFinite(n)) return "—";
  if (n >= 1e9) return "$" + (n / 1e9).toFixed(2) + "B";
  if (n >= 1e6) return "$" + (n / 1e6).toFixed(2) + "M";
  if (n >= 1e3) return "$" + (n / 1e3).toFixed(1) + "K";
  if (n >= 1) return "$" + n.toFixed(2);
  if (n >= 0.0001) return "$" + n.toFixed(4);
  if (n > 0) return "$" + n.toFixed(6);
  return "—";
}

/* ─── Token image fallback ─── */
function TokenImg({ name, size = 80 }: { name: string; size?: number }) {
  const letter = (name.replace("$", "").slice(0, 1) || "?").toUpperCase();
  const hue = (name.charCodeAt(0) * 17) % 360;
  return (
    <span
      className="inline-flex items-center justify-center rounded-full font-bold shrink-0"
      style={{
        width: size,
        height: size,
        fontSize: size * 0.35,
        backgroundColor: `hsl(${hue} 25% 18%)`,
        color: `hsl(${hue} 40% 65%)`,
      }}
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
  if (!sep) return raw || "—";
  const parts = raw.split(sep).map((p) => p.trim()).filter(Boolean);
  // 3rd segment = type (MOON, BENE, GDOG, etc.)
  const third = parts[2];
  if (third && !FILLER.has(third.toLowerCase()) && /^[a-zA-Z0-9]+$/.test(third)) {
    return third;
  }
  // Fallback to first segment (collection)
  return parts[0] || raw || "—";
}

/* ─── Pair label helper ─── */
const STABLECOINS = new Set(["GUSDT", "GUSDC", "USDT", "USDC", "DAI", "BUSD"]);

function isStablecoin(symbol: string): boolean {
  return STABLECOINS.has(symbol.toUpperCase());
}

/**
 * Build a display pair label like "TOKEN/ETH" or "ETH/USDC".
 *
 * Extracts tickers from pool_name (which has the full $-separated segments)
 * since pool.token0/token1 may only have collection names.
 *
 * pool_name format: "Token$Unit$ABC$none/ETH$Unit$none$none/3000"
 *
 * Rules:
 *  - If one side is a stablecoin, put the non-stable first when possible.
 *  - Otherwise, prefer non-native quote second.
 */
function poolPairLabel(pool: Pool): string {
  // Split pool_name by "/" to get token segments + fee
  const segments = pool.pool_name.split("/");
  // The token segments are the $-separated ones; fee is typically a number at the end
  const tokenSegments = segments.filter((s) => s.includes("$"));
  const sym0 = tokenSegments[0] ? tokenTicker(tokenSegments[0]) : tokenTicker(pool.token0);
  const sym1 = tokenSegments[1] ? tokenTicker(tokenSegments[1]) : tokenTicker(pool.token1);

  const is0Gala = sym0.toUpperCase() === "GALA";
  const is1Gala = sym1.toUpperCase() === "GALA";

  // If native is paired against a stablecoin, show native first
  if (is0Gala && isStablecoin(sym1)) return `${sym0}/${sym1}`;
  if (is1Gala && isStablecoin(sym0)) return `${sym1}/${sym0}`;

  // Otherwise non-native first
  if (is0Gala && !is1Gala) return `${sym1}/${sym0}`;
  if (is1Gala && !is0Gala) return `${sym0}/${sym1}`;

  // Neither is native — token0/token1 as-is
  return `${sym0}/${sym1}`;
}

/* ─── Launch / graduation helpers ─── */

function graduationProgress(launch: Launch): number | null {
  const cached = toNum((launch as { graduation_progress?: number }).graduation_progress);
  if (cached != null) return cached;
  if (launch.sale_status?.toLowerCase() === "finished") return 100;
  const currentPool = toNum(launch.native_token_quantity);
  if (currentPool == null) return null;
  const target = toNum((launch as { graduation_target?: number }).graduation_target) ?? 4.2;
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

/* ─── Gradient progress bar ─── */
function GradientBar({ percent, height = 4 }: { percent: number; height?: number }) {
  const c = Math.max(0, Math.min(100, percent));
  return (
    <div className="w-full rounded-full overflow-hidden bg-white/[0.06]" style={{ height }}>
      <div
        className="h-full rounded-full transition-all duration-700"
        style={{
          width: `${c}%`,
          background:
            c >= 80
              ? "linear-gradient(90deg, hsl(45 96% 50%), hsl(30 100% 55%))"
              : c >= 40
                ? "linear-gradient(90deg, hsl(45 96% 50% / 0.7), hsl(45 96% 50%))"
                : "linear-gradient(90deg, hsl(45 96% 50% / 0.3), hsl(45 96% 50% / 0.6))",
        }}
      />
    </div>
  );
}

/* ─── Graduation Card (same box style as trending cards) ─── */
function GraduationCard({
  launch,
  images,
  quotePriceUsd,
  rank,
}: {
  launch: Launch;
  images: Record<string, { image?: string | null; price_usd?: number | null }>;
  quotePriceUsd: number | null;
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

  let priceUsd = toNum((launch as { price_usd?: number }).price_usd);
  if (priceUsd == null || priceUsd === 0) {
    priceUsd = assetId ? images[assetId]?.price_usd ?? null : null;
  }
  if (priceUsd != null && !Number.isFinite(priceUsd)) priceUsd = null;
  const mcap = toNum((launch as { market_cap_usd?: number }).market_cap_usd);

  return (
    <a
      href={href}
      {...(external ? { target: "_blank", rel: "noopener noreferrer" } : {})}
      className="group relative flex flex-col rounded-xl overflow-hidden border border-white/[0.06] hover:border-primary/60 bg-gradient-to-b from-white/[0.03] to-transparent transition-all duration-200 hover:scale-[1.03] hover:brightness-110 hover:bg-white/[0.06]"
      style={{ transition: "all 0.2s, box-shadow 0.2s" }}
      onMouseEnter={(e) => {
        e.currentTarget.style.boxShadow =
          "0 0 20px 4px hsl(var(--primary) / 0.3), 0 0 40px 8px hsl(var(--primary) / 0.15)";
      }}
      onMouseLeave={(e) => {
        e.currentTarget.style.boxShadow = "none";
      }}
    >
      {/* Rank badge */}
      <div className="absolute top-1.5 left-1.5 z-10">
        <span
          className={`h-4 w-4 flex items-center justify-center rounded-full text-[8px] font-bold backdrop-blur ${rankBg(rank)} ${rankColor(rank)}`}
        >
          {rank}
        </span>
      </div>

      {/* Status pill */}
      <div className="absolute top-1.5 right-1.5 z-10">
        <span className="flex items-center gap-0.5 rounded-full bg-emerald-500/20 backdrop-blur px-1 py-[1px] text-[7px] font-semibold text-emerald-300">
          <svg className="h-2 w-2" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
            <path d="M22 12h-4l-3 9L9 3l-3 9H2" />
          </svg>
          LIVE
        </span>
      </div>

      {/* Token image hero */}
      <div className="relative w-full aspect-[1/1] bg-black/20 overflow-hidden">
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
        <div className="absolute inset-0 bg-gradient-to-t from-black/70 via-black/10 to-transparent" />

        {/* Bottom overlay info */}
        <div className="absolute bottom-0 left-0 right-0 px-2 pb-1.5 pt-5">
          <div className="text-[11px] font-bold text-white group-hover:text-primary transition-colors truncate">
            ${name}
          </div>
          {shortOwner && (
            <div className="text-[7px] text-white/35 truncate">by {shortOwner}</div>
          )}
        </div>
      </div>

      {/* Bottom data section */}
      <div className="px-1.5 py-1 space-y-0.5">
        {/* Progress bar */}
        {progress !== null && (
          <div>
            <div className="flex justify-between items-center">
              <span className="text-[7px] text-muted-foreground/50 uppercase tracking-wider">
                Progress
              </span>
              <span
                className={`text-[9px] font-semibold tabular-nums ${
                  progress >= 80 ? "text-amber-400" : "text-foreground/80"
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
            <div className="text-[6px] text-muted-foreground/40 uppercase tracking-wider">
              Price
            </div>
            <div className="text-[9px] font-medium tabular-nums text-foreground/90">
              {formatUsd(priceUsd)}
            </div>
          </div>
          <div className="text-right">
            <div className="text-[6px] text-muted-foreground/40 uppercase tracking-wider">
              Mkt Cap
            </div>
            <div className="text-[9px] font-medium tabular-nums text-foreground/90">
              {formatUsd(Number.isFinite(mcap ?? NaN) ? mcap : null)}
            </div>
          </div>
        </div>
      </div>
    </a>
  );
}

/* ─── Rank medal styling ─── */
function rankColor(rank: number): string {
  if (rank === 1) return "text-amber-400";
  if (rank === 2) return "text-slate-300";
  if (rank === 3) return "text-orange-400/80";
  return "text-muted-foreground/50";
}

function rankBg(rank: number): string {
  if (rank === 1) return "bg-amber-500/20 ring-1 ring-amber-500/30";
  if (rank === 2) return "bg-slate-400/15 ring-1 ring-slate-400/25";
  if (rank === 3) return "bg-orange-500/15 ring-1 ring-orange-500/25";
  return "bg-black/60";
}

/* ─── Trending Token Card (compact, matching LaunchCard sizing) ─── */
function TrendingCard({ token }: { token: ResolvedTrending }) {
  if (token.isPlaceholder) {
    return (
      <div className="relative flex flex-col rounded-xl overflow-hidden border border-dashed border-white/[0.06] bg-white/[0.015]">
        <div className="relative w-full aspect-[1/1] bg-black/10 flex items-center justify-center">
          <div className="absolute top-1.5 left-1.5 z-10">
            <span
              className={`h-4 w-4 flex items-center justify-center rounded-full text-[8px] font-bold ${rankBg(token.rank)} ${rankColor(token.rank)}`}
            >
              {token.rank}
            </span>
          </div>
          <div className="flex flex-col items-center gap-1 opacity-20">
            <svg className="h-7 w-7 text-muted-foreground" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
              <path d="M12 3l1.5 4.5H18l-3.5 2.7 1.3 4.3L12 12l-3.8 2.5 1.3-4.3L6 7.5h4.5z" />
            </svg>
            <span className="text-[8px] font-medium text-muted-foreground italic">TBD</span>
          </div>
        </div>
        <div className="px-1.5 py-1 space-y-0.5">
          <div className="h-2 w-12 rounded bg-white/[0.04]" />
          <div className="h-1.5 w-8 rounded bg-white/[0.03]" />
        </div>
      </div>
    );
  }

  return (
    <Link
      href={token.href}
      className="group relative flex flex-col rounded-xl overflow-hidden border border-white/[0.06] hover:border-primary/60 bg-gradient-to-b from-white/[0.03] to-transparent transition-all duration-200 hover:scale-[1.03] hover:brightness-110 hover:bg-white/[0.06]"
      style={{ transition: "all 0.2s, box-shadow 0.2s" }}
      onMouseEnter={(e) => {
        e.currentTarget.style.boxShadow =
          "0 0 20px 4px hsl(var(--primary) / 0.3), 0 0 40px 8px hsl(var(--primary) / 0.15)";
      }}
      onMouseLeave={(e) => {
        e.currentTarget.style.boxShadow = "none";
      }}
    >
      {/* Rank badge */}
      <div className="absolute top-1.5 left-1.5 z-10">
        <span
          className={`h-4 w-4 flex items-center justify-center rounded-full text-[8px] font-bold backdrop-blur ${rankBg(token.rank)} ${rankColor(token.rank)}`}
        >
          {token.rank}
        </span>
      </div>

      {/* Trending fire badge — only for curated tokens */}
      {token.isCurated && (
        <div className="absolute top-1.5 right-1.5 z-10">
          <span className="flex items-center gap-0.5 rounded-full bg-orange-500/20 backdrop-blur px-1 py-[1px] text-[7px] font-semibold text-orange-300">
            <svg className="h-2 w-2" viewBox="0 0 24 24" fill="currentColor">
              <path d="M12 23c-4.97 0-9-3.58-9-8 0-3.07 2.1-6.13 4.5-8.25.34-.3.87-.05.87.41 0 1.58.89 3.07 2.13 3.84.2.12.45-.05.4-.28-.27-1.12-.2-2.36.3-3.72C12.07 4.63 14.2 2.44 16 1c.3-.24.74-.02.72.36-.1 1.88.42 3.72 1.53 5.14C19.88 8.56 21 10.86 21 13.5c0 5.28-4.03 9.5-9 9.5z" />
            </svg>
            HOT
          </span>
        </div>
      )}

      {/* Token image hero */}
      <div className="relative w-full aspect-[1/1] bg-black/20 overflow-hidden">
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
        <div className="absolute inset-0 bg-gradient-to-t from-black/70 via-black/10 to-transparent" />

        {/* Bottom overlay info */}
        <div className="absolute bottom-0 left-0 right-0 px-2 pb-1.5 pt-5">
          <div className="text-[11px] font-bold text-white group-hover:text-primary transition-colors truncate">
            {token.pairLabel}
          </div>
          <div className="text-[7px] text-white/50 truncate">{token.def.name}</div>
        </div>
      </div>

      {/* Bottom data section */}
      <div className="px-1.5 py-1 space-y-0.5">
        {/* Price + 24h change row */}
        <div className="flex items-center justify-between">
          <span className="text-[9px] font-semibold tabular-nums text-foreground/90">
            {formatUsd(token.priceUsd)}
          </span>
          {token.change24h != null && (
            <span
              className={`text-[8px] font-bold tabular-nums px-1 py-[1px] rounded ${
                token.change24h > 0
                  ? "text-emerald-400 bg-emerald-500/10"
                  : token.change24h < 0
                    ? "text-red-400 bg-red-500/10"
                    : "text-muted-foreground/50 bg-white/[0.04]"
              }`}
            >
              {token.change24h > 0 ? "+" : ""}
              {token.change24h.toFixed(1)}%
            </span>
          )}
        </div>

        {/* Volume + TVL row */}
        <div className="grid grid-cols-2 gap-x-1.5">
          <div>
            <div className="text-[6px] text-muted-foreground/40 uppercase tracking-wider">
              Vol 24h
            </div>
            <div className="text-[9px] font-medium tabular-nums text-foreground/80">
              {formatUsd(token.volume24h)}
            </div>
          </div>
          <div className="text-right">
            <div className="text-[6px] text-muted-foreground/40 uppercase tracking-wider">
              TVL
            </div>
            <div className="text-[9px] font-medium tabular-nums text-foreground/80">
              {formatUsd(token.tvlUsd)}
            </div>
          </div>
        </div>
      </div>
    </Link>
  );
}

/* ─── Skeleton loader ─── */
function CardSkeleton() {
  return (
    <div className="flex-shrink-0 w-[120px] sm:w-[130px]">
      <div className="flex flex-col rounded-xl overflow-hidden border border-white/[0.04] bg-white/[0.02]">
        <div className="w-full aspect-[1/1] animate-pulse bg-white/[0.04]" />
        <div className="px-1.5 py-1 space-y-0.5">
          <div className="h-2 w-12 rounded bg-white/[0.06] animate-pulse" />
          <div className="h-1.5 w-full rounded bg-white/[0.04] animate-pulse" />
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
      if (t.symbol === "????") continue;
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
    () => new Set(TRENDING_TOKENS.filter((t) => t.symbol !== "????").map((t) => t.collection)),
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
      .sort((a, b) => (toNum(b.volume_24h_usd) ?? 0) - (toNum(a.volume_24h_usd) ?? 0))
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

  /* Fetch 24h price changes */
  const [priceChanges, setPriceChanges] = useState<Record<string, number>>({});
  useEffect(() => {
    if (allAssetIds.length === 0) return;
    fetch(
      `/api/price-changes?ids=${allAssetIds.map(encodeURIComponent).join(",")}`
    )
      .then((r) => (r.ok ? r.json() : {}))
      .then((data: unknown) => {
        if (data && typeof data === "object" && !Array.isArray(data)) {
          setPriceChanges(data as Record<string, number>);
        }
      })
      .catch(() => {});
  }, [allAssetIds]);

  /* Launch asset IDs for image fetching */
  const launchAssetIds = useMemo(() => {
    return launches
      .map((l) => launchAssetId(l))
      .filter((id): id is string => id !== null);
  }, [launches]);
  const launchImages = useTokenImages(launchAssetIds);
  const quotePriceUsd: number | null = null;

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
      .filter((t) => t.symbol !== "????")
      .map((t, idx) => {
        const m = matchMap.get(t.collection);
        return {
          def: t,
          rank: idx + 1,
          imageUrl: m ? (images[m.assetId]?.image ?? null) : null,
          href: m ? m.href : `/search?q=${encodeURIComponent(t.name)}`,
          priceUsd: m ? (images[m.assetId]?.price_usd ?? null) : null,
          change24h: m ? (priceChanges[m.assetId] ?? null) : null,
          volume24h: m ? toNum(m.pool.volume_24h_usd) : null,
          tvlUsd: m ? toNum(m.pool.tvl_usd) : null,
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
        volume24h: toNum(p.volume_24h_usd),
        tvlUsd: toNum(p.tvl_usd),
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
      <div className="relative overflow-hidden rounded-xl border border-dashed border-primary/30 bg-gradient-to-r from-primary/[0.06] via-transparent to-primary/[0.06]">
        <div className="absolute inset-0 bg-[radial-gradient(ellipse_at_center,hsl(var(--primary)/0.08),transparent_70%)]" />
        <div className="relative flex items-center justify-center gap-3 px-4 py-3">
          <svg className="h-4 w-4 text-primary/60 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
            <rect x="3" y="3" width="18" height="18" rx="2" />
            <path d="M12 8v8" />
            <path d="M8 12h8" />
          </svg>
          <span className="text-xs text-muted-foreground/60 italic">
            Sponsor your token here
          </span>
          <Link
            href="/dex-boost"
            className="text-[10px] font-semibold text-primary/70 hover:text-primary transition-colors"
          >
            Learn more →
          </Link>
        </div>
      </div>

      {/* Trending on DEX */}
      <section>
        <div className="flex items-center gap-3 mb-3">
          <h2 className="text-xs font-semibold text-foreground uppercase tracking-wider flex items-center gap-1.5">
            <svg className="h-3.5 w-3.5 text-orange-400" viewBox="0 0 24 24" fill="currentColor">
              <path d="M12 23c-4.97 0-9-3.58-9-8 0-3.07 2.1-6.13 4.5-8.25.34-.3.87-.05.87.41 0 1.58.89 3.07 2.13 3.84.2.12.45-.05.4-.28-.27-1.12-.2-2.36.3-3.72C12.07 4.63 14.2 2.44 16 1c.3-.24.74-.02.72.36-.1 1.88.42 3.72 1.53 5.14C19.88 8.56 21 10.86 21 13.5c0 5.28-4.03 9.5-9 9.5z" />
            </svg>
            Trending on DEX
          </h2>
          <span className="text-[10px] text-muted-foreground/40">
            {displayTokens.length} tokens tracked
          </span>
        </div>

        {loading ? (
          <div className="flex gap-2 overflow-x-auto pt-1 pb-2 -mt-1 scrollbar-none">
            {Array.from({ length: 10 }).map((_, i) => (
              <CardSkeleton key={i} />
            ))}
          </div>
        ) : displayTokens.length === 0 ? (
          <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] p-8 text-center">
            <p className="text-sm text-muted-foreground">
              No trending tokens resolved yet. Pools may still be loading.
            </p>
          </div>
        ) : (
          <div className="flex gap-2 overflow-x-auto pt-1 pb-2 -mt-1 scrollbar-none">
            {displayTokens.map((token) => (
              <div key={`${token.def.symbol}-${token.rank}`} className="flex-shrink-0 w-[120px] sm:w-[130px]">
                <TrendingCard token={token} />
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Closest to Graduation */}
      <section>
        <div className="flex items-center gap-3 mb-3">
          <h2 className="text-xs font-semibold text-foreground uppercase tracking-wider flex items-center gap-1.5">
            <svg
              className="h-3.5 w-3.5 text-amber-400"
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
            <span className="text-[10px] text-muted-foreground/40">
              {hotLaunches.length} active
            </span>
          )}
          <Link
            href="/launches"
            className="text-[10px] text-muted-foreground hover:text-foreground transition-colors ml-auto"
          >
            View all →
          </Link>
        </div>

        {launchesLoading ? (
          <div className="flex gap-2 overflow-x-auto pt-1 pb-2 -mt-1 scrollbar-none">
            {Array.from({ length: 8 }).map((_, i) => (
              <CardSkeleton key={i} />
            ))}
          </div>
        ) : hotLaunches.length === 0 ? (
          <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] p-8 text-center">
            <p className="text-sm text-muted-foreground">
              No active launches found. Check back soon for new pump tokens approaching graduation.
            </p>
          </div>
        ) : (
          <div className="flex gap-2 overflow-x-auto pt-1 pb-2 -mt-1 scrollbar-none">
            {hotLaunches.slice(0, 12).map((launch, i) => (
              <div key={i} className="flex-shrink-0 w-[120px] sm:w-[130px]">
                <GraduationCard
                  launch={launch}
                  images={launchImages}
                  quotePriceUsd={quotePriceUsd}
                  rank={i + 1}
                />
              </div>
            ))}
          </div>
        )}
      </section>

      {/* How to get listed info */}
      <section className="rounded-xl border border-orange-500/10 bg-gradient-to-br from-orange-500/[0.04] to-transparent p-6">
        <div className="flex items-start gap-4">
          <div className="shrink-0 h-10 w-10 flex items-center justify-center rounded-lg bg-orange-500/10 text-orange-400">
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
            <p className="text-xs text-muted-foreground/70 leading-relaxed max-w-lg">
              Trending slots are curated by the Nest team. Tokens are
              selected based on trading volume, unique wallets, community
              interest, and overall momentum on Robinhood Chain DEX. High-activity
              tokens get featured automatically.
            </p>
            <div className="inline-flex items-center gap-2.5 rounded-lg border border-amber-500/20 bg-amber-500/[0.05] px-3 py-2 mt-1">
              <svg
                className="h-3.5 w-3.5 shrink-0 text-amber-400"
                viewBox="0 0 24 24"
                fill="currentColor"
              >
                <path d="M12 23c-4.97 0-9-3.58-9-8 0-3.07 2.1-6.13 4.5-8.25.34-.3.87-.05.87.41 0 1.58.89 3.07 2.13 3.84.2.12.45-.05.4-.28-.27-1.12-.2-2.36.3-3.72C12.07 4.63 14.2 2.44 16 1c.3-.24.74-.02.72.36-.1 1.88.42 3.72 1.53 5.14C19.88 8.56 21 10.86 21 13.5c0 5.28-4.03 9.5-9 9.5z" />
              </svg>
              <span className="text-[11px] text-amber-300/80 leading-snug">
                Burn{" "}
                <span className="font-bold text-amber-300">${premiumSymbol}</span> tokens
                to boost your token into the trending section via{" "}
                <Link
                  href="/dex-boost"
                  className="underline underline-offset-2 hover:text-amber-200 transition-colors"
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

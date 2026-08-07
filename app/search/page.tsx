"use client";

import { useSearchParams } from "next/navigation";
import { Suspense, useEffect, useState, useMemo } from "react";
import Image from "next/image";
import Link from "next/link";
import { PairTable } from "@/components/pairs/PairTable";
import { tokenAvatarHue, tokenAvatarLetter } from "@/lib/format";
import { sortPools, type PoolSortBy } from "@/lib/sort-pools";
import { useTokenImages } from "@/lib/token-image-cache";
import type { Pool, Token } from "@/lib/types";
import { tokenDisplayName, encodePoolNameForUrl } from "@/lib/utils";

/* ═══════════════════════════════════════════════════════
   Helpers
   ═══════════════════════════════════════════════════════ */

function shortAddr(addr: string | null | undefined, head = 6, tail = 4): string {
  if (!addr) return "";
  if (addr.length <= head + tail + 3) return addr;
  return `${addr.slice(0, head)}...${addr.slice(-tail)}`;
}

/* ═══════════════════════════════════════════════════════
   Token Avatar
   ═══════════════════════════════════════════════════════ */

function TokenAvatar({
  name,
  image,
  size = 32,
}: {
  name: string;
  image?: string | null;
  size?: number;
}) {
  const [err, setErr] = useState(false);
  const letter = tokenAvatarLetter(name);
  const hue = tokenAvatarHue(name);

  if (image && !err) {
    return (
      <Image
        src={image}
        alt={name}
        width={size}
        height={size}
        unoptimized
        className="rounded-full object-cover bg-muted shrink-0"
        style={{ width: size, height: size }}
        onError={() => setErr(true)}
      />
    );
  }

  return (
    <span
      className="inline-flex items-center justify-center rounded-full text-xs font-bold shrink-0"
      style={{
        width: size,
        height: size,
        backgroundColor: `hsl(${hue} 25% 15%)`,
        color: `hsl(${hue} 50% 65%)`,
      }}
    >
      {letter}
    </span>
  );
}

/* Find the best pool for a token (prefer WETH/ETH/stable quotes) */

/** Check if a token matches one side of a pool (by asset_id, display name, or collection) */
function tokenMatchesPoolSide(token: Token, poolAssetId: string, poolSymbol: string): boolean {
  const tokenId = token.asset_id.toLowerCase();
  const tokenName = tokenDisplayName(token.asset_id).toLowerCase();
  const tokenCol = (token.asset_collection ?? "").toLowerCase();

  if (poolAssetId === tokenId) return true;
  if (poolSymbol === tokenName) return true;
  if (tokenCol && tokenCol !== "token" && tokenCol !== "asset" && poolSymbol === tokenCol) return true;

  return false;
}

function findBestPair(token: Token, pools: Pool[]): Pool | null {
  // Prefer WETH / ETH / USD quote pairs
  const quotePrefs = new Set(["weth", "eth", "usdc", "usdt", "usdg", "dai"]);
  for (const pool of pools) {
    const t0Aid = (pool.token0_asset_id ?? "").toLowerCase();
    const t1Aid = (pool.token1_asset_id ?? "").toLowerCase();
    const s0 = tokenDisplayName(pool.token0).toLowerCase();
    const s1 = tokenDisplayName(pool.token1).toLowerCase();

    const matchesToken0 = tokenMatchesPoolSide(token, t0Aid, s0);
    const matchesToken1 = tokenMatchesPoolSide(token, t1Aid, s1);

    const isQuote0 = quotePrefs.has(s0);
    const isQuote1 = quotePrefs.has(s1);

    if ((matchesToken0 && isQuote1) || (matchesToken1 && isQuote0)) {
      return pool;
    }
  }

  for (const pool of pools) {
    const t0Aid = (pool.token0_asset_id ?? "").toLowerCase();
    const t1Aid = (pool.token1_asset_id ?? "").toLowerCase();
    const s0 = tokenDisplayName(pool.token0).toLowerCase();
    const s1 = tokenDisplayName(pool.token1).toLowerCase();

    if (tokenMatchesPoolSide(token, t0Aid, s0) || tokenMatchesPoolSide(token, t1Aid, s1)) {
      return pool;
    }
  }

  return null;
}

/** Get the token image from a matched pool for a given token */
function getPoolTokenImage(token: Token, pool: Pool): string | null {
  const t0Aid = (pool.token0_asset_id ?? "").toLowerCase();
  const s0 = tokenDisplayName(pool.token0).toLowerCase();

  if (tokenMatchesPoolSide(token, t0Aid, s0)) {
    return pool.token0_image ?? null;
  }
  return pool.token1_image ?? null;
}

/* ═══════════════════════════════════════════════════════
   Token result row
   ═══════════════════════════════════════════════════════ */

/** Resolve the best human-readable name for a token.
 *  Priority: asset_collection > asset_type > tokenDisplayName(asset_id) */
const GENERIC_NAMES = ["token", "asset", "none", "null", "unit", ""];

function resolveTokenName(token: Token): { name: string; ticker: string } {
  const ticker = tokenDisplayName(token.asset_id);

  // Check asset_collection for a real name (e.g. "Benefactor", "MoonLauncher")
  const col = token.asset_collection?.trim();
  if (col && !GENERIC_NAMES.includes(col.toLowerCase()) && col.length <= 30) {
    // If the collection differs from the ticker, show both
    if (col.toLowerCase() !== ticker.toLowerCase()) {
      return { name: col, ticker };
    }
    return { name: col, ticker: "" };
  }

  // Check asset_type
  const typ = token.asset_type?.trim();
  if (typ && !GENERIC_NAMES.includes(typ.toLowerCase()) && typ.length <= 30) {
    if (typ.toLowerCase() !== ticker.toLowerCase()) {
      return { name: typ, ticker };
    }
    return { name: typ, ticker: "" };
  }

  return { name: ticker, ticker: "" };
}

function TokenResultRow({
  token,
  pools,
  resolvedImage,
  poolTokenImages,
}: {
  token: Token;
  pools: Pool[];
  resolvedImage?: string | null;
  poolTokenImages?: Record<string, { image?: string | null }>;
}) {
  const { name, ticker } = resolveTokenName(token);
  const bestPair = findBestPair(token, pools);

  const href = bestPair
    ? `/pair/${encodePoolNameForUrl(bestPair.pool_name)}`
    : `/token/${encodeURIComponent(token.asset_id)}`;

  // Image priority: useTokenImages for this token > pool's cached image > pool field image > dim_asset
  const poolFieldImage = bestPair ? getPoolTokenImage(token, bestPair) : null;
  const poolCachedImage = (() => {
    if (!bestPair || !poolTokenImages) return null;
    // Try to get image via the pool's asset_id for this token
    const t0Aid = bestPair.token0_asset_id;
    const t1Aid = bestPair.token1_asset_id;
    const s0 = tokenDisplayName(bestPair.token0).toLowerCase();
    if (tokenMatchesPoolSide(token, (t0Aid ?? "").toLowerCase(), s0)) {
      return t0Aid ? poolTokenImages[t0Aid]?.image ?? null : null;
    }
    return t1Aid ? poolTokenImages[t1Aid]?.image ?? null : null;
  })();
  const tokenImage = resolvedImage ?? poolCachedImage ?? poolFieldImage ?? token.asset_image ?? null;

  const pairSymbol0 = bestPair ? tokenDisplayName(bestPair.token0) : null;
  const pairSymbol1 = bestPair ? tokenDisplayName(bestPair.token1) : null;

  return (
    <Link
      href={href}
      className="block group"
    >
      <div className="flex items-center gap-3 px-3 py-2.5 rounded-lg transition-all duration-150 hover:bg-primary/[0.04]">
        <TokenAvatar name={name} image={tokenImage} size={32} />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="font-semibold text-sm text-foreground group-hover:text-primary transition-colors">
              {name}
            </span>
            {ticker && (
              <span className="text-[10px] px-1.5 py-[1px] rounded bg-white/[0.06] text-muted-foreground/60 shrink-0 uppercase">
                ${ticker}
              </span>
            )}
            {bestPair && (
              <span className="text-[10px] px-1.5 py-[1px] rounded bg-primary/10 text-primary/70 shrink-0 hidden sm:inline">
                {pairSymbol0} / {pairSymbol1}
              </span>
            )}
          </div>
          {token.asset_address && (
            <p className="text-[10px] font-mono text-muted-foreground/35 mt-0.5">
              {shortAddr(token.asset_address, 8, 6)}
            </p>
          )}
        </div>

        {token.holders != null && (
          <div className="text-right shrink-0 hidden sm:block">
            <p className="text-[9px] text-muted-foreground/35 uppercase tracking-wider">Holders</p>
            <p className="text-[11px] font-medium tabular-nums">{token.holders.toLocaleString()}</p>
          </div>
        )}

        <svg
          className="h-3.5 w-3.5 text-muted-foreground/15 group-hover:text-primary/40 transition-colors shrink-0"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
        >
          <path d="M9 18l6-6-6-6" />
        </svg>
      </div>
    </Link>
  );
}

/* ═══════════════════════════════════════════════════════
   Sort controls (same style as main page PairList)
   ═══════════════════════════════════════════════════════ */

const SORT_OPTIONS: { key: PoolSortBy; label: string }[] = [
  { key: "mcap", label: "Mkt Cap" },
  { key: "tvl", label: "TVL" },
  { key: "volume", label: "Vol 24h" },
  { key: "apr", label: "APR" },
  { key: "reserves", label: "Reserves" },
  { key: "recent", label: "Recent" },
];

/* ═══════════════════════════════════════════════════════
   Main search results
   ═══════════════════════════════════════════════════════ */

function SearchResults() {
  const searchParams = useSearchParams();
  const q = searchParams.get("q") ?? "";
  const [pools, setPools] = useState<Pool[]>([]);
  const [tokens, setTokens] = useState<Token[]>([]);
  const [loading, setLoading] = useState(true);
  const [sortBy, setSortBy] = useState<PoolSortBy>("mcap");

  useEffect(() => {
    if (!q.trim()) {
      setPools([]);
      setTokens([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    fetch(`/api/search?q=${encodeURIComponent(q)}`)
      .then((r) => r.json())
      .then((data) => {
        setPools(data.pools ?? []);
        setTokens(data.tokens ?? []);
      })
      .catch(() => {
        setPools([]);
        setTokens([]);
      })
      .finally(() => setLoading(false));
  }, [q]);

  const sortedPools = useMemo(() => sortPools(pools, sortBy), [pools, sortBy]);

  // Collect asset_ids from tokens AND from pools to fetch images via the shared cache
  const allImageAssetIds = useMemo(() => {
    const ids = new Set<string>();
    for (const t of tokens) ids.add(t.asset_id);
    for (const p of pools) {
      if (p.token0_asset_id) ids.add(p.token0_asset_id);
      if (p.token1_asset_id) ids.add(p.token1_asset_id);
    }
    return Array.from(ids);
  }, [tokens, pools]);
  const tokenImageInfo = useTokenImages(allImageAssetIds);

  /* ─── Empty state ─── */
  if (!q.trim()) {
    return (
      <div className="flex flex-col items-center justify-center py-20 space-y-4">
        <div className="h-14 w-14 rounded-full bg-primary/10 flex items-center justify-center">
          <svg className="h-6 w-6 text-primary/50" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
            <circle cx="11" cy="11" r="8" />
            <path d="M21 21l-4.35-4.35" />
          </svg>
        </div>
        <div className="text-center space-y-1">
          <p className="text-sm text-muted-foreground">
            Search for tokens and pools on Robinhood Chain
          </p>
          <p className="text-xs text-muted-foreground/40">
            Try a ticker like{" "}
            <span className="text-primary/60 font-medium">$NEST</span>, a token
            name, or a contract address
          </p>
        </div>
      </div>
    );
  }

  /* ─── Loading ─── */
  if (loading) {
    return (
      <div className="space-y-1">
        {Array.from({ length: 8 }).map((_, i) => (
          <div key={i} className="h-7 motion-safe:animate-pulse rounded bg-muted/30" />
        ))}
      </div>
    );
  }

  const hasTokens = tokens.length > 0;
  const hasPools = pools.length > 0;
  const noResults = !hasTokens && !hasPools;
  const totalResults = tokens.length + pools.length;

  return (
    <div className="space-y-6">
      {/* Result count */}
      {!noResults && (
        <p className="text-[11px] text-muted-foreground/50">
          {totalResults} result{totalResults !== 1 ? "s" : ""} for &ldquo;
          <span className="text-foreground/70">{q}</span>&rdquo;
        </p>
      )}

      {/* ─── Tokens ─── */}
      {hasTokens && (
        <section>
          <div className="flex items-center gap-2 mb-1.5">
            <h2 className="text-xs font-semibold text-foreground uppercase tracking-wider">
              Tokens
            </h2>
            <span className="text-[10px] text-muted-foreground/40">
              {tokens.length}
            </span>
          </div>
          <div className="rounded border border-border bg-card divide-y divide-border">
            {tokens.map((token) => (
              <TokenResultRow
                key={token.asset_id}
                token={token}
                pools={pools}
                resolvedImage={tokenImageInfo[token.asset_id]?.image}
                poolTokenImages={tokenImageInfo}
              />
            ))}
          </div>
        </section>
      )}

      {/* ─── Pools (same table as main page) ─── */}
      {hasPools && (
        <section>
          <div className="space-y-2">
            <div className="flex items-center gap-2">
              <h2 className="text-xs font-semibold text-foreground uppercase tracking-wider">
                Pools
              </h2>
              <div className="flex items-center gap-1 ml-2">
                {SORT_OPTIONS.map(({ key, label }) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setSortBy(key)}
                    className={`rounded px-2 py-0.5 text-[10px] font-medium transition-colors ${
                      sortBy === key
                        ? "bg-primary/15 text-primary"
                        : "text-muted-foreground hover:bg-accent hover:text-foreground"
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <span className="ml-auto text-[10px] text-muted-foreground/40">
                {pools.length} pair{pools.length !== 1 ? "s" : ""}
              </span>
            </div>
            <PairTable
              pools={sortedPools}
              sortBy={sortBy}
              onSortChange={setSortBy}
            />
          </div>
        </section>
      )}

      {/* ─── No results ─── */}
      {noResults && (
        <div className="flex flex-col items-center justify-center py-16 space-y-3">
          <div className="h-12 w-12 rounded-full bg-muted/20 flex items-center justify-center">
            <svg
              className="h-5 w-5 text-muted-foreground/25"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
            >
              <circle cx="11" cy="11" r="8" />
              <path d="M21 21l-4.35-4.35" />
              <path d="M8 11h6" />
            </svg>
          </div>
          <div className="text-center space-y-1">
            <p className="text-sm text-muted-foreground">
              No results for &ldquo;
              <span className="text-foreground/70">{q}</span>&rdquo;
            </p>
            <p className="text-xs text-muted-foreground/40">
              Try a different ticker, token name, or contract address
            </p>
          </div>
        </div>
      )}
    </div>
  );
}

/* ═══════════════════════════════════════════════════════
   Page
   ═══════════════════════════════════════════════════════ */

function SearchPageInner() {
  const searchParams = useSearchParams();
  const q = searchParams.get("q") ?? "";

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <h1 className="text-xs font-semibold text-foreground uppercase tracking-wider shrink-0">
          Search Results
        </h1>
        {q && (
          <span className="text-xs text-muted-foreground/50 truncate">
            &mdash; {q}
          </span>
        )}
      </div>
      <SearchResults />
    </div>
  );
}

export default function SearchPage() {
  return (
    <Suspense
      fallback={
        <div className="space-y-4">
          <div className="h-4 w-40 rounded bg-muted/30 motion-safe:animate-pulse" />
          <div className="space-y-1">
            {Array.from({ length: 6 }).map((_, i) => (
              <div
                key={i}
                className="h-7 rounded bg-muted/20 motion-safe:animate-pulse"
              />
            ))}
          </div>
        </div>
      }
    >
      <SearchPageInner />
    </Suspense>
  );
}

"use client";

/**
 * PairTable — the Aurora reference table organism (docs/AURORA.md →
 * "Component grammar" → TABLES; built in Wave 1, inherited by every later
 * table). The grammar, in one place:
 *
 *   - row height = var(--row-h): all three densities (comfortable/dense/pit)
 *     re-skin via <html data-density> with zero component forks; cell text
 *     follows var(--table-fs) (12px comfortable / 11px dense+pit)
 *   - sticky solid-card thead; headers are .terminal-title micro-labels;
 *     the active sort shows an 8px ▼ in primary (sortPools is descending)
 *   - numerics: right-aligned .num (Geist Mono, tabular) with fixed decimals
 *   - deltas: lib/market-format's 4-step intensity ladder (chip step is
 *     Comfortable-only; ripping rows carry the raw-hue inset heat edge)
 *   - loading/missing numbers render a muted em dash — never a skeleton
 *   - hover = the machined inset 2px heat edge (.screener-table rules);
 *     resort/data updates SNAP — rows never animate position
 *   - whole row navigates; the pair link is the tab stop and the row shows
 *     an inset focus ring (.pair-table :has rule in globals.css)
 *   - <sm: Dense values are forced and the #/★/pair columns pin left
 *     (globals.css .pair-table mobile block)
 */

import { memo, useEffect, useState, useMemo, useRef } from "react";
import type {
  CSSProperties,
  MouseEvent as ReactMouseEvent,
  ReactNode,
} from "react";
import Image from "next/image";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  EM_DASH,
  formatUsdCompact,
  formatUsdPriceShort,
  toFiniteNumber,
  tokenAccentTriple,
  tokenAvatarLetter,
} from "@/lib/format";
import { deltaCell } from "@/lib/market-format";
import { useEffectiveTableDensity } from "@/lib/hooks/useDensity";
import type { DensityLevel } from "@/lib/density";
import { tokenDisplayName, encodePoolNameForUrl } from "@/lib/utils";
import { useTokenImages, type TokenImgInfo } from "@/lib/token-image-cache";
import { usePriceChanges } from "@/lib/price-change-cache";
import type { PoolSortBy } from "@/lib/sort-pools";
import type { Pool } from "@/lib/types";
import { isPoolTrending } from "@/lib/trending";
import { shouldReversePair } from "@/lib/pair-reverse";
import { useFavorites } from "@/lib/hooks/useFavorites";
import { useLiveTrades, liveTradeKey } from "@/lib/hooks/useLiveTrades";
import { EXPLORER_BASE } from "@/lib/explorer/links";
import { Sparkline } from "@/components/defi/Sparkline";
import { WhenVisible } from "@/components/home/WhenVisible";
import { btnRowAdd, btnSecondary } from "@/components/ui/button-recipes";
import { WETH_ADDRESS } from "@/lib/liquidity/constants";
import { ROBINHOOD_CHAIN_ID } from "@/lib/swap/constants";

const explorerBase =
  EXPLORER_BASE;

/** Extract asset_ids from pool_name */
function poolNameToAssetIds(poolName: string): [string, string] | null {
  const parts = poolName.split("/");
  if (parts.length < 3) return null;
  return [parts[0].replace(/\$/g, "/"), parts[1].replace(/\$/g, "/")];
}

/**
 * Favorites key for a row — the exact key the star column stores via
 * useFavorites: rollup rows key by base-token address (post pair-reversal,
 * matching the row's favKey below), pool rows by pool_name. Exported so list
 * consumers (PairList's favorites-first partition) never fork the keying
 * rules the stars were saved under (First Flight stars use the same key).
 */
export function poolFavoriteKey(pool: Pool, rollupMode: boolean): string {
  const poolExt = pool as Pool & { rollup?: boolean; token_address?: string };
  const isRollup = rollupMode || poolExt.rollup === true;
  if (!isRollup) return pool.pool_name;
  if (poolExt.token_address) return poolExt.token_address;
  const rawId0 = pool.token0_asset_id ?? poolNameToAssetIds(pool.pool_name)?.[0];
  const rawId1 = pool.token1_asset_id ?? poolNameToAssetIds(pool.pool_name)?.[1];
  const reversed = shouldReversePair(
    tokenDisplayName(pool.token0),
    tokenDisplayName(pool.token1)
  );
  return (reversed ? rawId1 : rawId0) ?? pool.pool_name;
}

/** Numbers never skeleton — a muted em dash holds the cell until data lands. */
function Dash() {
  return <span className="text-muted-foreground/50">{EM_DASH}</span>;
}

/** Holds a chart cell's geometry until the row scrolls in — matches Sparkline's
 *  own empty state exactly, so nothing shifts when the line arrives. Shared with
 *  the DeFi pools table so both chart columns idle identically. */
export function SparkPlaceholder() {
  return <div className="rounded bg-muted/30" style={{ width: 80, height: 20 }} aria-hidden />;
}

function TokenIcon({
  symbol,
  imageUrl,
  compact = false,
}: {
  symbol: string;
  imageUrl?: string | null;
  compact?: boolean;
}) {
  const [imgError, setImgError] = useState(false);
  const letter = tokenAvatarLetter(symbol);
  const box = compact ? "h-4 w-4" : "h-5 w-5";
  const px = compact ? 16 : 20;

  if (imageUrl && !imgError) {
    return (
      <Image
        src={imageUrl}
        alt={symbol}
        width={px}
        height={px}
        className={`${box} flex-shrink-0 rounded-full object-cover`}
        onError={() => setImgError(true)}
        unoptimized
      />
    );
  }

  // Letter fallback rides the per-token identity var (clamped by
  // tokenAccentTriple) instead of raw hsl() literals — market objects stay
  // round and token-tinted, chrome tokens stay untouched.
  return (
    <span
      className={`inline-flex ${box} flex-shrink-0 items-center justify-center rounded-full bg-token-accent/20 text-token-accent ${
        compact ? "text-[8px]" : "text-[9px]"
      } font-bold`}
      style={{ "--token-accent": tokenAccentTriple(symbol) } as CSSProperties}
    >
      {letter}
    </span>
  );
}

function shortPoolAddr(addr: string): string {
  if (addr.length < 12) return addr;
  return `${addr.slice(0, 6)}…${addr.slice(-4)}`;
}

/** Fee in hundredths of a bip → display like 0.3% */
function formatFeeBps(fee: number | null | undefined): string | null {
  if (fee == null || !Number.isFinite(fee) || fee <= 0) return null;
  const pct = fee / 10_000;
  if (pct >= 1) return `${pct.toFixed(0)}%`;
  if (pct >= 0.1) return `${pct.toFixed(1)}%`;
  return `${pct.toFixed(2)}%`;
}

function poolMeta(pool: Pool): {
  version: string | null;
  feeLabel: string | null;
  address: string | null;
  dex: string | null;
} {
  const ext = pool as Pool & {
    pool_version?: string | null;
    labels?: string[] | null;
    dex_id?: string | null;
  };
  const address =
    (pool.pool_hash && /^0x[a-fA-F0-9]{40}$/i.test(pool.pool_hash)
      ? pool.pool_hash
      : null) ||
    (/^0x[a-fA-F0-9]{40}$/i.test(pool.pool_name) ? pool.pool_name : null);

  let version = ext.pool_version ?? null;
  if (!version && Array.isArray(ext.labels)) {
    if (ext.labels.includes("v4")) version = "V4";
    else if (ext.labels.includes("v3")) version = "V3";
    else if (ext.labels.includes("v2")) version = "V2";
  }

  const feeLabel = formatFeeBps(pool.fee);
  const dexRaw = ext.dex_id?.replace(/^robinhood[_-]?/i, "") ?? null;
  const dex = dexRaw
    ? dexRaw.replace(/[_-]/g, " ").replace(/\b\w/g, (c) => c.toUpperCase())
    : null;

  return { version, feeLabel, address, dex };
}

type PairTableProps = {
  pools: Pool[];
  sortBy: PoolSortBy;
  onSortChange: (by: PoolSortBy) => void;
  /**
   * Denser layout for embedded previews (home widgets): fixed pit-tier rows,
   * smaller type and icons, and the Pool + TVL columns dropped. Embedded
   * previews are not density-governed — the page tables are.
   */
  compact?: boolean;
  /** One row per token — links go to /token, pool column shows pool count. */
  rollupMode?: boolean;
  /**
   * Adds the Chart + Trade columns that the DeFi pools table carries — a 1D
   * sparkline and the Swap/Add row actions. Opt-in because the narrow consumers
   * (search results, the My Nest board, compact strips) have no room for them.
   * Ignored when `compact`.
   */
  showActions?: boolean;
  /**
   * Drop the table's own card ground and border — for when a parent already
   * paints one. ONE GROUND PER SURFACE: since every card surface went
   * translucent (bg-card/75, 2026-08-26), a table painting its own card
   * inside a widget frame stacked two 75% layers into ~94% and made the Live
   * DEX widget visibly heavier than its neighbours (owner report).
   */
  flush?: boolean;
};

/** Swap deep link — mirrors DefiClient.swapHref so both tables land alike. */
function swapHref(tokenAddress: string): string {
  const isWeth = tokenAddress.toLowerCase() === WETH_ADDRESS.toLowerCase();
  const q = new URLSearchParams({
    chainId: String(ROBINHOOD_CHAIN_ID),
    tokenOut: isWeth ? "0x0000000000000000000000000000000000000000" : tokenAddress,
  });
  return `/swap?${q.toString()}`;
}

/** Plain (non-sortable) header cell — .terminal-title furniture. */
function Th({
  children,
  align = "left",
  compact = false,
  className = "",
  title,
}: {
  children?: ReactNode;
  align?: "left" | "right" | "center";
  compact?: boolean;
  className?: string;
  title?: string;
}) {
  const alignCls =
    align === "right" ? "text-right" : align === "center" ? "text-center" : "text-left";
  return (
    <th
      className={`terminal-title ${compact ? "h-7" : "h-8"} px-2 align-middle font-medium whitespace-nowrap ${alignCls} ${className}`}
      title={title}
    >
      {children}
    </th>
  );
}

/** Sortable header cell — same voice, plus the 8px ▼ in primary when active. */
function ColHeader({
  label,
  sortKey,
  current,
  onSort,
  compact = false,
}: {
  label: string;
  sortKey: PoolSortBy;
  current: PoolSortBy;
  onSort: (by: PoolSortBy) => void;
  compact?: boolean;
}) {
  const active = current === sortKey;
  return (
    <th
      className={`terminal-title ${compact ? "h-7" : "h-8"} px-2 align-middle text-right font-medium whitespace-nowrap`}
      aria-sort={active ? "descending" : undefined}
    >
      <button
        type="button"
        onClick={() => onSort(sortKey)}
        data-active={active || undefined}
        className="inline-flex items-center gap-0.5 align-middle transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
      >
        {label}
        {active && (
          <span aria-hidden className="text-[8px] leading-none text-primary">
            ▼
          </span>
        )}
      </button>
    </th>
  );
}

/* ─── Launchpad status pill — same vocabulary as the launches pages ─── */
function LaunchpadBadge({ graduated }: { graduated: boolean }) {
  return (
    <span
      className={`shrink-0 rounded-full px-1 py-px text-[9px] font-semibold ${
        graduated
          ? "bg-positive/[0.12] text-positive-text"
          : "bg-heat/[0.12] text-heat"
      }`}
      title={
        graduated
          ? "Graduated from the launchpad"
          : "Still bonding on the launchpad"
      }
    >
      {graduated ? "Graduated" : "Live"}
    </span>
  );
}

/* ─── Favorites star ─── */
function StarButton({ active, onClick }: { active: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onClick();
      }}
      className={`inline-flex items-center justify-center p-1.5 transition-colors duration-150 ${
        active ? "text-gold" : "text-muted-foreground/30 hover:text-primary/60"
      }`}
      title={active ? "Remove from favorites" : "Add to favorites"}
      aria-label={active ? "Remove from favorites" : "Add to favorites"}
      aria-pressed={active}
    >
      <svg
        width="14"
        height="14"
        viewBox="0 0 24 24"
        fill={active ? "currentColor" : "none"}
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
      </svg>
    </button>
  );
}

/* ─── Memoized row plumbing ─── */

/**
 * Shallow record equality — the gate useStableRecord pins identity with.
 * The lookup records here never store undefined values, so an own-key +
 * Object.is sweep is exact. Exported for the colocated test.
 */
export function recordsShallowEqual<T>(
  a: Record<string, T>,
  b: Record<string, T>
): boolean {
  if (a === b) return true;
  const aKeys = Object.keys(a);
  if (aKeys.length !== Object.keys(b).length) return false;
  for (const key of aKeys) {
    if (!Object.is(a[key], b[key])) return false;
  }
  return true;
}

/**
 * Pin a lookup record's identity while its contents are unchanged.
 * useTokenImages/usePriceChanges rebuild their result object on EVERY parent
 * render, which would defeat PairRow's memo on exactly the renders it exists
 * to skip (flash batches in/out, favorite toggles). Cache writes always store
 * fresh values, so the shallow compare is exact; the render-phase ref write
 * is the usual stable-value pattern and is idempotent under StrictMode.
 */
function useStableRecord<T>(record: Record<string, T>): Record<string, T> {
  const ref = useRef(record);
  if (!recordsShallowEqual(ref.current, record)) ref.current = record;
  return ref.current;
}

type PairRowProps = {
  pool: Pool;
  idx: number;
  /** poolFavoriteKey(pool, rollupMode) — computed once per pools payload. */
  favKey: string;
  isFavorite: boolean;
  /** This row is mid trade-flash. A per-row boolean, never the Set — a Set
   *  prop would re-render all ~100 rows on every flash batch. */
  flashing: boolean;
  compact: boolean;
  rollupMode: boolean;
  withActions: boolean;
  rowH: string;
  ladderDensity: DensityLevel;
  tokenInfo: Record<string, TokenImgInfo>;
  priceChanges: Record<string, number>;
  launchpadStatus: Record<string, string>;
  onToggleFavorite: (key: string) => void;
  router: ReturnType<typeof useRouter>;
};

/**
 * One screener row behind React.memo. The table's own state churns every
 * poll cycle — flash batch in, batched clear out ~1.2s later, plus favorite
 * toggles and the launchpad fetch landing — and the old inline rows re-ran
 * every row's derivation (poolMeta's address regexes, pair reversal, the
 * price fallback math) times ~100 rows per churn. Behind the memo, a churn
 * re-renders only the rows whose props changed. Every prop is chosen to be
 * identity-stable across those churns: pool/idx come off the pools array
 * (new only when a fresh payload lands), flashing/isFavorite/favKey are
 * per-row primitives, tokenInfo/priceChanges are pinned by useStableRecord,
 * launchpadStatus is set once, and onToggleFavorite/router are stable
 * (useFavorites' own useCallback; the app-router instance).
 */
const PairRow = memo(function PairRow({
  pool,
  idx,
  favKey,
  isFavorite,
  flashing,
  compact,
  rollupMode,
  withActions,
  rowH,
  ladderDensity,
  tokenInfo,
  priceChanges,
  launchpadStatus,
  onToggleFavorite,
  router,
}: PairRowProps) {
  const poolExt = pool as Pool & {
    market_cap_usd?: number | null;
    fdv_usd?: number | null;
    price_usd?: number | null;
    price_change_24h?: number | null;
    rollup?: boolean;
    pool_count?: number;
    token_address?: string;
    primary_pool?: string;
  };
  const isRollup = rollupMode || poolExt.rollup === true;
  const rawSymbol0 = tokenDisplayName(pool.token0);
  const rawSymbol1 = tokenDisplayName(pool.token1);
  const volume24h = toFiniteNumber(pool.volume_24h_usd);
  const tvl = toFiniteNumber(pool.tvl_usd);
  const mcap =
    toFiniteNumber(poolExt.market_cap_usd) ??
    toFiniteNumber(poolExt.fdv_usd);
  const meta = poolMeta(pool);

  // Resolve asset IDs
  const rawId0 = pool.token0_asset_id ?? poolNameToAssetIds(pool.pool_name)?.[0];
  const rawId1 = pool.token1_asset_id ?? poolNameToAssetIds(pool.pool_name)?.[1];

  // Images
  const rawImg0 = pool.token0_image ?? (rawId0 ? tokenInfo[rawId0]?.image : null) ?? null;
  const rawImg1 = pool.token1_image ?? (rawId1 ? tokenInfo[rawId1]?.image : null) ?? null;

  // ── Pair reversal: put quote (WETH/stable) second when needed ──
  const reversed = shouldReversePair(rawSymbol0, rawSymbol1);
  const symbol0 = reversed ? rawSymbol1 : rawSymbol0;
  const symbol1 = reversed ? rawSymbol0 : rawSymbol1;
  const img0 = reversed ? rawImg1 : rawImg0;
  const img1 = reversed ? rawImg0 : rawImg1;
  const id0 = reversed ? rawId1 : rawId0;
  const id1 = reversed ? rawId0 : rawId1;

  const tokenAddress = poolExt.token_address ?? id0 ?? pool.pool_name;
  const pairHref = isRollup
    ? `/token/${encodeURIComponent(tokenAddress)}`
    : `/pair/${encodePoolNameForUrl(pool.pool_name)}`;

  // Price: prefer DexScreener USD price, then token image cache / derived
  const token0PriceUsd = id0 ? tokenInfo[id0]?.price_usd ?? null : null;
  const token1PriceUsd = id1 ? tokenInfo[id1]?.price_usd ?? null : null;
  const priceFromOverview = toFiniteNumber(pool.price_token1_per_token0);
  const price =
    toFiniteNumber(poolExt.price_usd) ??
    token0PriceUsd ??
    (reversed && priceFromOverview != null && priceFromOverview > 0 && token1PriceUsd != null
      ? (1 / priceFromOverview) * token1PriceUsd
      : (!reversed && priceFromOverview != null && token1PriceUsd != null
        ? priceFromOverview * token1PriceUsd
        : null));

  // 24h price change — prefer pool field (same Nest source); API fills gaps only.
  const change24h =
    poolExt.price_change_24h != null && Number.isFinite(Number(poolExt.price_change_24h))
      ? Number(poolExt.price_change_24h)
      : id0
        ? priceChanges[id0] ?? priceChanges[id0.toLowerCase()] ?? null
        : null;

  // Delta ladder: text + tokens for the cell, heat edge for the row.
  const delta = deltaCell(change24h, { density: ladderDensity });

  // Launchpad graduation status from /api/launchpad-status. Only the two
  // states the launchpad actually reports get a badge — anything else
  // (including a token that never launched there) renders nothing.
  const lpStatus0 = id0 ? launchpadStatus[id0] : undefined;
  const lpStatus1 = id1 ? launchpadStatus[id1] : undefined;
  const graduated = lpStatus0 === "Finished" || lpStatus1 === "Finished";
  const onLaunchpad = lpStatus0 === "Ongoing" || lpStatus1 === "Ongoing";

  // Row actions (Chart/Trade). A rollup row's chart and liquidity
  // target is its deepest pool; a pool row is already one.
  const actionPool = (isRollup ? poolExt.primary_pool : null) ?? meta.address;
  const sparkPoolId = actionPool ?? pool.pool_name;
  const swapTarget = /^0x[a-fA-F0-9]{40}$/.test(tokenAddress)
    ? tokenAddress
    : null;

  // Whole-row navigation; inner links/buttons keep their own
  // behavior (star, explorer address) — clicks on them bail here.
  const handleRowClick = (e: ReactMouseEvent<HTMLTableRowElement>) => {
    if (e.defaultPrevented) return;
    if ((e.target as HTMLElement).closest("a,button")) return;
    router.push(pairHref);
  };

  return (
    <tr
      className={["group cursor-pointer", rowH, flashing ? "animate-trade-flash" : "", delta.rowEdgeClass]
        .filter(Boolean)
        .join(" ")}
      onClick={handleRowClick}
    >
      <td className="num px-2 py-0 text-muted-foreground/50 whitespace-nowrap">{idx + 1}</td>
      <td className="px-1 py-0 text-center whitespace-nowrap">
        <StarButton active={isFavorite} onClick={() => onToggleFavorite(favKey)} />
      </td>
      <td className="px-2 py-0 whitespace-nowrap">
        <Link
          href={pairHref}
          className="row-link group/pair flex items-center gap-1.5 text-foreground transition-colors focus-visible:outline-none"
        >
          <span className="flex -space-x-1">
            <TokenIcon symbol={symbol0} imageUrl={img0} compact={compact} />
            <TokenIcon symbol={symbol1} imageUrl={img1} compact={compact} />
          </span>
          <span className="pair-label font-semibold transition-colors">{symbol0}</span>
          <span className="text-muted-foreground/60">/</span>
          <span className="pair-label font-semibold transition-colors">{symbol1}</span>
          {isPoolTrending(pool.pool_name) && (
            <span className="text-[10px] ml-0.5" title="Trending">🔥</span>
          )}
          {(graduated || onLaunchpad) && <LaunchpadBadge graduated={graduated} />}
        </Link>
      </td>
      {/* Pool identity — per-pool address, or pool count in rollup mode */}
      {!compact && (
        <td className="px-2 py-0 whitespace-nowrap">
          {isRollup ? (
            <span
              className="num text-[10px] text-muted-foreground"
              title={`${poolExt.pool_count ?? 1} WETH pool${(poolExt.pool_count ?? 1) !== 1 ? "s" : ""}`}
            >
              {(poolExt.pool_count ?? 1) === 1 ? "1 pool" : `${poolExt.pool_count} pools`}
            </span>
          ) : meta.address ? (
            <div className="flex items-center gap-1.5 min-w-0">
              {meta.version && (
                <span
                  className="shrink-0 rounded border border-border/80 bg-muted/40 px-1 py-px text-[9px] font-semibold uppercase tracking-wide text-muted-foreground"
                  title={meta.dex ? `${meta.dex} ${meta.version}` : meta.version}
                >
                  {meta.version}
                </span>
              )}
              {meta.feeLabel && meta.version !== "V2" && (
                <span
                  className="num shrink-0 text-[9px] text-muted-foreground/80"
                  title="Pool fee tier"
                >
                  {meta.feeLabel}
                </span>
              )}
              {explorerBase ? (
                <a
                  href={`${explorerBase}/address/${encodeURIComponent(meta.address)}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={(e) => e.stopPropagation()}
                  className="font-mono text-[10px] text-muted-foreground hover:text-primary transition-colors"
                  title={meta.address}
                >
                  {shortPoolAddr(meta.address)}
                </a>
              ) : (
                <span
                  className="font-mono text-[10px] text-muted-foreground"
                  title={meta.address}
                >
                  {shortPoolAddr(meta.address)}
                </span>
              )}
            </div>
          ) : (
            <Dash />
          )}
        </td>
      )}
      {/* Price — fixed decimals, mono, right-aligned */}
      <td className="num px-2 py-0 text-right whitespace-nowrap">
        {price != null ? (
          <span className="text-foreground">{formatUsdPriceShort(price)}</span>
        ) : (
          <Dash />
        )}
      </td>
      {/* 24H% delta through the intensity ladder */}
      <td className="num px-2 py-0 text-right whitespace-nowrap">
        <span className={delta.className}>{delta.text}</span>
      </td>
      {/* Volume 24h */}
      <td className="num px-2 py-0 text-right whitespace-nowrap">
        {volume24h != null && volume24h > 0 ? (
          <span className="text-foreground">{formatUsdCompact(volume24h)}</span>
        ) : (
          <Dash />
        )}
      </td>
      {/* Market Cap */}
      <td className="num px-2 py-0 text-right whitespace-nowrap">
        {mcap != null && mcap > 0 ? (
          <span className="text-foreground">{formatUsdCompact(mcap)}</span>
        ) : (
          <Dash />
        )}
      </td>
      {/* TVL */}
      {!compact && (
        <td className="num px-2 py-0 text-right whitespace-nowrap">
          {tvl != null && tvl > 0 ? (
            <span className="text-foreground">{formatUsdCompact(tvl)}</span>
          ) : (
            <Dash />
          )}
        </td>
      )}
      {/* Phone-only: price + 24h in their own column LEFT of the
          sparkline, so Swap keeps the far-right edge (owner ruling
          2026-08-21, second pass -- the first cut sat the numbers
          inside the trade cell, right of Swap). Same values, same
          intensity ladder as the full-width columns. */}
      {withActions && (
        <td className="num px-2 py-0 text-right whitespace-nowrap md:hidden">
          {price != null ? (
            <span className="block text-[11px] leading-tight text-foreground">
              {formatUsdPriceShort(price)}
            </span>
          ) : (
            <Dash />
          )}
          <span className={`block text-[10px] leading-tight ${delta.className}`}>
            {delta.text}
          </span>
        </td>
      )}
      {/* Chart — 1D sparkline, same organism as the DeFi pools table.
          Gated on visibility: a 100-row screener would otherwise
          either blank every row past an arbitrary cut-off or fire 100
          candle requests at once (the endpoint is per-minute
          budgeted; see components/defi/Sparkline.tsx). */}
      {withActions && (
        <td className="px-2 py-0 max-md:pl-1 max-md:pr-0">
          <div className="flex justify-end">
            <WhenVisible fallback={<SparkPlaceholder />} minHeight={20}>
              <Sparkline
                poolId={sparkPoolId}
                positive={
                  delta.direction === "flat" ? null : delta.direction === "up"
                }
                width={80}
                height={20}
              />
            </WhenVisible>
          </div>
        </td>
      )}
      {/* Trade — row actions. Both are links, so the row's own
          click handler stands down (it bails inside a,button). */}
      {withActions && (
        <td className="px-2 py-0 whitespace-nowrap max-md:pl-1">
          <div className="flex items-center justify-end gap-1.5">
            {swapTarget ? (
              <Link
                href={swapHref(swapTarget)}
                className={`${btnSecondary} h-6 px-2 text-[11px]`}
              >
                Swap
              </Link>
            ) : null}
            {actionPool ? (
              <Link
                href={`/defi?pool=${encodeURIComponent(actionPool)}`}
                className={`${btnRowAdd} h-6 px-2 text-[11px] max-md:hidden`}
                title="Add liquidity to this pool"
              >
                Add
              </Link>
            ) : null}
          </div>
        </td>
      )}
    </tr>
  );
});

export function PairTable({
  pools,
  sortBy,
  onSortChange,
  compact = false,
  rollupMode = false,
  showActions = false,
  flush = false,
}: PairTableProps) {
  const withActions = showActions && !compact;
  const router = useRouter();
  const [launchpadStatus, setLaunchpadStatus] = useState<Record<string, string>>({});
  const { favorites, toggleFavorite } = useFavorites();

  // Effective density for the delta ladder's chip step (DECISION D5). Row
  // geometry needs no JS — it rides var(--row-h). Embedded previews are
  // always pit-tier.
  const density = useEffectiveTableDensity();
  const ladderDensity = compact ? "pit" : density;

  // Row height: density var for page tables; fixed 24px for embedded strips.
  const rowH = compact ? "h-6" : "h-[var(--row-h)]";

  // Only enrich IDs that are missing image/price on the pool payload.
  const missingImageOrPriceIds = useMemo(() => {
    const ids = new Set<string>();
    for (const pool of pools) {
      const ext = pool as Pool & { price_usd?: number | null };
      const id0 = pool.token0_asset_id ?? poolNameToAssetIds(pool.pool_name)?.[0];
      const id1 = pool.token1_asset_id ?? poolNameToAssetIds(pool.pool_name)?.[1];
      if (id0 && (!pool.token0_image || ext.price_usd == null)) ids.add(id0);
      if (id1 && !pool.token1_image) ids.add(id1);
    }
    return Array.from(ids);
  }, [pools]);

  // Identity-pinned: the cache hooks rebuild their result object every
  // render, which would break every PairRow memo bailout. See useStableRecord.
  const tokenInfo = useStableRecord(useTokenImages(missingImageOrPriceIds));

  // Fetch launchpad graduation status
  useEffect(() => {
    fetch("/api/launchpad-status")
      .then((r) => (r.ok ? r.json() : {}))
      .then((data: Record<string, string>) => setLaunchpadStatus(data))
      .catch(() => {});
  }, []);

  // ── Live trade flash: shared poller (same feed as LatestTradeWidget) ──
  const liveTrades = useLiveTrades();
  // Pools whose flash animation is currently running; the flash effect clears
  // each batch in one timeout so the next trade can re-trigger the animation.
  const [flashPools, setFlashPools] = useState<Set<string>>(new Set());
  const knownTradeKeysRef = useRef<Set<string>>(new Set());
  const isFirstTradeLoad = useRef(true);

  useEffect(() => {
    if (liveTrades.length === 0) return;

    if (!isFirstTradeLoad.current) {
      const newPools = new Set<string>();
      for (const t of liveTrades) {
        const key = liveTradeKey(t);
        if (!knownTradeKeysRef.current.has(key) && typeof t._pool_name === "string") {
          newPools.add(t._pool_name);
        }
      }
      if (newPools.size > 0) {
        setFlashPools((prev) => {
          const next = new Set(prev);
          for (const pn of newPools) next.add(pn);
          return next;
        });
        // One batched clear per poll tick (LatestTradeWidget's pattern), just
        // past the 1.2s trade-flash animation. Clearing per row from
        // onAnimationEnd fired N discrete setState calls in a burst that React
        // doesn't batch — N full re-renders of the table every poll cycle.
        const timeout = setTimeout(() => {
          setFlashPools((prev) => {
            const next = new Set(prev);
            for (const pn of newPools) next.delete(pn);
            return next;
          });
        }, 1_250);
        const nextKeys = new Set<string>();
        for (const t of liveTrades) nextKeys.add(liveTradeKey(t));
        knownTradeKeysRef.current = nextKeys;
        return () => clearTimeout(timeout);
      }
    }

    const nextKeys = new Set<string>();
    for (const t of liveTrades) nextKeys.add(liveTradeKey(t));
    knownTradeKeysRef.current = nextKeys;
    isFirstTradeLoad.current = false;
  }, [liveTrades]);

  // Gap-fill %24h only when the pool row lacks price_change_24h.
  const missingPriceChangeIds = useMemo(() => {
    const ids = new Set<string>();
    for (const pool of pools) {
      const ext = pool as Pool & { price_change_24h?: number | null };
      if (ext.price_change_24h != null && Number.isFinite(Number(ext.price_change_24h))) {
        continue;
      }
      const s0 = tokenDisplayName(pool.token0);
      const s1 = tokenDisplayName(pool.token1);
      const reversed = shouldReversePair(s0, s1);
      const id0 = pool.token0_asset_id ?? poolNameToAssetIds(pool.pool_name)?.[0];
      const id1 = pool.token1_asset_id ?? poolNameToAssetIds(pool.pool_name)?.[1];
      const displayBaseId = reversed ? id1 : id0;
      if (displayBaseId) ids.add(displayBaseId);
    }
    return Array.from(ids);
  }, [pools]);

  const priceChanges = useStableRecord(usePriceChanges(missingPriceChangeIds));

  // Favorites keys, once per pools payload — the shared helper so the star
  // column and list-level favorites partitions can never drift apart. favKey
  // doubles as the row key: for pool rows it IS pool_name, and for rollup
  // rows it derives token_address ?? base id ?? pool_name exactly as the old
  // inline rowKey did.
  const favKeys = useMemo(
    () => pools.map((pool) => poolFavoriteKey(pool, rollupMode)),
    [pools, rollupMode]
  );

  // Mobile: the table is wider than the phone, and the interesting end -- the
  // sparkline + Swap/Add -- is the RIGHT end (owner ruling 2026-08-21), so the
  // view opens there. A slim indicator under the table keeps the sideways
  // scroll visible at all: iOS auto-hides overlay scrollbars and ignores
  // ::-webkit-scrollbar, so a native bar cannot be relied on to exist.
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const thumbRef = useRef<HTMLDivElement | null>(null);
  const openedRightRef = useRef(false);

  const syncScrollHint = () => {
    const el = scrollRef.current;
    const track = trackRef.current;
    const thumb = thumbRef.current;
    if (!el || !track || !thumb) return;
    const max = el.scrollWidth - el.clientWidth;
    if (max <= 1) {
      track.style.display = "none";
      return;
    }
    track.style.display = "";
    const widthPct = Math.max(12, (el.clientWidth / el.scrollWidth) * 100);
    thumb.style.width = `${widthPct}%`;
    // translateX % is relative to the THUMB's own width: full travel spans
    // (100 - widthPct)% of the track = (100-w)/w thumb-widths.
    const travel = ((100 - widthPct) / widthPct) * 100;
    thumb.style.transform = `translateX(${(el.scrollLeft / max) * travel}%)`;
  };

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const layout = () => {
      if (
        !openedRightRef.current &&
        el.scrollWidth > el.clientWidth &&
        window.matchMedia("(max-width: 767px)").matches
      ) {
        // Once, the first time the table actually overflows: open at the
        // action end. A ref, not state -- the user's own scrolling must
        // never be yanked back by a later relayout.
        openedRightRef.current = true;
        el.scrollLeft = el.scrollWidth;
      }
      syncScrollHint();
    };
    layout();
    // Content width changes as rows stream in; the scroller's own box does
    // not. Watch the <table>, not the scroller.
    const table = el.querySelector("table");
    const ro =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(layout) : null;
    if (table && ro) ro.observe(table);
    return () => ro?.disconnect();
  }, []);

  return (
    <div>
    <div
      ref={scrollRef}
      onScroll={syncScrollHint}
      className={`overflow-x-auto ${
        flush ? "" : "rounded border border-border bg-card"
      }`}
    >
      <table
        className={`pair-table screener-table w-full ${
          compact ? "text-[10px]" : "text-[length:var(--table-fs)]"
        }`}
      >
        <thead>
          <tr className="border-b border-border">
            <Th compact={compact} className="w-8">#</Th>
            <Th
              compact={compact}
              align="center"
              className="w-8 !px-1"
              title="Favorites — connect wallet to sync across devices (coming soon)"
            >
              <svg
                width="12"
                height="12"
                viewBox="0 0 24 24"
                fill="currentColor"
                stroke="currentColor"
                className="inline text-gold"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
              </svg>
            </Th>
            <Th compact={compact}>Pair</Th>
            {!compact && (
              <Th
                compact={compact}
                title={
                  rollupMode
                    ? "Number of WETH pools for this token"
                    : "Liquidity pool contract — distinguishes multiple pools for the same tokens"
                }
              >
                {rollupMode ? "Pools" : "Pool"}
              </Th>
            )}
            <Th compact={compact} align="right">Price</Th>
            <Th compact={compact} align="right">%24H</Th>
            <ColHeader label="Vol 24h" sortKey="volume" current={sortBy} onSort={onSortChange} compact={compact} />
            <ColHeader label="Mkt Cap" sortKey="mcap" current={sortBy} onSort={onSortChange} compact={compact} />
            {!compact && (
              <ColHeader label="TVL" sortKey="tvl" current={sortBy} onSort={onSortChange} compact={compact} />
            )}
            {withActions && (
              <>
                <Th align="right" className="md:hidden">Price</Th>
                <Th align="right">Chart</Th>
                <Th align="right">Trade</Th>
              </>
            )}
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {pools.map((pool, idx) => (
            <PairRow
              // Stable key + class toggle: baking the flash counter into the
              // key remounted the whole row (incl. both token Images) on
              // every live trade just to restart a CSS animation.
              key={favKeys[idx]}
              pool={pool}
              idx={idx}
              favKey={favKeys[idx]}
              isFavorite={favorites.has(favKeys[idx])}
              flashing={flashPools.has(pool.pool_name)}
              compact={compact}
              rollupMode={rollupMode}
              withActions={withActions}
              rowH={rowH}
              ladderDensity={ladderDensity}
              tokenInfo={tokenInfo}
              priceChanges={priceChanges}
              launchpadStatus={launchpadStatus}
              onToggleFavorite={toggleFavorite}
              router={router}
            />
          ))}
        </tbody>
      </table>
    </div>
    {/* Sideways-scroll indicator (mobile). aria-hidden: it mirrors scroll
        state; assistive tech gets the real scroller. JS hides the track
        whenever the table fits. */}
    <div
      ref={trackRef}
      aria-hidden
      className="mt-1 h-1.5 overflow-hidden rounded bg-border/60 md:hidden"
    >
      <div ref={thumbRef} className="h-full rounded bg-muted-foreground/90" />
    </div>
    </div>
  );
}

"use client";

/**
 * THE ROOST (/leaderboards) — the one loud brand room (docs/AURORA.md →
 * "New features" P1). Rank numerals are the platform's single sanctioned
 * Clash-Display data surface (font-display, ≥20px — this file is enumerated
 * in scripts/aurora-lint.mjs's leash allowlist); the top three perch as gold
 * egg-dots on a shared hairline (egg-dots are rank instruments here, per the
 * brand law). Rows are fixed 48px loud-room rows on the .screener-table
 * organism chrome (hairlines, hover heat edge, snap updates) — the room is
 * deliberately NOT density-managed, so the delta ladder runs its full
 * comfortable 4 steps.
 *
 * REAL DATA ONLY — every tab is wired to a feed that exists today:
 *   Movers      · the shared pools cache (/api/pools rollup, 30s TTL):
 *                 top tokens by |24h Δ|; sparklines ride the existing
 *                 /api/candles endpoint via the shared <Sparkline>.
 *                 WEEKLY IS DELIBERATELY OMITTED: no real 7d price-change
 *                 field exists (pool rollups carry price_change_24h only;
 *                 volume_7d_usd is null from the nest adapter) — a weekly
 *                 tab would be a fabricated leaderboard. Re-confirmed at
 *                 Wave 6 close: blockchain/types/pool.ts declares the field
 *                 but BOTH adapters (nest-indexer.ts, dexscreener-indexer.ts)
 *                 emit `volume_7d_usd: null` — Weekly stays omitted until an
 *                 adapter delivers real 7d data.
 *   Whales      · the shared live-trades window (the Tape's own feed),
 *                 aggregated by trader wallet and labeled with the honest
 *                 window ("last N prints").
 *   Top pools   · /api/defi-pools fee-APR estimates (24h volume basis).
 * No new backend endpoints; numbers land as em dashes until real data does.
 */

import { useEffect, useMemo, useState } from "react";
import type { CSSProperties, MouseEvent as ReactMouseEvent } from "react";
import Image from "next/image";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { WidgetDataAge } from "@/components/mynest/WidgetDataAge";
import {
  TopTradersBoard,
  getTopTradersLastFetch,
} from "@/components/leaderboards/TopTradersBoard";
import { EmptyState, ErrorState } from "@/components/explorer/ui/primitives";
import { Sparkline } from "@/components/defi/Sparkline";
import {
  getPoolsLastUpdated,
  usePoolsData,
} from "@/lib/hooks/usePoolsData";
import {
  getLiveTradesLastFetch,
  useLiveTrades,
} from "@/lib/hooks/useLiveTrades";
import {
  isWalletAddress,
  poolTokenHits,
  shortHex,
  type PoolTokenHit,
} from "@/components/palette/palette-data";
import { dedupeTrades, traderWallet } from "@/lib/trade-display";
import { deltaCell } from "@/lib/market-format";
import {
  EM_DASH,
  formatAprPercent,
  formatUsdCompact,
  formatUsdCompactCents,
  formatUsdPriceShort,
  toFiniteNumber,
  tokenAccentTriple,
  tokenAvatarLetter,
} from "@/lib/format";
import { encodePoolNameForUrl } from "@/lib/utils";
import { formatFeePercent } from "@/lib/liquidity/constants";
import { explorerAddressUrl } from "@/lib/explorer/links";
import type { DefiPoolDto } from "@/blockchain/interfaces/indexer-port";

type RoostTab = "movers" | "traders" | "whales" | "pools";

const MOVERS_LIMIT = 20;
const WHALES_LIMIT = 10;
const POOLS_LIMIT = 20;
/** Sparkline candle fetches only for the loud top of the board. */
const SPARK_ROWS = 12;

/** Pools cache TTL is 30s (usePoolsData); 1.5× = one missed refresh is stale. */
const POOLS_BUDGET_MS = 45_000;
/** Trades poll is 15s; 2 missed rounds reads as stale (Live Feed's budget). */
const TRADES_BUDGET_MS = 30_000;
/** One-shot APR fetch; anything older than 2 minutes is honestly stale. */
const DEFI_BUDGET_MS = 120_000;

/** Epoch ms of this page's last successful /api/defi-pools payload — module
 * stamp read by the header data-age tick via getter (the LiveFeedClient /
 * DefiClient fetch-site pattern). */
let roostDefiLastFetchMs: number | null = null;
export function getRoostDefiLastFetch(): number | null {
  return roostDefiLastFetchMs;
}

/* ── Shared organism bits ─────────────────────────────────────────────── */

/**
 * The perch: one continuous hairline down the rank column; the top three
 * perch on it as 6px gold egg-dots. Rank numerals are Clash Display at 22px
 * (the leash's enumerated leaderboard surface) — numerals stay foreground;
 * gold belongs to the dots and the ×-multiplier register only.
 */
function PerchRank({ rank }: { rank: number }) {
  return (
    <div className="relative flex h-12 items-center">
      <span aria-hidden className="absolute inset-y-0 left-[7px] w-px bg-border" />
      {rank <= 3 && (
        <span
          aria-hidden
          className="absolute left-[4.5px] top-1/2 -mt-[3px] h-1.5 w-1.5 rounded-full bg-gold"
        />
      )}
      <span className="pl-5 font-display text-[22px] font-medium leading-none text-foreground">
        {rank}
      </span>
    </div>
  );
}

/** Numbers never skeleton — a muted em dash holds the cell. */
function Dash() {
  return <span className="text-muted-foreground/50">{EM_DASH}</span>;
}

function TokenImg({
  name,
  url,
  size = 24,
}: {
  name: string;
  url?: string | null;
  size?: number;
}) {
  const [err, setErr] = useState(false);
  const letter = tokenAvatarLetter(name);
  if (url && !err) {
    return (
      <Image
        src={url}
        alt={name}
        width={size}
        height={size}
        unoptimized
        className="shrink-0 rounded-full object-cover ring-2 ring-card"
        style={{ width: size, height: size }}
        onError={() => setErr(true)}
      />
    );
  }
  // Round market object tinted by the clamped per-token identity var.
  return (
    <span
      className="inline-flex shrink-0 items-center justify-center rounded-full bg-token-accent/20 font-bold text-token-accent ring-2 ring-card"
      style={
        {
          width: size,
          height: size,
          fontSize: size * 0.38,
          "--token-accent": tokenAccentTriple(name),
        } as CSSProperties
      }
    >
      {letter}
    </span>
  );
}

/** Mono window chip — every board names its real window ("last 50 prints"). */
function WindowStrip({ children }: { children: string }) {
  return (
    <div className="flex items-center gap-2">
      <span className="terminal-title">window</span>
      <span className="num text-[10px] text-muted-foreground">{children}</span>
    </div>
  );
}

function BoardSkeleton() {
  return (
    <div className="space-y-px">
      {Array.from({ length: 8 }).map((_, i) => (
        <div key={i} className="skeleton h-12 rounded" />
      ))}
    </div>
  );
}

const thLeft =
  "terminal-title h-8 px-2 text-left align-middle font-medium whitespace-nowrap";
const thRight =
  "terminal-title h-8 px-2 text-right align-middle font-medium whitespace-nowrap";

/** Whole-row navigation that never swallows inner links/buttons. */
function rowClick(router: ReturnType<typeof useRouter>, href: string) {
  return (e: ReactMouseEvent<HTMLTableRowElement>) => {
    if (e.defaultPrevented) return;
    if ((e.target as HTMLElement).closest("a,button")) return;
    router.push(href);
  };
}

/* ── The room ─────────────────────────────────────────────────────────── */

export function RoostClient() {
  const router = useRouter();
  // Top Traders opens the room: verified on-chain PnL is the thing here that
  // nowhere else can show, and it is what people come to the Roost to find.
  const [tab, setTab] = useState<RoostTab>("traders");

  /* Movers — the shared pools cache. */
  const { pools, loading: poolsLoading, error: poolsError } = usePoolsData(100);
  const { moverRows, trackedCount } = useMemo(() => {
    // One row per base token (deepest-TVL pool wins), then loudest |24h Δ|.
    const hits = poolTokenHits(pools, "", pools.length).filter(
      (h) => h.change24h != null
    );
    hits.sort((a, b) => Math.abs(b.change24h ?? 0) - Math.abs(a.change24h ?? 0));
    return { moverRows: hits.slice(0, MOVERS_LIMIT), trackedCount: hits.length };
  }, [pools]);

  /* Whales — the shared live-trades window, aggregated by trader wallet. */
  const trades = useLiveTrades();
  const { whaleRows, printCount, windowUsd } = useMemo(() => {
    const deduped = dedupeTrades(trades);
    const byWallet = new Map<
      string,
      { wallet: string; prints: number; totalUsd: number; maxUsd: number }
    >();
    let windowUsd = 0;
    for (const t of deduped) {
      const wallet = traderWallet(t);
      if (!wallet) continue;
      const usd = Math.abs(toFiniteNumber(t.usd_volume) ?? 0);
      windowUsd += usd;
      const prev = byWallet.get(wallet);
      if (prev) {
        prev.prints += 1;
        prev.totalUsd += usd;
        prev.maxUsd = Math.max(prev.maxUsd, usd);
      } else {
        byWallet.set(wallet, { wallet, prints: 1, totalUsd: usd, maxUsd: usd });
      }
    }
    const rows = [...byWallet.values()]
      .sort((a, b) => b.totalUsd - a.totalUsd)
      .slice(0, WHALES_LIMIT);
    return { whaleRows: rows, printCount: deduped.length, windowUsd };
  }, [trades]);
  const tradesEverDelivered = getLiveTradesLastFetch() != null;

  /* Top pools by APR — one-shot /api/defi-pools. */
  const [defiPools, setDefiPools] = useState<DefiPoolDto[] | null>(null);
  const [defiError, setDefiError] = useState(false);
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/defi-pools");
        if (!res.ok) throw new Error(String(res.status));
        const data = await res.json();
        if (!Array.isArray(data)) throw new Error("unexpected payload");
        if (cancelled) return;
        roostDefiLastFetchMs = Date.now();
        setDefiPools(data as DefiPoolDto[]);
      } catch {
        if (!cancelled) setDefiError(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);
  const aprRows = useMemo(() => {
    if (!defiPools) return [];
    // A leaderboard slot needs a real APR — pools without one don't rank.
    return defiPools
      .filter((p) => Number.isFinite(p.apr) && p.apr > 0)
      .sort((a, b) => b.apr - a.apr)
      .slice(0, POOLS_LIMIT);
  }, [defiPools]);

  /* The header tick follows the active board's real feed. */
  const tick =
    tab === "movers"
      ? { get: getPoolsLastUpdated, budget: POOLS_BUDGET_MS, label: "pools feed" }
      : tab === "traders"
        ? { get: getTopTradersLastFetch, budget: 10 * 60_000, label: "PnL board" }
        : tab === "whales"
          ? { get: getLiveTradesLastFetch, budget: TRADES_BUDGET_MS, label: "trades feed" }
          : { get: getRoostDefiLastFetch, budget: DEFI_BUDGET_MS, label: "APR feed" };

  return (
    <div className="space-y-4">
      {/* No page title: the app header's breadcrumb already says EARN / THE
          ROOST. This page has no description line, so its data-age tick rides
          the tab row below. */}

      {/* Page-level tabs — active = 2px bottom bar in primary; snap, no slide. */}
      <div className="border-b border-border">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center" role="tablist" aria-label="Roost boards">
            {(
              [
                // Leads because it opens by default — a selected tab sitting
                // second reads like something got clicked.
                { id: "traders", label: "Top Traders" },
                { id: "movers", label: "Movers" },
                { id: "whales", label: "Whale wallets" },
                { id: "pools", label: "Top pools" },
              ] as const
            ).map((t) => (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={tab === t.id}
                onClick={() => setTab(t.id)}
                className={`relative h-9 px-3 text-[13px] font-semibold transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
                  tab === t.id
                    ? "text-foreground"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {t.label}
                {tab === t.id && (
                  <span aria-hidden className="absolute inset-x-0 bottom-0 h-0.5 bg-primary" />
                )}
              </button>
            ))}
          </div>
          <div className="flex shrink-0 items-center gap-3">
            <WidgetDataAge
              getLastUpdated={tick.get}
              budgetMs={tick.budget}
              label={tick.label}
            />
          </div>
        </div>
      </div>

      {/* ── Top Traders — verified clamp-PnL board (competitive mandate) ── */}
      {tab === "traders" && <TopTradersBoard />}

      {/* ── Movers — top |24h Δ| from the pools cache ─────────────────── */}
      {tab === "movers" && (
        <section className="space-y-2">
          <WindowStrip>
            {moverRows.length > 0
              ? `24h Δ · top ${moverRows.length} of ${trackedCount} tokens`
              : "24h Δ"}
          </WindowStrip>
          {poolsLoading ? (
            <BoardSkeleton />
          ) : poolsError && pools.length === 0 ? (
            <ErrorState
              title="Pools feed unavailable"
              description="The pools feed did not answer, so there is no board to rank. It retries automatically."
            />
          ) : moverRows.length === 0 ? (
            <EmptyState
              title="No movers on the board"
              description="The pools feed is delivering, but no token carries a 24h change yet."
            />
          ) : (
            <div className="overflow-x-auto rounded border border-border bg-card">
              <table className="screener-table w-full text-[12px]">
                <thead>
                  <tr className="border-b border-border">
                    <th className={`${thLeft} w-14`}>#</th>
                    <th className={thLeft}>Token</th>
                    <th className={thRight}>Price</th>
                    <th className={thRight}>24h</th>
                    <th className={thRight}>24h spark</th>
                    <th className={thRight}>TVL</th>
                  </tr>
                </thead>
                <tbody>
                  {moverRows.map((hit: PoolTokenHit, i) => {
                    const delta = deltaCell(hit.change24h);
                    const href = `/pair/${encodePoolNameForUrl(hit.pool.pool_name)}`;
                    return (
                      <tr
                        key={hit.assetId ?? hit.pool.pool_name}
                        onClick={rowClick(router, href)}
                        className={["h-12 cursor-pointer", delta.rowEdgeClass]
                          .filter(Boolean)
                          .join(" ")}
                      >
                        <td className="w-14 p-0">
                          <PerchRank rank={i + 1} />
                        </td>
                        <td className="px-2 py-0 whitespace-nowrap">
                          <Link
                            href={href}
                            className="flex items-center gap-2 rounded text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                          >
                            <TokenImg name={hit.symbol} url={hit.image} size={24} />
                            <span className="min-w-0">
                              <span className="pair-label block text-[13px] font-semibold leading-tight transition-colors">
                                {hit.symbol}
                              </span>
                              <span className="num block text-[10px] leading-tight text-muted-foreground">
                                {hit.pairLabel}
                              </span>
                            </span>
                          </Link>
                        </td>
                        <td className="num px-2 py-0 text-right whitespace-nowrap">
                          {hit.priceUsd != null ? (
                            formatUsdPriceShort(hit.priceUsd)
                          ) : (
                            <Dash />
                          )}
                        </td>
                        <td className="num px-2 py-0 text-right whitespace-nowrap">
                          <span className={delta.className}>{delta.text}</span>
                        </td>
                        <td className="px-2 py-0">
                          <div className="flex justify-end">
                            <Sparkline
                              poolId={hit.pool.pool_hash ?? null}
                              positive={
                                delta.direction === "flat"
                                  ? null
                                  : delta.direction === "up"
                              }
                              width={96}
                              height={28}
                              enabled={i < SPARK_ROWS}
                            />
                          </div>
                        </td>
                        <td className="num px-2 py-0 text-right whitespace-nowrap">
                          {hit.tvlUsd != null ? formatUsdCompact(hit.tvlUsd) : <Dash />}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {/* ── Whale wallets — the live tape aggregated by trader ─────────── */}
      {tab === "whales" && (
        <section className="space-y-2">
          <WindowStrip>
            {printCount > 0
              ? `last ${printCount} prints · ${whaleRows.length} wallets`
              : "live tape"}
          </WindowStrip>
          {!tradesEverDelivered ? (
            <BoardSkeleton />
          ) : whaleRows.length === 0 ? (
            <EmptyState
              title="The tape is silent"
              description="No prints in the live window right now — whales rank the moment trades land."
            />
          ) : (
            <div className="overflow-x-auto rounded border border-border bg-card">
              <table className="screener-table w-full text-[12px]">
                <thead>
                  <tr className="border-b border-border">
                    <th className={`${thLeft} w-14`}>#</th>
                    <th className={thLeft}>Wallet</th>
                    <th className={thRight}>Prints</th>
                    <th className={thRight}>Biggest print</th>
                    <th className={thRight}>Total volume</th>
                    <th className={thRight}>Window share</th>
                  </tr>
                </thead>
                <tbody>
                  {whaleRows.map((w, i) => {
                    const isAddr = isWalletAddress(w.wallet);
                    const href = isAddr ? explorerAddressUrl(w.wallet) : null;
                    const share = windowUsd > 0 ? (w.totalUsd / windowUsd) * 100 : null;
                    return (
                      <tr
                        key={w.wallet}
                        onClick={href ? rowClick(router, href) : undefined}
                        className={`h-12 ${href ? "cursor-pointer" : ""}`}
                      >
                        <td className="w-14 p-0">
                          <PerchRank rank={i + 1} />
                        </td>
                        <td className="px-2 py-0 whitespace-nowrap">
                          {href ? (
                            <Link
                              href={href}
                              className="num rounded text-[12px] text-foreground transition-colors hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                            >
                              {shortHex(w.wallet)}
                            </Link>
                          ) : (
                            <span className="num text-[12px] text-foreground">
                              {shortHex(w.wallet)}
                            </span>
                          )}
                        </td>
                        <td className="num px-2 py-0 text-right whitespace-nowrap">
                          {w.prints}
                        </td>
                        <td className="num px-2 py-0 text-right whitespace-nowrap">
                          {formatUsdCompactCents(w.maxUsd)}
                        </td>
                        <td className="num px-2 py-0 text-right whitespace-nowrap font-semibold">
                          {formatUsdCompactCents(w.totalUsd)}
                        </td>
                        <td className="num px-2 py-0 text-right whitespace-nowrap">
                          {share != null ? `${share.toFixed(1)}%` : <Dash />}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {/* ── Top pools by APR — /api/defi-pools fee-APR estimates ────────── */}
      {tab === "pools" && (
        <section className="space-y-2">
          <WindowStrip>
            {aprRows.length > 0 && defiPools
              ? `fee APR, 24h volume basis · top ${aprRows.length} of ${defiPools.length} pools`
              : "fee APR, 24h volume basis"}
          </WindowStrip>
          {defiError ? (
            <ErrorState
              title="APR feed unavailable"
              description="The pools feed did not answer, so there is no board to rank. Reload to retry."
            />
          ) : defiPools == null ? (
            <BoardSkeleton />
          ) : aprRows.length === 0 ? (
            <EmptyState
              title="No pools roosting yet"
              description="No pool carries a computable fee APR right now."
            />
          ) : (
            <div className="overflow-x-auto rounded border border-border bg-card">
              <table className="screener-table w-full text-[12px]">
                <thead>
                  <tr className="border-b border-border">
                    <th className={`${thLeft} w-14`}>#</th>
                    <th className={thLeft}>Pool</th>
                    <th className={thRight}>APR</th>
                    <th className={thRight}>TVL</th>
                    <th className={thRight}>24h volume</th>
                  </tr>
                </thead>
                <tbody>
                  {aprRows.map((p, i) => {
                    const href = `/pair/${p.poolHash}`;
                    return (
                      <tr
                        key={p.poolHash}
                        onClick={rowClick(router, href)}
                        className="h-12 cursor-pointer"
                      >
                        <td className="w-14 p-0">
                          <PerchRank rank={i + 1} />
                        </td>
                        <td className="px-2 py-0 whitespace-nowrap">
                          <Link
                            href={href}
                            className="flex items-center gap-2 rounded text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                          >
                            <span className="flex shrink-0 items-center -space-x-1.5">
                              <TokenImg name={p.token0} url={p.token0Image} size={22} />
                              <TokenImg name={p.token1} url={p.token1Image} size={22} />
                            </span>
                            <span className="pair-label text-[13px] font-semibold transition-colors">
                              {p.token0}/{p.token1}
                            </span>
                            <span className="num text-[10px] text-muted-foreground">
                              {formatFeePercent(p.fee)} · {p.version}
                            </span>
                          </Link>
                        </td>
                        <td className="num px-2 py-0 text-right whitespace-nowrap font-semibold">
                          {formatAprPercent(p.apr)}
                        </td>
                        <td className="num px-2 py-0 text-right whitespace-nowrap">
                          {formatUsdCompact(p.tvl)}
                        </td>
                        <td className="num px-2 py-0 text-right whitespace-nowrap">
                          {formatUsdCompact(p.volume24h)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}
    </div>
  );
}

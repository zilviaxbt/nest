"use client";

/**
 * Live Feed — Aurora Wave 4 INTEL surface (docs/AURORA.md → Rollout waves).
 * The table inherits the Wave-1 organism grammar (var(--row-h) rows,
 * .terminal-title thead, .num right-aligned numerics, em-dash loading,
 * mono middle-ellipsis tx hashes with copy ack). The 10s poll cadence and
 * the pause/refresh + SwapFlowBar behavior are unchanged — this migration
 * is skin only. Liveness is proven by the header data-age tick, never by
 * a pulsing dot.
 */

import { useEffect, useMemo, useState, useCallback, useRef } from "react";
import type { CSSProperties } from "react";
import Image from "next/image";
import Link from "next/link";
import type { Trade } from "@/lib/types";
import { tokenDisplayName, formatNumber, encodePoolNameForUrl } from "@/lib/utils";
import { useTokenImages } from "@/lib/token-image-cache";
import { isPoolTrending, isTokenNameTrending } from "@/lib/trending";
import { shouldReversePair } from "@/lib/pair-reverse";
import { dedupeTrades, traderWallet, tradeRowKey, tradeSizeTier } from "@/lib/trade-display";
import { DEFAULT_MIN_USD, MIN_USD_STEPS, flowFetchLimit } from "@/lib/live-feed-flow";
import { usePoll } from "@/lib/hooks/usePoll";
import {
  EM_DASH,
  formatTimeAgo,
  formatUsdCompactCents,
  toFiniteNumber,
  tokenAccentTriple,
  tokenAvatarLetter,
} from "@/lib/format";
import { MINUS } from "@/lib/market-format";
import { WidgetDataAge } from "@/components/mynest/WidgetDataAge";
import { CopyAckButton } from "@/components/intel/CopyAckButton";
import {
  SwapFlowBar,
  DEFAULT_FLOW_WINDOW_MS,
  type FlowWindowMs,
} from "@/components/live-feed/SwapFlowBar";
import { EXPLORER_BASE, explorerAddressUrl } from "@/lib/explorer/links";
import { shortenAddress } from "@/lib/explorer/format";
import { useTraderProfiles } from "@/lib/profile/use-trader-profiles";

const explorerBase =
  EXPLORER_BASE;

const TABLE_LIMIT = 100;

/** Poll is 10s; 3 missed rounds reads as stale (trust chrome budget). */
const FEED_BUDGET_MS = 30_000;

/** Epoch ms of this page's last successful /api/live-trades payload —
 * a module stamp (the useLiveTrades getter pattern) read by the header
 * data-age tick. The page fetches its own window-sized payload, so it
 * stamps its own fetch site rather than borrowing the shared poller's. */
let liveFeedLastFetchMs: number | null = null;

export function getLiveFeedLastFetch(): number | null {
  return liveFeedLastFetchMs;
}

/** Numbers never skeleton — a muted em dash holds the cell until data lands. */
function Dash() {
  return <span className="text-muted-foreground/50">{EM_DASH}</span>;
}

/** Trade size sea creature icon — shared tiers from lib/trade-display so the
 *  Live Feed matches the pair page instead of hard-coding its own cutoffs. */
function TradeSizeIcon({ usd }: { usd: number | null }) {
  const tier = tradeSizeTier(usd);
  if (!tier) return null;
  return (
    <span
      className="text-[10px] ml-1"
      title={`${tier.label} (≥$${tier.minUsd.toLocaleString()})`}
    >
      {tier.emoji}
    </span>
  );
}

function TokenImg({ image, name }: { image?: string | null; name: string }) {
  const [err, setErr] = useState(false);
  const letter = tokenAvatarLetter(name);
  if (image && !err) {
    return (
      <Image
        src={image}
        alt={name}
        width={20}
        height={20}
        className="h-5 w-5 rounded-full object-cover shrink-0"
        onError={() => setErr(true)}
        unoptimized
      />
    );
  }
  // Letter fallback rides the clamped per-token identity var (PairTable's
  // pattern) — round market object, token-tinted, zero raw color literals.
  return (
    <span
      className="inline-flex h-5 w-5 items-center justify-center rounded-full bg-token-accent/20 text-token-accent text-[8px] font-bold shrink-0"
      style={{ "--token-accent": tokenAccentTriple(name) } as CSSProperties}
    >
      {letter}
    </span>
  );
}

/** Secondary sm button per the component grammar — sentence case, never uppercase. */
const controlBtn =
  "inline-flex h-8 items-center rounded border border-border bg-secondary/50 px-3 text-[12px] font-semibold text-foreground transition-colors duration-150 hover:bg-secondary active:translate-y-px focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50";

export function LiveFeedClient() {
  const [trades, setTrades] = useState<Trade[]>([]);
  const [loading, setLoading] = useState(true);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [flowWindowMs, setFlowWindowMs] = useState<FlowWindowMs>(DEFAULT_FLOW_WINDOW_MS);
  const [flashKeys, setFlashKeys] = useState<Set<string>>(new Set());
  const knownKeysRef = useRef<Set<string>>(new Set());
  const isFirstLoad = useRef(true);

  // Community filter: only swaps whose wallet has claimed a /social profile.
  const [claimedOnly, setClaimedOnly] = useState(false);
  // Dust floor, sent to the API rather than applied here — see the control.
  const [minUsd, setMinUsd] = useState<number>(DEFAULT_MIN_USD);
  // Profiles resolve over the WHOLE fetched window, not the table slice, so
  // filtering can reach past the newest TABLE_LIMIT rows.
  const {
    profileFor,
    claimedOnly: claimedTrades,
    resolving: profilesResolving,
  } = useTraderProfiles(trades);

  // Filter BEFORE the slice: "100 claimed swaps", not "claimed ones among the
  // newest 100". Not memoized — it reads the profile cache, which mutates
  // under a subscription rather than changing identity, so a memo goes stale.
  const tableTrades = (claimedOnly ? claimedTrades(trades) : trades).slice(
    0,
    TABLE_LIMIT,
  );

  // The query of the newest read. A window or min-USD change doesn't cancel
  // the read already out, so a slow reply for the previous query bails here
  // instead of landing after the new one and repainting the old rows.
  const latestQuery = useRef<string | null>(null);

  const fetchTrades = useCallback(async () => {
    try {
      // Fetch just enough for the table plus the selected flow window instead
      // of a fixed 5,000-row multi-MB payload every poll.
      const limit = flowFetchLimit(flowWindowMs);
      const query = `/api/live-trades?limit=${limit}&sinceHours=24${minUsd > 0 ? `&minUsd=${minUsd}` : ""}`;
      latestQuery.current = query;
      const res = await fetch(query);
      if (res.ok) {
        const data = await res.json();
        if (latestQuery.current !== query) return;
        if (Array.isArray(data)) {
          liveFeedLastFetchMs = Date.now();
          // Multi-swap transactions collide on tradeRowKey — dedupe before the
          // keys reach React (mirrors the pair page's fetchTrades).
          const rows = dedupeTrades(data);
          // Flash only for new rows that will appear in the table
          if (!isFirstLoad.current) {
            const newFlash = new Set<string>();
            rows.slice(0, TABLE_LIMIT).forEach((t: Trade) => {
              const k = tradeRowKey(t);
              if (!knownKeysRef.current.has(k)) {
                newFlash.add(k);
              }
            });
            if (newFlash.size > 0) {
              setFlashKeys(newFlash);
              setTimeout(() => setFlashKeys(new Set()), 1200);
            }
          }
          const nextKeys = new Set<string>();
          rows.slice(0, TABLE_LIMIT).forEach((t: Trade) => nextKeys.add(tradeRowKey(t)));
          knownKeysRef.current = nextKeys;
          isFirstLoad.current = false;

          setTrades(rows);
        }
      }
    } catch { /* ignore */ }
    setLoading(false);
  }, [flowWindowMs, minUsd]);

  // Fetch on mount and whenever the flow window resizes the fetch; the poll
  // below owns the steady-state cadence.
  useEffect(() => {
    void fetchTrades();
  }, [fetchTrades]);

  // Auto-refresh every 10 seconds — pauses while the tab is hidden.
  usePoll(fetchTrades, { intervalMs: 10_000, immediate: false, enabled: autoRefresh });

  // Collect unique asset IDs from table rows (visible set)
  const assetIds = useMemo(() => {
    const ids = new Set<string>();
    for (const t of tableTrades) {
      if (t.swap_token_0_asset_id) ids.add(t.swap_token_0_asset_id);
      if (t.swap_token_1_asset_id) ids.add(t.swap_token_1_asset_id);
    }
    return Array.from(ids);
  }, [tableTrades]);

  // Shared global token image cache
  const tokenImages = useTokenImages(assetIds);

  return (
    <div className="space-y-4">
      {/* No page title: the app header's breadcrumb already says INTEL / LIVE
          FEED, so a second "Live Feed" heading was only spending vertical
          space. The controls ride the description line instead. */}
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <p className="min-w-0 text-[12px] text-muted-foreground">
          Most recent {TABLE_LIMIT} swaps across every Robinhood Chain DEX pool. Flow covers up to 24 hours. Auto-refreshes every 10 seconds.
        </p>
        <div className="flex shrink-0 items-center gap-3">
          <WidgetDataAge
            getLastUpdated={getLiveFeedLastFetch}
            budgetMs={FEED_BUDGET_MS}
            label="trades feed"
          />
          {!autoRefresh && (
            <span className="num text-[10px] text-muted-foreground" title="Auto-refresh is paused">
              paused
            </span>
          )}
          {/* Dust floor (owner ruling 2026-08-26). Applied server-side, so the
              table still fills: at $1,000 only ~4% of swaps qualify and a
              client-side filter would leave a handful of rows. That also means
              the flow bar above reflects the same floor — if you are hiding
              dust from the table, you are hiding it from the flow stats too. */}
          <div className="inline-flex h-8 shrink-0 items-center overflow-hidden rounded border border-border">
            <span className="terminal-title px-2 text-[10px] text-muted-foreground">Min</span>
            {MIN_USD_STEPS.map((step) => (
              <button
                key={step}
                type="button"
                onClick={() => setMinUsd(step)}
                aria-pressed={minUsd === step}
                title={`Hide trades under $${step.toLocaleString()}`}
                className={`num h-full border-l border-border px-2 text-[12px] font-semibold transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50 ${
                  minUsd === step
                    ? "bg-primary/10 text-primary"
                    : "text-muted-foreground hover:bg-secondary hover:text-foreground"
                }`}
              >
                ${step >= 1000 ? `${step / 1000}k` : step}
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={() => setClaimedOnly((v) => !v)}
            aria-pressed={claimedOnly}
            title="Only show swaps by wallets that have claimed a profile on Social"
            className={
              claimedOnly
                ? "inline-flex h-8 items-center rounded border border-primary/50 bg-primary/10 px-3 text-[12px] font-semibold text-primary transition-colors duration-150 active:translate-y-px focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                : controlBtn
            }
          >
            Claimed only
          </button>
          <button type="button" onClick={() => setAutoRefresh(!autoRefresh)} className={controlBtn}>
            {autoRefresh ? "Pause" : "Resume"}
          </button>
          <button type="button" onClick={fetchTrades} className={controlBtn}>
            Refresh
          </button>
        </div>
      </div>

      {/* Swap Flow Visualizer */}
      <SwapFlowBar trades={trades} windowMs={flowWindowMs} onWindowChange={setFlowWindowMs} />

      {/* Table — the Wave-1 organism grammar */}
      <div className="overflow-x-auto rounded border border-border bg-card">
        {loading ? (
          // Geometry-only skeleton: row-height blocks, no shimmer, no pulse.
          <div className="space-y-px p-2">
            {Array.from({ length: 10 }).map((_, i) => (
              <div key={i} className="skeleton h-[var(--row-h)] rounded" />
            ))}
          </div>
        ) : tableTrades.length === 0 ? (
          <p className="p-8 text-center text-sm text-muted-foreground">
            {/* "Still asking" must never be reported as "none found", and the
                claimed filter names itself so an empty table never reads as a
                dead feed. */}
            {claimedOnly && profilesResolving
              ? "Checking which wallets have claimed a profile…"
              : claimedOnly
                ? "No swaps from claimed wallets in this window. Turn off “Claimed only” to see every trade."
                : "No trades found."}
          </p>
        ) : (
          <table className="screener-table w-full text-[length:var(--table-fs)]">
            <thead>
              <tr className="border-b border-border">
                <th className="terminal-title h-8 px-2 text-left align-middle font-medium whitespace-nowrap">Age</th>
                <th className="terminal-title h-8 px-2 text-left align-middle font-medium whitespace-nowrap">Type</th>
                <th className="terminal-title h-8 px-2 text-left align-middle font-medium whitespace-nowrap">Pair</th>
                {/* USD sits directly after Pair (owner ruling 2026-08-26) on
                    every width: it is the number a reader scans for, and behind
                    two token-denominated amounts it was the last thing they
                    reached. Age/Type/Pair/USD then fit a phone unscrolled — the
                    Pair cell is width-capped below md to guarantee it — while
                    the amounts, trader and tx stay one swipe to the right
                    rather than being hidden (owner ruling: they must remain
                    reachable). */}
                <th className="terminal-title h-8 px-2 text-right align-middle font-medium whitespace-nowrap">USD</th>
                <th className="terminal-title h-8 px-2 text-right align-middle font-medium whitespace-nowrap">Amount 0</th>
                <th className="terminal-title h-8 px-2 text-right align-middle font-medium whitespace-nowrap">Amount 1</th>
                <th className="terminal-title h-8 px-2 text-left align-middle font-medium whitespace-nowrap">Trader</th>
                <th className="terminal-title h-8 px-2 text-right align-middle font-medium whitespace-nowrap">Tx</th>
              </tr>
            </thead>
            <tbody>
              {tableTrades.map((t) => {
                const ext = t as Trade & Record<string, unknown>;
                const rawAmt0 = toFiniteNumber(t.swap_token_0_amt);
                const rawAmt1 = toFiniteNumber(t.swap_token_1_amt);
                const usd = toFiniteNumber(t.usd_volume);
                const rawSym0 = (typeof ext._pool_token0_display === "string" ? ext._pool_token0_display : null)
                  || tokenDisplayName(t.swap_token_0_name ?? null);
                const rawSym1 = (typeof ext._pool_token1_display === "string" ? ext._pool_token1_display : null)
                  || tokenDisplayName(t.swap_token_1_name ?? null);
                const txHash = t.tx_number ?? "";
                // Mono middle-ellipsis per the typography law (0x1234…abcd).
                const txShort = txHash.length > 12
                  ? `${txHash.slice(0, 6)}…${txHash.slice(-4)}`
                  : txHash;
                const txUrl = explorerBase && txHash
                  ? `${explorerBase}/tx/${encodeURIComponent(txHash)}`
                  : null;
                const trader = traderWallet(t) || null;
                const traderProfile = trader ? profileFor(trader) : undefined;

                // ── Pair reversal for display ──
                const reversed = shouldReversePair(rawSym0, rawSym1);
                const sym0 = reversed ? rawSym1 : rawSym0;
                const sym1 = reversed ? rawSym0 : rawSym1;
                const amt0 = reversed ? rawAmt1 : rawAmt0;
                const amt1 = reversed ? rawAmt0 : rawAmt1;
                // Buy = trader acquires displayed base (sym0) → that token leaves the pool
                const baseAmt = reversed ? rawAmt1 : rawAmt0;
                const isBuy =
                  t.tx_subtype === "buy" || t.tx_subtype === "sell"
                    ? t.tx_subtype === "buy"
                    : baseAmt != null && baseAmt > 0;

                // Signed with the true minus U+2212 — hyphens are a typography defect.
                const formatAmt = (v: number | null) => {
                  if (v == null) return null;
                  const abs = Math.abs(v);
                  const sign = v > 0 ? "+" : v < 0 ? MINUS : "";
                  return sign + formatNumber(abs);
                };

                // Rows are deduped in fetchTrades, so the identity key is
                // unique — index keys made every row remount on each poll.
                const rowKey = tradeRowKey(t);
                const isNew = flashKeys.has(rowKey);

                return (
                  <tr
                    key={rowKey}
                    className={`h-[var(--row-h)] ${isNew ? "animate-trade-flash" : ""}`}
                  >
                    <td className="num px-2 py-0 text-muted-foreground whitespace-nowrap">
                      {t.created_at ? formatTimeAgo(t.created_at) : <Dash />}
                    </td>
                    <td className="px-2 py-0 whitespace-nowrap">
                      {/* Direction double-encoded: the word + market text tokens. */}
                      <span className={`font-semibold ${isBuy ? "text-positive-text" : "text-negative-text"}`}>
                        {isBuy ? "Buy" : "Sell"}
                      </span>
                    </td>
                    <td className="px-2 py-0 whitespace-nowrap">
                      {(() => {
                        const rawImg0 = t.swap_token_0_image
                          || (t.swap_token_0_asset_id ? tokenImages[t.swap_token_0_asset_id]?.image : null)
                          || null;
                        const rawImg1 = t.swap_token_1_image
                          || (t.swap_token_1_asset_id ? tokenImages[t.swap_token_1_asset_id]?.image : null)
                          || null;
                        const dImg0 = reversed ? rawImg1 : rawImg0;
                        const dImg1 = reversed ? rawImg0 : rawImg1;
                        const poolName = typeof ext._pool_name === "string" ? ext._pool_name as string : "";
                        const poolAddr = typeof ext._pool_address === "string" ? ext._pool_address as string : "";
                        const pairHref = poolName
                          ? `/pair/${encodePoolNameForUrl(poolName)}`
                          : poolAddr
                            ? `/pair/${encodeURIComponent(poolAddr)}`
                            : null;
                        const trending = poolName
                          ? isPoolTrending(poolName)
                          : isTokenNameTrending(sym0) || isTokenNameTrending(sym1);
                        const inner = (
                          <>
                            <TokenImg image={dImg0} name={sym0} />
                            <span className="pair-label min-w-0 truncate font-semibold text-foreground transition-colors">{sym0}</span>
                            <span className="text-muted-foreground/60">/</span>
                            <TokenImg image={dImg1} name={sym1} />
                            <span className="pair-label min-w-0 truncate font-semibold text-foreground transition-colors">{sym1}</span>
                            {trending && (
                              <span className="text-[10px] ml-0.5" title="Trending">🔥</span>
                            )}
                          </>
                        );
                        return pairHref ? (
                          <Link
                            href={pairHref}
                            className="flex items-center gap-1.5 transition-colors max-md:max-w-[8.5rem] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                          >
                            {inner}
                          </Link>
                        ) : (
                          <div className="flex items-center gap-1.5 max-md:max-w-[8.5rem]">{inner}</div>
                        );
                      })()}
                    </td>
                    <td className="num px-2 py-0 text-right font-medium text-foreground whitespace-nowrap">
                      {usd != null ? formatUsdCompactCents(usd) : <Dash />}
                      <TradeSizeIcon usd={usd} />
                    </td>
                    <td className="num px-2 py-0 text-right text-foreground whitespace-nowrap">
                      {amt0 != null ? formatAmt(amt0) : <Dash />}{" "}
                      <span className="text-[10px] text-muted-foreground">{sym0}</span>
                    </td>
                    <td className="num px-2 py-0 text-right text-foreground whitespace-nowrap">
                      {amt1 != null ? formatAmt(amt1) : <Dash />}{" "}
                      <span className="text-[10px] text-muted-foreground">{sym1}</span>
                    </td>
                    {/* Claimed profiles read as names; everyone else keeps the
                        truncated address. Both unknown-yet and confirmed-
                        unclaimed fall through to the address, so the column
                        never flashes a loading state between 10s polls. */}
                    <td className="px-2 py-0 whitespace-nowrap">
                      {trader ? (
                        <Link
                          href={explorerAddressUrl(trader)}
                          title={
                            traderProfile
                              ? `${traderProfile.displayName} — ${trader}`
                              : trader
                          }
                          className={`transition-colors hover:text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
                            traderProfile
                              ? "font-semibold text-foreground"
                              : "font-mono text-muted-foreground"
                          }`}
                        >
                          {traderProfile?.displayName ?? shortenAddress(trader, 4)}
                        </Link>
                      ) : (
                        <Dash />
                      )}
                    </td>
                    <td className="px-2 py-0 text-right whitespace-nowrap">
                      <div className="inline-flex items-center gap-0.5 justify-end">
                        {txUrl ? (
                          <a
                            href={txUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="font-mono text-primary/80 transition-colors hover:text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                            title={txHash}
                          >
                            {txShort}
                          </a>
                        ) : (
                          <span className="font-mono text-muted-foreground" title={txHash}>
                            {txShort}
                          </span>
                        )}
                        <CopyAckButton value={txHash} label="Copy transaction hash" />
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}

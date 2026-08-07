"use client";

import { useEffect, useMemo, useState, useCallback, useRef } from "react";
import Image from "next/image";
import Link from "next/link";
import type { Trade } from "@/lib/types";
import { tokenDisplayName, formatNumber, encodePoolNameForUrl } from "@/lib/utils";
import { useTokenImages } from "@/lib/token-image-cache";
import { isPoolTrending, isTokenNameTrending } from "@/lib/trending";
import { shouldReversePair } from "@/lib/pair-reverse";
import { dedupeTrades, tradeRowKey, tradeSizeTier } from "@/lib/trade-display";
import { flowFetchLimit } from "@/lib/live-feed-flow";
import { usePoll } from "@/lib/hooks/usePoll";
import {
  formatTimeAgo,
  formatUsdCompactCents,
  toFiniteNumber,
  tokenAvatarHue,
  tokenAvatarLetter,
} from "@/lib/format";
import { PremiumGate } from "@/components/PremiumGate";
import {
  SwapFlowBar,
  DEFAULT_FLOW_WINDOW_MS,
  type FlowWindowMs,
} from "@/components/live-feed/SwapFlowBar";
import { EXPLORER_BASE } from "@/lib/explorer/links";

const explorerBase =
  EXPLORER_BASE;

const TABLE_LIMIT = 100;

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
  const hue = tokenAvatarHue(name);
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
  return (
    <span
      className="inline-flex h-5 w-5 items-center justify-center rounded-full text-[8px] font-bold shrink-0"
      style={{ backgroundColor: `hsl(${hue} 35% 22%)`, color: `hsl(${hue} 50% 75%)` }}
    >
      {letter}
    </span>
  );
}

export function LiveFeedClient() {
  const [trades, setTrades] = useState<Trade[]>([]);
  const [loading, setLoading] = useState(true);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [flowWindowMs, setFlowWindowMs] = useState<FlowWindowMs>(DEFAULT_FLOW_WINDOW_MS);
  const [flashKeys, setFlashKeys] = useState<Set<string>>(new Set());
  const knownKeysRef = useRef<Set<string>>(new Set());
  const isFirstLoad = useRef(true);

  const tableTrades = useMemo(() => trades.slice(0, TABLE_LIMIT), [trades]);

  const fetchTrades = useCallback(async () => {
    try {
      // Fetch just enough for the table plus the selected flow window instead
      // of a fixed 5,000-row multi-MB payload every poll.
      const limit = flowFetchLimit(flowWindowMs);
      const res = await fetch(`/api/live-trades?limit=${limit}&sinceHours=24`);
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data)) {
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
  }, [flowWindowMs]);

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
    <div>
      <PremiumGate
        featureName="Live Feed"
        description="Live Feed is a premium tool for real-time trade monitoring across all Robinhood Chain DEX pools."
      />
      {/* Header */}
      <div className="flex items-center justify-between mb-4">
        <div className="flex items-center gap-3">
          <div className="flex items-center gap-2">
            <svg className="h-5 w-5 text-primary" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="12" cy="12" r="10" />
              <path d="M2 12h20" />
              <path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
            </svg>
            <h1 className="text-lg font-bold text-foreground">Live Feed</h1>
          </div>
          <div className="flex items-center gap-1.5">
            <span className="relative flex h-2 w-2">
              <span className={`motion-safe:animate-ping absolute inline-flex h-full w-full rounded-full opacity-75 ${autoRefresh ? "bg-green-400" : "bg-muted-foreground"}`} />
              <span className={`relative inline-flex rounded-full h-2 w-2 ${autoRefresh ? "bg-green-500" : "bg-muted-foreground"}`} />
            </span>
            <span className="text-[10px] text-muted-foreground">{autoRefresh ? "Online" : "Paused"}</span>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={() => setAutoRefresh(!autoRefresh)}
            className={`text-[10px] px-2 py-1 rounded border transition-colors ${
              autoRefresh
                ? "border-green-500/40 text-green-400 bg-green-500/10 hover:bg-green-500/20"
                : "border-border text-muted-foreground hover:text-foreground hover:border-border"
            }`}
          >
            {autoRefresh ? "Pause" : "Resume"}
          </button>
          <button
            onClick={fetchTrades}
            className="text-[10px] px-2 py-1 rounded border border-border text-muted-foreground hover:text-foreground hover:border-primary/40 transition-colors"
          >
            Refresh
          </button>
        </div>
      </div>

      <p className="text-xs text-muted-foreground mb-4">
        Most recent {TABLE_LIMIT} swaps across every Robinhood Chain DEX pool. Flow covers up to 24 hours. Auto-refreshes every 10 seconds.
      </p>

      {/* Swap Flow Visualizer */}
      <SwapFlowBar trades={trades} windowMs={flowWindowMs} onWindowChange={setFlowWindowMs} className="mb-4" />

      {/* Table */}
      <div className="rounded-lg border border-border bg-card">
        <div className="overflow-x-auto">
          {loading ? (
            <div className="h-64 motion-safe:animate-pulse bg-muted/30 rounded" />
          ) : tableTrades.length === 0 ? (
            <p className="text-muted-foreground text-sm p-8 text-center">No trades found.</p>
          ) : (
            <table className="screener-table w-full text-xs">
              <thead>
                <tr className="border-b border-border text-muted-foreground text-[10px] uppercase tracking-wider">
                  <th className="px-4 py-2.5 text-left font-medium">Age</th>
                  <th className="px-4 py-2.5 text-left font-medium">Type</th>
                  <th className="px-4 py-2.5 text-left font-medium">Pair</th>
                  <th className="px-4 py-2.5 text-right font-medium">Amount 0</th>
                  <th className="px-4 py-2.5 text-right font-medium">Amount 1</th>
                  <th className="px-4 py-2.5 text-right font-medium">USD</th>
                  <th className="px-4 py-2.5 text-right font-medium">Tx</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/40">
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
                  const txShort = txHash.length > 12
                    ? `${txHash.slice(0, 6)}…${txHash.slice(-4)}`
                    : txHash;
                  const txUrl = explorerBase && txHash
                    ? `${explorerBase}/tx/${encodeURIComponent(txHash)}`
                    : null;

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

                  const formatAmt = (v: number | null) => {
                    if (v == null) return "—";
                    const abs = Math.abs(v);
                    const sign = v > 0 ? "+" : v < 0 ? "-" : "";
                    return sign + formatNumber(abs);
                  };

                  // Rows are deduped in fetchTrades, so the identity key is
                  // unique — index keys made every row remount on each poll.
                  const rowKey = tradeRowKey(t);
                  const isNew = flashKeys.has(rowKey);

                  return (
                    <tr key={rowKey} className={isNew ? "animate-trade-flash" : ""}>
                      <td className="px-4 py-2.5 text-muted-foreground whitespace-nowrap">
                        {t.created_at ? formatTimeAgo(t.created_at) : "—"}
                      </td>
                      <td className="px-4 py-2.5">
                        <span className={`inline-flex items-center gap-1 font-medium ${isBuy ? "text-green-400" : "text-red-400"}`}>
                          <span className={`inline-block h-1.5 w-1.5 rounded-full ${isBuy ? "bg-green-400" : "bg-red-400"}`} />
                          {isBuy ? "Buy" : "Sell"}
                        </span>
                      </td>
                      <td className="px-4 py-2.5 whitespace-nowrap">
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
                              <span className="pair-label text-foreground font-medium transition-colors">{sym0}</span>
                              <span className="text-muted-foreground/60">/</span>
                              <TokenImg image={dImg1} name={sym1} />
                              <span className="pair-label text-foreground font-medium transition-colors">{sym1}</span>
                              {trending && (
                                <span className="text-[10px] ml-0.5" title="Trending">🔥</span>
                              )}
                            </>
                          );
                          return pairHref ? (
                            <Link
                              href={pairHref}
                              className="flex items-center gap-1.5 hover:opacity-80 transition-opacity"
                            >
                              {inner}
                            </Link>
                          ) : (
                            <div className="flex items-center gap-1.5">{inner}</div>
                          );
                        })()}
                      </td>
                      <td className="px-4 py-2.5 text-right tabular-nums text-foreground whitespace-nowrap">
                        {formatAmt(amt0)} <span className="text-muted-foreground text-[10px]">{sym0}</span>
                      </td>
                      <td className="px-4 py-2.5 text-right tabular-nums text-foreground whitespace-nowrap">
                        {formatAmt(amt1)} <span className="text-muted-foreground text-[10px]">{sym1}</span>
                      </td>
                      <td className="px-4 py-2.5 text-right tabular-nums font-medium text-foreground whitespace-nowrap">
                        {usd != null ? formatUsdCompactCents(usd) : "—"}
                        <TradeSizeIcon usd={usd} />
                      </td>
                      <td className="px-4 py-2.5 text-right">
                        <div className="inline-flex items-center gap-1.5 justify-end">
                          {txUrl ? (
                            <a
                              href={txUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="font-mono text-primary/80 hover:text-primary hover:underline transition-colors"
                              title={txHash}
                            >
                              {txShort}
                            </a>
                          ) : (
                            <span className="font-mono text-muted-foreground" title={txHash}>
                              {txShort}
                            </span>
                          )}
                          <button
                            onClick={() => navigator.clipboard.writeText(txHash)}
                            className="text-muted-foreground/40 hover:text-primary transition-colors shrink-0"
                            title="Copy transaction hash"
                          >
                            <svg className="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><rect x="9" y="9" width="13" height="13" rx="2" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" /></svg>
                          </button>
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
    </div>
  );
}

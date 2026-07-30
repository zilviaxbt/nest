"use client";

import { useEffect, useMemo, useState, useCallback, useRef } from "react";
import Image from "next/image";
import Link from "next/link";
import type { Trade } from "@/lib/types";
import { tokenDisplayName, formatNumber, encodePoolNameForUrl } from "@/lib/utils";
import { useTokenImages } from "@/lib/token-image-cache";
import { isPoolTrending, isTokenNameTrending } from "@/lib/trending";
import { shouldReversePair } from "@/lib/pair-reverse";
import { tradeRowKey } from "@/lib/trade-display";
import { PremiumGate } from "@/components/PremiumGate";
import {
  SwapFlowBar,
  DEFAULT_FLOW_WINDOW_MS,
  type FlowWindowMs,
} from "@/components/live-feed/SwapFlowBar";

const explorerBase =
  process.env.NEXT_PUBLIC_EXPLORER_URL?.replace(/\/$/, "") || "";

const TABLE_LIMIT = 100;
const FLOW_FETCH_LIMIT = 5000;

function timeAgo(dateStr: string): string {
  const diff = Date.now() - new Date(dateStr).getTime();
  if (diff < 0) return "just now";
  const s = Math.floor(diff / 1000);
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  return `${d}d ago`;
}

function toNum(v: string | number | null | undefined): number | null {
  if (v == null) return null;
  const n = typeof v === "string" ? parseFloat(v) : v;
  return Number.isNaN(n) ? null : n;
}

function formatUsd(n: number | null): string {
  if (n == null || n === 0) return "—";
  if (n >= 1e6) return "$" + (n / 1e6).toFixed(2) + "M";
  if (n >= 1e3) return "$" + (n / 1e3).toFixed(1) + "K";
  if (n >= 0.01) return "$" + n.toFixed(2);
  return "<$0.01";
}

/** Trade size sea creature icon */
function TradeSizeIcon({ usd }: { usd: number | null }) {
  if (usd == null || usd === 0) return null;
  const abs = Math.abs(usd);
  if (abs < 10)     return <span className="text-[10px] ml-1" title="Shrimp (<$10)">🦐</span>;
  if (abs < 100)    return <span className="text-[10px] ml-1" title="Small fish (<$100)">🐟</span>;
  if (abs < 1000)   return <span className="text-[10px] ml-1" title="Fish (<$1K)">🐠</span>;
  if (abs < 10_000) return <span className="text-[10px] ml-1" title="Dolphin (<$10K)">🐬</span>;
  if (abs < 100_000) return <span className="text-[10px] ml-1" title="Whale (<$100K)">🐋</span>;
  return <span className="text-[10px] ml-1" title="Mega Whale (>$100K)">🐋🔥</span>;
}

function TokenImg({ image, name }: { image?: string | null; name: string }) {
  const [err, setErr] = useState(false);
  const letter = (name.replace("$", "").slice(0, 1) || "?").toUpperCase();
  const hue = (name.charCodeAt(0) * 17) % 360;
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

/** Build a unique key for a trade row based on its identity, not position */
function tradeKey(t: Trade): string {
  return tradeRowKey(t);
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
      const res = await fetch(`/api/live-trades?limit=${FLOW_FETCH_LIMIT}&sinceHours=24`);
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data)) {
          // Flash only for new rows that will appear in the table
          if (!isFirstLoad.current) {
            const newFlash = new Set<string>();
            data.slice(0, TABLE_LIMIT).forEach((t: Trade) => {
              const k = tradeKey(t);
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
          data.slice(0, TABLE_LIMIT).forEach((t: Trade) => nextKeys.add(tradeKey(t)));
          knownKeysRef.current = nextKeys;
          isFirstLoad.current = false;

          setTrades(data);
        }
      }
    } catch { /* ignore */ }
    setLoading(false);
  }, []);

  useEffect(() => {
    fetchTrades();
  }, [fetchTrades]);

  // Auto-refresh every 10 seconds
  useEffect(() => {
    if (!autoRefresh) return;
    const id = setInterval(fetchTrades, 10_000);
    return () => clearInterval(id);
  }, [autoRefresh, fetchTrades]);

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
              <span className={`animate-ping absolute inline-flex h-full w-full rounded-full opacity-75 ${autoRefresh ? "bg-green-400" : "bg-muted-foreground"}`} />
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
            <div className="h-64 animate-pulse bg-muted/30 rounded" />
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
                {tableTrades.map((t, i) => {
                  const ext = t as Trade & Record<string, unknown>;
                  const rawAmt0 = toNum(t.swap_token_0_amt);
                  const rawAmt1 = toNum(t.swap_token_1_amt);
                  const usd = toNum(t.usd_volume);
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

                  const rowKey = tradeKey(t);
                  const isNew = flashKeys.has(rowKey);

                  return (
                    <tr key={`${txHash}-${i}`} className={isNew ? "animate-trade-flash" : ""}>
                      <td className="px-4 py-2.5 text-muted-foreground whitespace-nowrap">
                        {t.created_at ? timeAgo(t.created_at) : "—"}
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
                        {usd != null ? formatUsd(usd) : "—"}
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

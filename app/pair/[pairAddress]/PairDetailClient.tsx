"use client";

import { useEffect, useRef, useState, useCallback, useMemo } from "react";
import Image from "next/image";
import Link from "next/link";
import { PriceChart } from "@/components/chart/PriceChart";
import { formatNumber, tokenDisplayName } from "@/lib/utils";
import { useTokenImages } from "@/lib/token-image-cache";
import type { Pool } from "@/lib/types";
import type { Candle } from "@/lib/types";
import type { Trade } from "@/lib/types";

type PairDetailClientProps = {
  pool: Pool;
  poolAddress: string;
};

const INTERVALS = ["1m", "5m", "1h", "1d"] as const;

function toNum(v: string | number | null | undefined): number | null {
  if (v == null) return null;
  const n = typeof v === "string" ? parseFloat(v) : v;
  return Number.isNaN(n) ? null : n;
}

function formatUsd(n: number | null): string {
  if (n == null || n === 0) return "—";
  if (n >= 1e9) return "$" + (n / 1e9).toFixed(2) + "B";
  if (n >= 1e6) return "$" + (n / 1e6).toFixed(2) + "M";
  if (n >= 1e3) return "$" + (n / 1e3).toFixed(1) + "K";
  if (n >= 0.01) return "$" + n.toFixed(2);
  if (n > 0) return "$" + n.toFixed(6);
  return "—";
}

function formatAmt(v: string | number | null | undefined): string {
  const n = toNum(v);
  if (n == null) return "—";
  const abs = Math.abs(n);
  const sign = n > 0 ? "+" : n < 0 ? "-" : "";
  if (abs >= 1e6) return sign + (abs / 1e6).toFixed(2) + "M";
  if (abs >= 1e3) return sign + (abs / 1e3).toFixed(1) + "K";
  if (abs >= 1) return sign + abs.toFixed(2);
  if (abs > 0) return sign + abs.toFixed(6);
  return "—";
}

function timeAgo(dateStr: string): string {
  const d = new Date(dateStr);
  if (isNaN(d.getTime())) return "—";
  const sec = Math.floor((Date.now() - d.getTime()) / 1000);
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const days = Math.floor(hr / 24);
  return `${days}d ago`;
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

/** Truncate a token path or address for display */
function truncAddr(raw: string): string {
  if (raw.length <= 16) return raw;
  return raw.slice(0, 8) + "…" + raw.slice(-6);
}

/** Small copy button */
function CopyBtn({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  const copy = useCallback(() => {
    navigator.clipboard.writeText(text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  }, [text]);
  return (
    <button
      onClick={copy}
      className="inline-flex items-center gap-1 rounded border border-border px-2 py-0.5 text-[10px] font-mono text-muted-foreground transition-colors hover:text-primary hover:border-primary/40"
      title={`Copy ${label}`}
    >
      {copied ? (
        <svg className="h-3 w-3 text-green-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><polyline points="20 6 9 17 4 12" /></svg>
      ) : (
        <svg className="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><rect x="9" y="9" width="13" height="13" rx="2" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" /></svg>
      )}
      <span>{label}</span>
    </button>
  );
}

/** Stat cell for the 2-col grid */
function StatCell({ label, value, highlight }: { label: string; value: string; highlight?: boolean }) {
  return (
    <div className="bg-card px-4 py-2.5">
      <span className="text-[10px] uppercase tracking-wider text-muted-foreground block mb-0.5">{label}</span>
      <span className={`text-sm font-semibold tabular-nums ${highlight ? "text-primary" : "text-foreground"}`}>
        {value}
      </span>
    </div>
  );
}

/** Inline address with copy */
function InlineCopyAddr({ label, addr }: { label: string; addr: string }) {
  const [copied, setCopied] = useState(false);
  const short = addr.length > 16 ? addr.slice(0, 6) + "…" + addr.slice(-4) : addr;
  return (
    <button
      onClick={() => { navigator.clipboard.writeText(addr); setCopied(true); setTimeout(() => setCopied(false), 1500); }}
      className="inline-flex items-center gap-1 text-[10px] font-mono text-muted-foreground/70 hover:text-primary transition-colors"
      title={`Copy ${label}: ${addr}`}
    >
      <span className="text-primary/80 font-sans font-medium">{label}</span>
      <span>{short}</span>
      {copied ? (
        <svg className="h-2.5 w-2.5 text-green-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"><polyline points="20 6 9 17 4 12" /></svg>
      ) : (
        <svg className="h-2.5 w-2.5 opacity-50" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><rect x="9" y="9" width="13" height="13" rx="2" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" /></svg>
      )}
    </button>
  );
}

export function PairDetailClient({ pool, poolAddress }: PairDetailClientProps) {
  const [candles, setCandles] = useState<Candle[]>([]);
  const [trades, setTrades] = useState<Trade[]>([]);
  const [interval, setInterval] = useState<"1m" | "5m" | "1h" | "1d">("1h");
  const [loadingCandles, setLoadingCandles] = useState(true);
  const [loadingTrades, setLoadingTrades] = useState(true);
  const [chartHeight, setChartHeight] = useState(800);
  const [change24h, setChange24h] = useState<number | null>(null);
  const [bottomTab, setBottomTab] = useState<"swaps" | "holders">("swaps");
  const [chatOpen, setChatOpen] = useState(false);

  // Horizontal drag-to-resize for the chart box
  const chartBoxRef = useRef<HTMLDivElement>(null);
  const hDragRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const handle = hDragRef.current;
    if (!handle) return;
    let startX = 0;
    let startW = 0;
    let dragging = false;

    const onMouseMove = (e: MouseEvent) => {
      if (!dragging) return;
      e.preventDefault();
      const newW = Math.max(300, startW + (e.clientX - startX));
      if (chartBoxRef.current) chartBoxRef.current.style.flex = `0 0 ${newW}px`;
      // Tell the chart to re-measure its container width
      window.dispatchEvent(new Event("resize"));
    };

    const onMouseUp = () => {
      if (!dragging) return;
      dragging = false;
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };

    const onMouseDown = (e: MouseEvent) => {
      e.preventDefault();
      dragging = true;
      startX = e.clientX;
      startW = chartBoxRef.current?.offsetWidth ?? 600;
      document.body.style.cursor = "col-resize";
      document.body.style.userSelect = "none";
    };

    handle.addEventListener("mousedown", onMouseDown);
    document.addEventListener("mousemove", onMouseMove);
    document.addEventListener("mouseup", onMouseUp);
    return () => {
      handle.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("mousemove", onMouseMove);
      document.removeEventListener("mouseup", onMouseUp);
    };
  }, []);

  useEffect(() => {
    setLoadingCandles(true);
    fetch(
      `/api/candles?pool=${encodeURIComponent(pool.pool_name)}&interval=${interval}&limit=500`
    )
      .then((r) => (r.ok ? r.json() : []))
      .then(setCandles)
      .finally(() => setLoadingCandles(false));
  }, [pool.pool_name, interval]);

  useEffect(() => {
    setLoadingTrades(true);
    fetch(`/api/pair/${poolAddress}/trades?limit=50`)
      .then((r) => (r.ok ? r.json() : []))
      .then(setTrades)
      .finally(() => setLoadingTrades(false));
  }, [poolAddress]);

  // Shared global token image cache
  const pairAssetIds = useMemo(() => {
    const toAssetId = (raw: string) => raw.replace(/\$/g, "/");
    const id0 = pool.token0_asset_id || toAssetId(pool.token0);
    const id1 = pool.token1_asset_id || toAssetId(pool.token1);
    return [id0, id1].filter(Boolean);
  }, [pool.token0, pool.token1, pool.token0_asset_id, pool.token1_asset_id]);
  const tokenImages = useTokenImages(pairAssetIds);

  // Fetch 24h price change
  useEffect(() => {
    const id = pool.token0_asset_id || pool.token0;
    fetch(`/api/price-changes?ids=${encodeURIComponent(id)}`)
      .then((r) => (r.ok ? r.json() : {}))
      .then((data: Record<string, number>) => {
        const val = Object.values(data)[0];
        if (typeof val === "number") setChange24h(val);
      })
      .catch(() => {});
  }, [pool.token0_asset_id, pool.token0]);

  const symbol0 = tokenDisplayName(pool.token0);
  const symbol1 = tokenDisplayName(pool.token1);
  const tvl = toNum(pool.tvl_usd);
  const vol24h = toNum(pool.volume_24h_usd);
  const vol7d = toNum(pool.volume_7d_usd);
  const price = toNum(pool.price_token1_per_token0);
  const r0 = toNum(pool.token0_amount);
  const r1 = toNum(pool.token1_amount);
  const liq = toNum(pool.liquidity);
  const feePct = (pool.fee / 10000).toFixed(pool.fee % 1000 === 0 ? 1 : 2);

  const apr = toNum(pool.apr_24h);
  const assetId0 = pool.token0_asset_id || pool.token0.replace(/\$/g, "/");
  const assetId1 = pool.token1_asset_id || pool.token1.replace(/\$/g, "/");
  const img0 = pool.token0_image || tokenImages[assetId0]?.image || null;
  const img1 = pool.token1_image || tokenImages[assetId1]?.image || null;

  // Build a pump.gala.fun link for launchpad tokens (token path contains eth: or client:)
  const pumpBaseUrl = "https://pump.gala.fun/token/";
  const token0PumpLink = pool.token0.includes("$") && (pool.token0.includes("eth:") || pool.token0.includes("client:"))
    ? `${pumpBaseUrl}${encodeURIComponent(pool.token0)}` : null;
  const token1PumpLink = pool.token1.includes("$") && (pool.token1.includes("eth:") || pool.token1.includes("client:"))
    ? `${pumpBaseUrl}${encodeURIComponent(pool.token1)}` : null;

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="flex flex-wrap items-center gap-3">
        <Link href="/" className="text-muted-foreground hover:text-primary text-sm transition-colors">
          ← Pairs
        </Link>
        <h1 className="text-xl font-bold">
          {symbol0} / {symbol1}
        </h1>
        <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
          Fee {feePct}%
        </span>
        {pool.pool_hash && (
          <CopyBtn text={pool.pool_hash} label={`Pool ${pool.pool_hash.slice(0, 8)}…`} />
        )}
        <CopyBtn text={pool.token0} label={`${symbol0} Address`} />
        <CopyBtn text={pool.token1} label={`${symbol1} Address`} />
      </div>

      {/* Chart + Info panel side by side */}
      <div className="flex gap-0 flex-col lg:flex-row">
        {/* Chart card + horizontal drag handle */}
        <div ref={chartBoxRef} className="flex min-w-0" style={{ flex: "0 0 75%" }}>
          <div className="flex-1 min-w-0 rounded-lg border border-border bg-card">
            <div className="flex items-center justify-between px-3 py-2 border-b border-border">
              <span className="text-xs font-medium text-muted-foreground">Price chart</span>
              <div className="flex gap-1">
                {INTERVALS.map((i) => (
                  <button
                    key={i}
                    onClick={() => setInterval(i)}
                    className={`rounded px-2 py-0.5 text-[10px] font-medium transition-colors ${
                      interval === i
                        ? "bg-primary text-primary-foreground"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {i.toUpperCase()}
                  </button>
                ))}
              </div>
            </div>
            <div className="p-1">
              {loadingCandles ? (
                <div className="animate-pulse rounded bg-muted/30" style={{ height: chartHeight }} />
              ) : (
                <PriceChart data={candles} height={chartHeight} onHeightChange={setChartHeight} />
              )}
            </div>
          </div>
          {/* Horizontal drag handle */}
          <div
            ref={hDragRef}
            className="hidden lg:flex w-2 cursor-col-resize items-center justify-center hover:bg-primary/20 transition-colors"
            title="Drag to resize horizontally"
          >
            <div className="h-10 w-[2px] rounded-full bg-muted-foreground/30" />
          </div>
        </div>

        {/* Stats sidebar — 3 sections */}
        <div className="flex-1 min-w-[280px] flex flex-col gap-3">

          {/* ── Section 1: Price & Market ── */}
          <div className="rounded-lg border border-border bg-card flex-1">
            {/* Token pair hero */}
            <div className="px-4 pt-5 pb-4 flex items-center gap-4">
              <div className="flex items-center -space-x-3">
                {img0 ? (
                  <Image src={img0} alt={symbol0} width={48} height={48} className="rounded-full border-2 border-primary/30 z-10 ring-2 ring-card" />
                ) : (
                  <div className="h-12 w-12 rounded-full bg-gradient-to-br from-primary/30 to-primary/10 border-2 border-primary/30 flex items-center justify-center text-lg font-bold text-primary z-10 ring-2 ring-card">{symbol0[0]}</div>
                )}
                {img1 ? (
                  <Image src={img1} alt={symbol1} width={48} height={48} className="rounded-full border-2 border-primary/30 ring-2 ring-card" />
                ) : (
                  <div className="h-12 w-12 rounded-full bg-gradient-to-br from-primary/30 to-primary/10 border-2 border-primary/30 flex items-center justify-center text-lg font-bold text-primary ring-2 ring-card">{symbol1[0]}</div>
                )}
              </div>
              <div className="flex-1 min-w-0">
                <div className="text-lg font-bold text-foreground leading-tight">{symbol0} / {symbol1}</div>
                <div className="text-[11px] text-muted-foreground mt-0.5">Fee {feePct}%</div>
              </div>
            </div>

            {/* 24H Change — big & prominent */}
            <div className={`mx-4 mb-3 rounded-lg px-4 py-3 flex items-center justify-between ${
              change24h == null
                ? "bg-muted/20 border border-border/50"
                : change24h >= 0
                  ? "bg-green-500/10 border border-green-500/20"
                  : "bg-red-500/10 border border-red-500/20"
            }`}>
              <span className="text-[11px] uppercase tracking-wider text-muted-foreground font-medium">24H Change</span>
              <span className={`text-2xl font-black tabular-nums ${
                change24h == null ? "text-muted-foreground" : change24h >= 0 ? "text-green-400" : "text-red-400"
              }`}>
                {change24h == null ? "—" : `${change24h >= 0 ? "+" : ""}${change24h.toFixed(2)}%`}
              </span>
            </div>

            {/* Price */}
            <div className="px-4 py-3 border-t border-border/50">
              <span className="text-[10px] uppercase tracking-wider text-muted-foreground block mb-1">Price</span>
              <span className="text-xl font-bold tabular-nums text-foreground leading-tight">
                {price != null && price > 0
                  ? (price >= 1 ? price.toFixed(4) : price.toFixed(8))
                  : "—"}
                <span className="text-xs text-muted-foreground font-normal ml-1.5">{symbol1}</span>
              </span>
            </div>

            {/* Token details */}
            <div className="border-t border-border/50 grid grid-cols-2 gap-px bg-border/20">
              <div className="bg-card px-4 py-3 flex items-center gap-2">
                {img0 ? (
                  <Image src={img0} alt={symbol0} width={20} height={20} className="rounded-full" />
                ) : (
                  <div className="h-5 w-5 rounded-full bg-primary/20 flex items-center justify-center text-[9px] font-bold text-primary">{symbol0[0]}</div>
                )}
                <div className="min-w-0">
                  <span className="text-[10px] text-muted-foreground block">{symbol0}</span>
                  <span className="text-[9px] font-mono text-muted-foreground/50 truncate block">{truncAddr(pool.token0)}</span>
                </div>
                <button
                  onClick={() => navigator.clipboard.writeText(pool.token0)}
                  className="ml-auto text-muted-foreground/40 hover:text-primary transition-colors shrink-0"
                  title={`Copy ${symbol0} address`}
                >
                  <svg className="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><rect x="9" y="9" width="13" height="13" rx="2" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" /></svg>
                </button>
              </div>
              <div className="bg-card px-4 py-3 flex items-center gap-2">
                {img1 ? (
                  <Image src={img1} alt={symbol1} width={20} height={20} className="rounded-full" />
                ) : (
                  <div className="h-5 w-5 rounded-full bg-primary/20 flex items-center justify-center text-[9px] font-bold text-primary">{symbol1[0]}</div>
                )}
                <div className="min-w-0">
                  <span className="text-[10px] text-muted-foreground block">{symbol1}</span>
                  <span className="text-[9px] font-mono text-muted-foreground/50 truncate block">{truncAddr(pool.token1)}</span>
                </div>
                <button
                  onClick={() => navigator.clipboard.writeText(pool.token1)}
                  className="ml-auto text-muted-foreground/40 hover:text-primary transition-colors shrink-0"
                  title={`Copy ${symbol1} address`}
                >
                  <svg className="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><rect x="9" y="9" width="13" height="13" rx="2" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" /></svg>
                </button>
              </div>
            </div>

            {/* Pool hash */}
            {pool.pool_hash && (
              <div className="border-t border-border/50 px-4 py-2 flex items-center justify-between">
                <span className="text-[10px] text-muted-foreground">Pool Hash</span>
                <div className="flex items-center gap-1.5">
                  <span className="text-[9px] font-mono text-muted-foreground/50">{truncAddr(pool.pool_hash)}</span>
                  <button
                    onClick={() => navigator.clipboard.writeText(pool.pool_hash!)}
                    className="text-muted-foreground/40 hover:text-primary transition-colors"
                    title="Copy Pool Hash"
                  >
                    <svg className="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><rect x="9" y="9" width="13" height="13" rx="2" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" /></svg>
                  </button>
                </div>
              </div>
            )}

            {/* Links & Socials */}
            <div className="border-t border-border/50 px-4 py-3">
              <span className="text-[10px] uppercase tracking-wider text-muted-foreground font-medium block mb-2">Links &amp; Socials</span>
              <div className="flex flex-wrap items-center gap-1.5">
                {token0PumpLink && (
                  <a href={token0PumpLink} target="_blank" rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-[10px] text-muted-foreground transition-colors hover:text-primary hover:border-primary/40">
                    <svg className="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M6 3v12l6-3 6 3V3H6z" /></svg>
                    {symbol0} on Pump
                  </a>
                )}
                {token1PumpLink && (
                  <a href={token1PumpLink} target="_blank" rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-[10px] text-muted-foreground transition-colors hover:text-primary hover:border-primary/40">
                    <svg className="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M6 3v12l6-3 6 3V3H6z" /></svg>
                    {symbol1} on Pump
                  </a>
                )}
                <a href="https://galascan.gala.com" target="_blank" rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-[10px] text-muted-foreground transition-colors hover:text-primary hover:border-primary/40">
                  <svg className="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="11" cy="11" r="8" /><path d="M21 21l-4.35-4.35" /></svg>
                  GalaScan
                </a>
                <a href="https://swap.gala.com" target="_blank" rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-[10px] text-muted-foreground transition-colors hover:text-primary hover:border-primary/40">
                  <svg className="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M7 16V4m0 0L3 8m4-4l4 4M17 8v12m0 0l4-4m-4 4l-4-4" /></svg>
                  Trade on DEX
                </a>
                <span className="text-[9px] text-muted-foreground/40 italic ml-1">More socials coming soon</span>
              </div>
            </div>
          </div>

          {/* ── Section 2: Pool Stats ── */}
          <div className="rounded-lg border border-border bg-card">
            <div className="px-4 py-2 border-b border-border">
              <span className="text-[10px] uppercase tracking-wider text-muted-foreground font-semibold">Pool Stats</span>
            </div>
            <div className="grid grid-cols-2 gap-px bg-border/30">
              <StatCell label="24H Volume" value={formatUsd(vol24h)} highlight />
              <StatCell label="7D Volume" value={formatUsd(vol7d)} highlight />
              <StatCell label="TVL" value={formatUsd(tvl)} highlight />
              <StatCell label="APR (24H)" value={apr != null ? `${apr.toFixed(2)}%` : "—"} highlight />
              <StatCell label="Fee Tier" value={`${feePct}%`} />
              <StatCell label="Liquidity" value={liq != null && liq > 0 ? formatNumber(liq) : "—"} />
            </div>
          </div>

          {/* ── Section 3: Reserves ── */}
          <div className="rounded-lg border border-border bg-card">
            <div className="px-4 py-2 border-b border-border">
              <span className="text-[10px] uppercase tracking-wider text-muted-foreground font-semibold">Reserves</span>
            </div>
            <div className="grid grid-cols-2 gap-px bg-border/30">
              <StatCell label={`Pooled ${symbol0}`} value={formatNumber(r0)} />
              <StatCell label={`Pooled ${symbol1}`} value={formatNumber(r1)} />
            </div>
            {r0 != null && r1 != null && (r0 + r1) > 0 && (
              <div className="px-4 py-2.5 border-t border-border/50">
                <div className="flex justify-between text-[10px] text-muted-foreground mb-1">
                  <span>{symbol0} ({((r0 / (r0 + r1)) * 100).toFixed(1)}%)</span>
                  <span>{symbol1} ({((r1 / (r0 + r1)) * 100).toFixed(1)}%)</span>
                </div>
                <div className="h-1.5 rounded-full bg-muted/30 overflow-hidden flex">
                  <div className="bg-primary/70 rounded-l-full" style={{ width: `${Math.min(95, Math.max(5, (r0 / (r0 + r1)) * 100))}%` }} />
                  <div className="bg-primary/30 flex-1 rounded-r-full" />
                </div>
              </div>
            )}
            {pool.updated_at && (
              <div className="border-t border-border/50 flex items-center justify-between px-4 py-2">
                <span className="text-[10px] uppercase tracking-wider text-muted-foreground">Last Updated</span>
                <span className="text-xs tabular-nums text-muted-foreground">{timeAgo(String(pool.updated_at))}</span>
              </div>
            )}
          </div>

        </div>
      </div>

      {/* Recent Swaps / Top Holders tabs */}
      <div className="rounded-lg border border-border bg-card">
        <div className="flex items-center justify-between px-4 py-0 border-b border-border">
          <div className="flex items-center gap-0">
            <button
              onClick={() => setBottomTab("swaps")}
              className={`px-4 py-2.5 text-sm font-bold transition-colors relative ${
                bottomTab === "swaps"
                  ? "text-foreground"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              Recent Swaps
              {bottomTab === "swaps" && (
                <span className="absolute bottom-0 left-0 right-0 h-[2px] bg-primary rounded-t" />
              )}
            </button>
            <button
              onClick={() => setBottomTab("holders")}
              className={`px-4 py-2.5 text-sm font-bold transition-colors relative ${
                bottomTab === "holders"
                  ? "text-foreground"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              Top Holders
              {bottomTab === "holders" && (
                <span className="absolute bottom-0 left-0 right-0 h-[2px] bg-primary rounded-t" />
              )}
            </button>
          </div>
        </div>

        {/* ─── Swaps tab content ─── */}
        {bottomTab === "swaps" && (
          <div className="overflow-x-auto">
            {loadingTrades ? (
              <div className="h-48 animate-pulse bg-muted/30" />
            ) : trades.length === 0 ? (
              <p className="text-muted-foreground text-sm p-4">No swaps found.</p>
            ) : (
              <table className="screener-table w-full text-xs">
                <thead>
                  <tr className="border-b border-border text-muted-foreground text-[10px] uppercase tracking-wider">
                    <th className="px-4 py-2.5 text-left font-medium">Age</th>
                    <th className="px-4 py-2.5 text-left font-medium">Type</th>
                    <th className="px-4 py-2.5 text-right font-medium">Amount 0</th>
                    <th className="px-4 py-2.5 text-right font-medium">Amount 1</th>
                    <th className="px-4 py-2.5 text-right font-medium">USD</th>
                    <th className="px-4 py-2.5 text-right font-medium">Tx</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/40">
                  {trades.slice(0, 30).map((t, i) => {
                    const amt0 = toNum(t.swap_token_0_amt);
                    const amt1 = toNum(t.swap_token_1_amt);
                    const isBuy = amt0 != null && amt0 < 0;
                    const usd = toNum(t.usd_volume);
                    const txHash = t.tx_number ?? "";
                    const txShort = txHash.length > 12
                      ? `${txHash.slice(0, 6)}…${txHash.slice(-4)}`
                      : txHash;
                    const txUrl = `https://chainmeter.net/tx/index.html?tx=${encodeURIComponent(txHash)}`;
                    return (
                      <tr key={`${txHash}-${i}`}>
                        <td className="px-4 py-2.5 text-muted-foreground whitespace-nowrap">
                          {t.created_at ? timeAgo(t.created_at) : "—"}
                        </td>
                        <td className="px-4 py-2.5">
                          <span className={`inline-flex items-center gap-1 font-medium ${isBuy ? "text-green-400" : "text-red-400"}`}>
                            <span className={`inline-block h-1.5 w-1.5 rounded-full ${isBuy ? "bg-green-400" : "bg-red-400"}`} />
                            {isBuy ? "Buy" : "Sell"}
                          </span>
                        </td>
                        <td className="px-4 py-2.5 text-right tabular-nums text-foreground whitespace-nowrap">
                          {formatAmt(amt0)} <span className="text-muted-foreground text-[10px]">{symbol0}</span>
                        </td>
                        <td className="px-4 py-2.5 text-right tabular-nums text-foreground whitespace-nowrap">
                          {formatAmt(amt1)} <span className="text-muted-foreground text-[10px]">{symbol1}</span>
                        </td>
                        <td className="px-4 py-2.5 text-right tabular-nums font-medium text-foreground whitespace-nowrap">
                          {usd != null ? formatUsd(usd) : "—"}
                          <TradeSizeIcon usd={usd} />
                        </td>
                        <td className="px-4 py-2.5 text-right">
                          <div className="inline-flex items-center gap-1.5 justify-end">
                            <a
                              href={txUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="font-mono text-primary/80 hover:text-primary hover:underline transition-colors"
                              title={txHash}
                            >
                              {txShort}
                            </a>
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
        )}

        {/* ─── Top Holders tab content (coming soon) ─── */}
        {bottomTab === "holders" && (
          <div className="flex flex-col items-center justify-center py-16 gap-4">
            <div className="flex h-14 w-14 items-center justify-center rounded-full bg-primary/10">
              <svg className="h-7 w-7 text-primary/60" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
                <circle cx="9" cy="7" r="4" />
                <path d="M22 21v-2a4 4 0 0 0-3-3.87" />
                <path d="M16 3.13a4 4 0 0 1 0 7.75" />
              </svg>
            </div>
            <h3 className="text-sm font-bold text-foreground">Top Holders</h3>
            <p className="text-xs text-muted-foreground text-center max-w-sm">
              View token holder distribution, top wallets, and concentration metrics for this pair.
            </p>
            <span className="text-[10px] text-primary/70 border border-primary/30 rounded px-2 py-0.5">
              Coming Soon
            </span>
            <p className="text-[10px] text-amber-300/70 mt-2 max-w-xs leading-snug">
              Unlock by burning <span className="font-bold text-amber-300">$MOON</span>
            </p>
          </div>
        )}
      </div>

      {/* ─── Chat pop-out button ─── */}
      <button
        onClick={() => setChatOpen(!chatOpen)}
        className="fixed bottom-5 right-5 z-50 flex h-12 w-12 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-lg shadow-primary/25 hover:scale-105 hover:shadow-primary/40 transition-all"
        title="Chat"
      >
        {chatOpen ? (
          <svg className="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
            <path d="M18 6L6 18" /><path d="M6 6l12 12" />
          </svg>
        ) : (
          <svg className="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
          </svg>
        )}
      </button>

      {/* ─── Chat panel ─── */}
      {chatOpen && (
        <div className="fixed bottom-20 right-5 z-50 w-80 rounded-xl border border-border bg-card shadow-2xl overflow-hidden">
          <div className="flex items-center justify-between px-4 py-3 border-b border-border bg-[hsl(var(--sidebar))]">
            <div className="flex items-center gap-2">
              <svg className="h-4 w-4 text-primary" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
              </svg>
              <span className="text-sm font-bold text-foreground">Chat</span>
            </div>
            <button onClick={() => setChatOpen(false)} className="text-muted-foreground hover:text-foreground transition-colors">
              <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                <path d="M18 6L6 18" /><path d="M6 6l12 12" />
              </svg>
            </button>
          </div>
          <div className="flex flex-col items-center justify-center py-12 px-6 gap-3">
            <svg className="h-10 w-10 text-primary/30" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
              <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
              <path d="M8 10h.01" /><path d="M12 10h.01" /><path d="M16 10h.01" />
            </svg>
            <p className="text-sm font-bold text-foreground">Token Chat</p>
            <p className="text-xs text-muted-foreground text-center">
              Discuss this token with other traders in real time.
            </p>
            <span className="text-[10px] text-primary/70 border border-primary/30 rounded px-2 py-0.5">
              Coming Soon
            </span>
            <p className="text-[10px] text-amber-300/70 mt-2 max-w-xs leading-snug">
              Unlock by burning <span className="font-bold text-amber-300">$MOON</span>
            </p>
          </div>
        </div>
      )}
    </div>
  );
}

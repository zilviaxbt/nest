"use client";

import { useState } from "react";
import Image from "next/image";
import type { Candle, Pool } from "@/lib/types";
import { formatNumber, rawTokenToNumber } from "@/lib/utils";

const explorerBase =
  process.env.NEXT_PUBLIC_EXPLORER_URL?.replace(/\/$/, "") || "";

export type PairActivity = {
  windowSec: number;
  buys: number;
  sells: number;
  buyVolumeUsd: number;
  sellVolumeUsd: number;
  buyers: number;
  sellers: number;
  poolAgeSec: number | null;
};

/** One rolling window of the DexScreener-style pair stats (backend PairStatsDTO). */
export type WindowStats = {
  volumeUsd: number;
  volumeNative: number;
  txns: number;
  buys: number;
  sells: number;
  buyVolumeUsd: number;
  sellVolumeUsd: number;
  makers: number;
  /** Fractional change over the window (0.05 = +5%), or null when unknown. */
  priceChange: number | null;
};

export type PairStats = {
  pair: string;
  priceUsd: number | null;
  priceNative: number | null;
  windows: {
    m5: WindowStats;
    h1: WindowStats;
    h6: WindowStats;
    h24: WindowStats;
  };
  lastTs: number;
};

type TokenImageInfo = {
  asset_address?: string | null;
  price_usd?: number | null;
  description?: string | null;
  decimals?: number | null;
  supply?: string | null;
};

export type PairMarketPanelProps = {
  pool: Pool;
  symbol0: string;
  symbol1: string;
  assetId0: string;
  assetId1: string;
  img0: string | null;
  img1: string | null;
  priceNative: number | null;
  change24h: number | null;
  candles: Candle[];
  activity: PairActivity | null;
  stats: PairStats | null;
  tokenImages: Record<string, TokenImageInfo>;
  baseTokenInfo?: {
    assetId?: string;
    supply?: string | null;
    decimals?: number | null;
    holders?: number | null;
  };
  feePct: string;
  onOpenHolders?: () => void;
};

const SUBSCRIPTS = "₀₁₂₃₄₅₆₇₈₉";
const PERF_WINDOWS = [
  { id: "5m", label: "5M", sec: 300, statKey: "m5" },
  { id: "1h", label: "1H", sec: 3600, statKey: "h1" },
  { id: "6h", label: "6H", sec: 21600, statKey: "h6" },
  { id: "24h", label: "24H", sec: 86400, statKey: "h24" },
] as const;

function toNum(v: string | number | null | undefined): number | null {
  if (v == null) return null;
  const n = typeof v === "string" ? parseFloat(v) : v;
  return Number.isNaN(n) ? null : n;
}

function formatUsd(n: number | null, compact = false): string {
  if (n == null || n <= 0) return "—";
  if (compact) {
    if (n >= 1e9) return "$" + (n / 1e9).toFixed(2) + "B";
    if (n >= 1e6) return "$" + (n / 1e6).toFixed(2) + "M";
    if (n >= 1e3) return "$" + (n / 1e3).toFixed(1) + "K";
  }
  if (n >= 1000) return "$" + n.toLocaleString(undefined, { maximumFractionDigits: 0 });
  if (n >= 1) return "$" + n.toFixed(2);
  if (n >= 0.01) return "$" + n.toFixed(4);
  if (n > 0) return "$" + n.toFixed(6);
  return "—";
}

function formatUsdPrice(n: number | null): string {
  if (n == null || n <= 0) return "—";
  if (n >= 1000) return "$" + n.toLocaleString(undefined, { maximumFractionDigits: 2 });
  if (n >= 1) return "$" + n.toFixed(2);
  if (n >= 0.01) return "$" + n.toFixed(4);
  return "$" + n.toFixed(6);
}

function formatNativeSubscript(price: number, symbol: string): string {
  if (!Number.isFinite(price) || price <= 0) return "—";
  if (price >= 0.0001) return `${price.toFixed(6)} ${symbol}`;
  const s = price.toFixed(24);
  const m = s.match(/^0\.(0+)([1-9]\d{0,3})/);
  if (!m) return `${price.toExponential(2)} ${symbol}`;
  const sub = m[1]
    .length.toString()
    .split("")
    .map((d) => SUBSCRIPTS[Number(d)] ?? d)
    .join("");
  return `0.0${sub}${m[2]} ${symbol}`;
}

function formatDuration(sec: number | null): string {
  if (sec == null || sec < 0) return "—";
  const d = Math.floor(sec / 86400);
  sec %= 86400;
  const h = Math.floor(sec / 3600);
  sec %= 3600;
  const m = Math.floor(sec / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m`;
  return `${sec}s`;
}

function truncAddr(raw: string): string {
  if (raw.length <= 16) return raw;
  return raw.slice(0, 6) + "…" + raw.slice(-4);
}

function priceChangeInWindow(candles: Candle[], windowSec: number): number | null {
  if (candles.length < 2) return null;
  const cutoff = Math.floor(Date.now() / 1000) - windowSec;
  const window = candles.filter((c) => c.time >= cutoff);
  if (window.length < 2) return null;
  const open = window[0]!.open;
  const close = window[window.length - 1]!.close;
  if (open <= 0) return null;
  return ((close - open) / open) * 100;
}

function MiniBar({ buyPct }: { buyPct: number }) {
  return (
    <div className="h-1 rounded-full overflow-hidden flex bg-muted/40">
      <div className="bg-green-500/80" style={{ width: `${buyPct}%` }} />
      <div className="bg-red-500/80 flex-1" />
    </div>
  );
}

function AddrChip({
  label,
  address,
  imgSrc,
}: {
  label: string;
  address: string;
  imgSrc?: string | null;
}) {
  const url = explorerBase
    ? `${explorerBase}/address/${encodeURIComponent(address)}`
    : null;
  return (
    <div className="inline-flex items-center gap-1 rounded-md border border-border/60 bg-muted/20 px-1.5 py-0.5">
      {imgSrc ? (
        <Image src={imgSrc} alt={label} width={12} height={12} className="rounded-full" />
      ) : (
        <span className="text-[8px] font-bold text-muted-foreground">{label[0]}</span>
      )}
      <span className="text-[9px] text-muted-foreground">{label}</span>
      {url ? (
        <a
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          className="text-[9px] font-mono text-primary/80 hover:text-primary"
          title={address}
        >
          {truncAddr(address)}
        </a>
      ) : (
        <span className="text-[9px] font-mono text-muted-foreground">{truncAddr(address)}</span>
      )}
      <button
        type="button"
        onClick={() => navigator.clipboard.writeText(address)}
        className="text-muted-foreground/40 hover:text-primary"
        title="Copy"
      >
        <svg className="h-2.5 w-2.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
          <rect x="9" y="9" width="13" height="13" rx="2" />
          <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
        </svg>
      </button>
    </div>
  );
}

/**
 * Dense market-stats panel for pair / token pages. Kept informational but
 * tight so a Nest Swap widget can sit above it without burying the data.
 */
export function PairMarketPanel({
  pool,
  symbol0,
  symbol1,
  assetId0,
  assetId1,
  img0,
  img1,
  priceNative,
  change24h,
  candles,
  activity,
  stats,
  tokenImages,
  baseTokenInfo,
  feePct,
  onOpenHolders,
}: PairMarketPanelProps) {
  const poolExt = pool as Pool & {
    price_usd?: number | null;
    fdv_usd?: number | null;
    market_cap_usd?: number | null;
    txns_24h?: number | null;
  };

  const tvl = toNum(pool.tvl_usd);
  const vol24h = toNum(pool.volume_24h_usd);
  const r0 = toNum(pool.token0_amount);
  const r1 = toNum(pool.token1_amount);

  const baseInfo = tokenImages[assetId0] ?? {};
  let usdPrice = baseInfo.price_usd ?? toNum(poolExt.price_usd);
  if ((usdPrice == null || usdPrice <= 0) && priceNative != null && priceNative > 0) {
    const quoteUsd = tokenImages[assetId1]?.price_usd ?? null;
    if (quoteUsd != null && quoteUsd > 0) usdPrice = priceNative * quoteUsd;
  }

  const decimals = baseTokenInfo?.decimals ?? baseInfo.decimals ?? 18;
  const supplyRaw = baseTokenInfo?.supply ?? baseInfo.supply ?? null;
  const baseSupply = rawTokenToNumber(supplyRaw, decimals);
  const poolMcap = toNum(poolExt.market_cap_usd ?? poolExt.fdv_usd);
  const computedMcap =
    usdPrice != null && baseSupply != null && baseSupply > 0 ? usdPrice * baseSupply : null;
  const mcap = poolMcap ?? computedMcap;
  const fdv = poolMcap ?? computedMcap;

  const price0Usd = tokenImages[assetId0]?.price_usd ?? usdPrice;
  const price1Usd = tokenImages[assetId1]?.price_usd ?? null;
  const usdR0 = price0Usd != null && r0 != null ? price0Usd * r0 : null;
  const usdR1 = price1Usd != null && r1 != null ? price1Usd * r1 : null;
  const liquidityUsd =
    usdR0 != null || usdR1 != null ? (usdR0 ?? 0) + (usdR1 ?? 0) : tvl;

  // Prefer backend multi-window stats (accurate, DexScreener-parity); fall back to
  // client-side candle deltas / the 24h price-change prop until stats load.
  const perfChanges = PERF_WINDOWS.map((w) => {
    const winStat = stats?.windows?.[w.statKey];
    const pct =
      winStat && winStat.priceChange != null
        ? winStat.priceChange * 100
        : w.id === "24h" && change24h != null
          ? change24h
          : priceChangeInWindow(candles, w.sec);
    return { ...w, pct };
  });

  const [selectedPerf, setSelectedPerf] = useState<(typeof PERF_WINDOWS)[number]["id"]>("24h");
  const activePerf = perfChanges.find((p) => p.id === selectedPerf) ?? perfChanges[3]!;

  // Activity block follows the selected window when backend stats are available;
  // otherwise it shows the single 24h `activity` payload (legacy behavior).
  const selWin = stats?.windows?.[activePerf.statKey] ?? null;
  const actLabel = selWin ? activePerf.label : "24H";
  const actBuys = selWin ? selWin.buys : activity?.buys ?? 0;
  const actSells = selWin ? selWin.sells : activity?.sells ?? 0;
  const actBuyVol = selWin ? selWin.buyVolumeUsd : activity?.buyVolumeUsd ?? 0;
  const actSellVol = selWin ? selWin.sellVolumeUsd : activity?.sellVolumeUsd ?? 0;
  const actMakers = selWin ? selWin.makers : activity ? activity.buyers + activity.sellers : 0;
  const actTxTotal = actBuys + actSells;
  const actVolTotal = actBuyVol + actSellVol;
  const actTxBuyPct = actTxTotal > 0 ? (actBuys / actTxTotal) * 100 : 50;
  const actVolBuyPct = actVolTotal > 0 ? (actBuyVol / actVolTotal) * 100 : 50;
  const showActivity = selWin != null || actTxTotal > 0;

  const txTotal = activity ? activity.buys + activity.sells : 0;

  const pairAddr = pool.pool_hash ?? pool.pool_name;
  const token0Addr = tokenImages[assetId0]?.asset_address ?? assetId0;
  const token1Addr = tokenImages[assetId1]?.asset_address ?? assetId1;
  const txnsDisplay = toNum(poolExt.txns_24h) ?? txTotal;

  return (
    <div className="rounded-xl border border-border/70 bg-card overflow-hidden">
      {/* Header + price */}
      <div className="flex items-start gap-2.5 px-3 pt-3 pb-2.5 border-b border-border/40">
        <div className="flex items-center -space-x-1.5 shrink-0 pt-0.5">
          {img0 ? (
            <Image src={img0} alt={symbol0} width={32} height={32} className="rounded-full border-2 border-card z-10" />
          ) : (
            <div className="h-8 w-8 rounded-full bg-primary/20 flex items-center justify-center text-xs font-bold text-primary z-10 border-2 border-card">
              {symbol0[0]}
            </div>
          )}
          {img1 ? (
            <Image src={img1} alt={symbol1} width={32} height={32} className="rounded-full border-2 border-card" />
          ) : (
            <div className="h-8 w-8 rounded-full bg-primary/20 flex items-center justify-center text-xs font-bold text-primary border-2 border-card">
              {symbol1[0]}
            </div>
          )}
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="text-sm font-bold truncate">
              {symbol0}
              <span className="text-muted-foreground/50 font-medium"> / {symbol1}</span>
            </span>
            <span className="text-[9px] text-muted-foreground/70">V2 · {feePct}%</span>
          </div>
          <div className="mt-0.5 flex items-baseline gap-2 flex-wrap">
            <span className="text-xl font-black tabular-nums leading-none text-foreground">
              {formatUsdPrice(usdPrice)}
            </span>
            <span
              className={`text-sm font-bold tabular-nums ${
                activePerf.pct == null
                  ? "text-muted-foreground"
                  : activePerf.pct >= 0
                    ? "text-green-400"
                    : "text-red-400"
              }`}
            >
              {activePerf.pct == null
                ? "—"
                : `${activePerf.pct >= 0 ? "+" : ""}${activePerf.pct.toFixed(2)}%`}
            </span>
          </div>
          {priceNative != null && priceNative > 0 ? (
            <div className="mt-0.5 text-[11px] tabular-nums text-muted-foreground">
              {formatNativeSubscript(priceNative, symbol1)}
            </div>
          ) : null}
        </div>
        {onOpenHolders ? (
          <button
            type="button"
            onClick={onOpenHolders}
            className="shrink-0 rounded-md border border-border px-2 py-1 text-[10px] font-semibold text-muted-foreground hover:text-foreground hover:border-primary/40"
          >
            Holders
          </button>
        ) : null}
      </div>

      {/* Liquidity · FDV · Mkt Cap */}
      <div className="grid grid-cols-3 divide-x divide-border/40 border-b border-border/40">
        {[
          { label: "Liq", value: formatUsd(liquidityUsd, true) },
          { label: "FDV", value: formatUsd(fdv, true) },
          { label: "MCap", value: formatUsd(mcap, true) },
        ].map((cell) => (
          <div key={cell.label} className="px-2 py-2 text-center">
            <div className="text-[8px] uppercase tracking-wider text-muted-foreground/80">{cell.label}</div>
            <div className="text-[12px] font-bold tabular-nums text-foreground">{cell.value}</div>
          </div>
        ))}
      </div>

      {/* Performance windows — all four visible */}
      <div className="grid grid-cols-4 gap-1 border-b border-border/40 px-2 py-2">
        {perfChanges.map((p) => {
          const selected = selectedPerf === p.id;
          const color =
            p.pct == null
              ? "text-muted-foreground"
              : p.pct >= 0
                ? "text-green-400"
                : "text-red-400";
          return (
            <button
              key={p.id}
              type="button"
              onClick={() => setSelectedPerf(p.id)}
              className={`rounded-md px-1 py-1.5 text-center transition-colors ${
                selected ? "bg-muted" : "hover:bg-muted/50"
              }`}
            >
              <div className="text-[8px] font-semibold uppercase tracking-wider text-muted-foreground">
                {p.label}
              </div>
              <div className={`text-[11px] font-bold tabular-nums ${color}`}>
                {p.pct == null ? "—" : `${p.pct >= 0 ? "+" : ""}${p.pct.toFixed(1)}%`}
              </div>
            </button>
          );
        })}
      </div>

      {/* Activity for the selected window (falls back to 24h) — condensed */}
      {showActivity ? (
        <div className="space-y-1.5 border-b border-border/40 px-3 py-2">
          <div className="flex items-center justify-between">
            <span className="text-[9px] font-semibold uppercase tracking-wider text-muted-foreground">
              {actLabel} Txns
            </span>
            <span className="text-[10px] tabular-nums">
              <span className="text-green-400">{actBuys.toLocaleString()}</span>
              <span className="mx-1 text-muted-foreground/40">/</span>
              <span className="text-red-400">{actSells.toLocaleString()}</span>
            </span>
          </div>
          <MiniBar buyPct={actTxBuyPct} />
          <div className="flex items-center justify-between">
            <span className="text-[9px] font-semibold uppercase tracking-wider text-muted-foreground">
              Volume
            </span>
            <span className="text-[10px] tabular-nums">
              <span className="text-green-400">{formatUsd(actBuyVol, true)}</span>
              <span className="mx-1 text-muted-foreground/40">/</span>
              <span className="text-red-400">{formatUsd(actSellVol, true)}</span>
            </span>
          </div>
          <MiniBar buyPct={actVolBuyPct} />
          <div className="flex items-center justify-between">
            <span className="text-[9px] font-semibold uppercase tracking-wider text-muted-foreground">
              Makers
            </span>
            <span className="text-[10px] tabular-nums text-foreground">
              {actMakers.toLocaleString()}
            </span>
          </div>
        </div>
      ) : null}

      {/* Reserves + 24h summary in one denser grid */}
      <div className="grid grid-cols-2 gap-px bg-border/30 border-b border-border/40 text-[11px]">
        <div className="bg-card px-3 py-2">
          <div className="text-[8px] uppercase tracking-wider text-muted-foreground">
            Pooled {symbol0}
          </div>
          <div className="font-semibold tabular-nums text-foreground">{formatNumber(r0)}</div>
          {usdR0 != null && usdR0 > 0 ? (
            <div className="text-[10px] tabular-nums text-muted-foreground">{formatUsd(usdR0, true)}</div>
          ) : null}
        </div>
        <div className="bg-card px-3 py-2">
          <div className="text-[8px] uppercase tracking-wider text-muted-foreground">
            Pooled {symbol1}
          </div>
          <div className="font-semibold tabular-nums text-foreground">{formatNumber(r1)}</div>
          {usdR1 != null && usdR1 > 0 ? (
            <div className="text-[10px] tabular-nums text-muted-foreground">{formatUsd(usdR1, true)}</div>
          ) : null}
        </div>
        <div className="bg-card px-3 py-2">
          <div className="text-[8px] uppercase tracking-wider text-muted-foreground">24H Vol</div>
          <div className="font-bold tabular-nums text-primary">{formatUsd(vol24h, true)}</div>
        </div>
        <div className="bg-card px-3 py-2">
          <div className="text-[8px] uppercase tracking-wider text-muted-foreground">24H Txns</div>
          <div className="font-bold tabular-nums text-foreground">{txnsDisplay.toLocaleString()}</div>
        </div>
      </div>

      {/* Age + addresses */}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 px-3 py-2">
        <span className="text-[10px] text-muted-foreground">
          Created{" "}
          <span className="tabular-nums text-foreground">
            {formatDuration(activity?.poolAgeSec ?? null)} ago
          </span>
        </span>
        {pairAddr.startsWith("0x") ? <AddrChip label="Pair" address={pairAddr} /> : null}
        {token0Addr.startsWith("0x") ? (
          <AddrChip label={symbol0} address={token0Addr} imgSrc={img0} />
        ) : null}
        {token1Addr.startsWith("0x") ? (
          <AddrChip label={symbol1} address={token1Addr} imgSrc={img1} />
        ) : null}
        {token0Addr.startsWith("0x") ? (
          <a
            href={`https://twitter.com/search?q=${encodeURIComponent(token0Addr)}`}
            target="_blank"
            rel="noopener noreferrer"
            className="text-[10px] text-muted-foreground hover:text-primary"
          >
            Search on X
          </a>
        ) : null}
      </div>
    </div>
  );
}

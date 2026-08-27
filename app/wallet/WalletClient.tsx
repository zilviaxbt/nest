"use client";

import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import Link from "next/link";
import { formatSignedAmount, formatTimeAgo, formatUsdCompactMicro } from "@/lib/format";
import { formatDelta } from "@/lib/market-format";
import { useWallet } from "@/lib/wallet/context";
import { NestTierWidget } from "@/components/mynest/NestTierWidget";
import { PageHeader } from "@/components/layout/PageHeader";
import { WidgetDataAge } from "@/components/mynest/WidgetDataAge";
import { CopyAckButton } from "@/components/intel/CopyAckButton";
import { EXPLORER_BASE } from "@/lib/explorer/links";
import { NumbersStrip } from "@/components/wallet/NumbersStrip";
import { PortfolioTreemap, buildTreemapTiles } from "@/components/wallet/PortfolioTreemap";
import { PulseDonut } from "@/components/wallet/PulseDonut";
import { MoversList } from "@/components/wallet/MoversList";
import { PositionsTable } from "@/components/wallet/PositionsTable";
import { CollectionsHeldTable } from "@/components/wallet/CollectionsHeldTable";
import { useNestfolio, getNestfolioLastFetch } from "@/components/wallet/useNestfolio";

/** Polled at 60s by useNestfolio; anything older than 2 minutes is honestly
 * stale (same budget as the /defi page feed). */
const BALANCES_BUDGET_MS = 120_000;

/* ===============================================================
   Shared helpers & icons
   =============================================================== */

const WalletSvg = ({ className }: { className?: string }) => (
  <svg
    className={className ?? "h-10 w-10 text-primary"}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <rect x="2" y="6" width="20" height="14" rx="2" />
    <path d="M2 10h20" />
    <circle cx="18" cy="16" r="1.5" />
    <path d="M22 6V5a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v1" />
  </svg>
);

function WalletIcon({ src, name, size = 32 }: { src: string; name: string; size?: number }) {
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img src={src} alt={name} width={size} height={size} className="rounded-lg" />
  );
}

interface RawTx {
  hash?: string;
  createdAt?: string;
  from?: string;
  to?: string;
  type?: string;
  assetId?: string;
  quantity?: number | string | null;
  usdVolume?: number | string | null;
  raw?: {
    direction?: "in" | "out";
    symbol?: string | null;
    name?: string | null;
  };
  // legacy snake_case (compat)
  block_number?: number;
  tx_number?: string;
  created_at?: string;
  tx_type?: string;
  tx_subtype?: string;
  sender?: string;
  recipient?: string;
  usd_volume?: number | string | null;
  asset_id?: string;
}

/* ===============================================================
   Portfolio Value Chart (lightweight-charts area chart)
   =============================================================== */

type WalletValueRange = "1d" | "7d" | "30d" | "1y" | "all";

const WALLET_VALUE_RANGES: { id: WalletValueRange; label: string; days: number | null }[] = [
  { id: "1d", label: "1D", days: 1 },
  { id: "7d", label: "7D", days: 7 },
  { id: "30d", label: "30D", days: 30 },
  { id: "1y", label: "1Y", days: 365 },
  { id: "all", label: "All", days: null },
];

function PortfolioValueChart({
  valueHistory,
  liveValue,
}: {
  valueHistory: { time: number; value: number }[];
  liveValue: number;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const chartInstanceRef = useRef<{ remove: () => void } | null>(null);
  const [range, setRange] = useState<WalletValueRange>("7d");

  const chartData = useMemo(() => {
    const sorted = [...valueHistory]
      .filter((p) => Number.isFinite(p.time) && Number.isFinite(p.value) && p.value >= 0)
      .sort((a, b) => a.time - b.time);

    const nowSec = Math.floor(Date.now() / 1000);
    if (liveValue > 0) {
      const last = sorted[sorted.length - 1];
      if (last && nowSec - last.time < 120) last.value = liveValue;
      else sorted.push({ time: nowSec, value: liveValue });
    }

    const spec = WALLET_VALUE_RANGES.find((r) => r.id === range);
    if (!spec || spec.days == null || sorted.length === 0) return sorted;

    const cutoff = nowSec - spec.days * 86_400;
    // Keep the last point before the window so the series has a baseline.
    let baseline: { time: number; value: number } | null = null;
    const inRange: { time: number; value: number }[] = [];
    for (const p of sorted) {
      if (p.time < cutoff) baseline = p;
      else inRange.push(p);
    }
    if (baseline && (inRange.length === 0 || inRange[0]!.time > cutoff)) {
      inRange.unshift({ time: cutoff, value: baseline.value });
    }
    // If the window is still too thin (e.g. sparse history), fall back to all.
    if (inRange.length < 2) return sorted;
    return inRange;
  }, [valueHistory, liveValue, range]);

  useEffect(() => {
    if (!containerRef.current || chartData.length < 2) return;
    let disposed = false;
    const el = containerRef.current;

    import("lightweight-charts").then(({ createChart, ColorType }) => {
      if (disposed || !el) return;

      // Resolve theme colors to hex (lightweight-charts can't parse hsl strings)
      const cs = getComputedStyle(document.documentElement);
      const hslToHex = (h: number, s: number, l: number): string => {
        s /= 100; l /= 100;
        const a = s * Math.min(l, 1 - l);
        const f = (n: number) => {
          const k = (n + h / 30) % 12;
          const c = l - a * Math.max(Math.min(k - 3, 9 - k, 1), -1);
          return Math.round(255 * c).toString(16).padStart(2, "0");
        };
        return `#${f(0)}${f(8)}${f(4)}`;
      };
      const resolveVar = (name: string, fb: string): string => {
        const raw = cs.getPropertyValue(name).trim();
        if (!raw) return fb;
        if (raw.startsWith("#") || raw.startsWith("rgb")) return raw;
        const m = raw.match(/([\d.]+)\s+([\d.]+)%\s+([\d.]+)%/);
        if (m) return hslToHex(parseFloat(m[1]), parseFloat(m[2]), parseFloat(m[3]));
        return fb;
      };
      const borderColor = resolveVar("--border", "#262630");
      const textColor = resolveVar("--muted-foreground", "#888");

      const firstVal = chartData[0]?.value ?? 0;
      const lastVal = chartData[chartData.length - 1]?.value ?? 0;
      const isUp = lastVal >= firstVal;
      // Direction fills use the raw market registers (--positive/--negative),
      // resolved to hex for lightweight-charts; alpha rides 8-digit hex.
      const lineColor = isUp
        ? resolveVar("--positive", "#34d399")
        : resolveVar("--negative", "#f87171");
      const topFill = `${lineColor}2e`; // ≈ 0.18
      const bottomFill = `${lineColor}05`; // ≈ 0.02

      const chart = createChart(el, {
        width: el.clientWidth,
        height: 280,
        layout: {
          background: { type: ColorType.Solid, color: "transparent" },
          textColor,
          fontFamily: "inherit",
          fontSize: 10,
        },
        grid: {
          vertLines: { visible: false },
          horzLines: { color: borderColor, style: 4 },
        },
        rightPriceScale: {
          borderVisible: false,
          scaleMargins: { top: 0.12, bottom: 0.08 },
        },
        timeScale: {
          borderVisible: false,
          rightOffset: 2,
          fixLeftEdge: true,
          fixRightEdge: true,
          timeVisible: range === "1d",
          secondsVisible: false,
        },
        handleScroll: { mouseWheel: false, pressedMouseMove: false },
        handleScale: { mouseWheel: false, pinch: false, axisPressedMouseMove: false },
        crosshair: {
          vertLine: { labelVisible: false },
          horzLine: { labelVisible: true },
        },
      });

      const series = chart.addAreaSeries({
        lineColor,
        lineWidth: 2,
        topColor: topFill,
        bottomColor: bottomFill,
        crosshairMarkerRadius: 4,
        crosshairMarkerBorderColor: lineColor,
        crosshairMarkerBackgroundColor: resolveVar("--popover", "#1a1a2e"),
        priceFormat: { type: "price", precision: 2, minMove: 0.01 },
      });

      // lightweight-charts UTCTimestamp is seconds; business-day strings also work
      series.setData(
        chartData.map((d) => ({
          time: d.time as import("lightweight-charts").UTCTimestamp,
          value: d.value,
        }))
      );

      chart.timeScale().fitContent();

      const onResize = () => {
        if (el) chart.applyOptions({ width: el.clientWidth });
      };
      window.addEventListener("resize", onResize);

      chartInstanceRef.current = {
        remove: () => {
          window.removeEventListener("resize", onResize);
          chart.remove();
        },
      };
    });

    return () => {
      disposed = true;
      if (chartInstanceRef.current) {
        chartInstanceRef.current.remove();
        chartInstanceRef.current = null;
      }
    };
  }, [chartData, range]);

  const firstVal = chartData[0]?.value ?? 0;
  const lastVal = chartData[chartData.length - 1]?.value ?? liveValue;
  const isUp = lastVal >= firstVal;
  const changePct =
    firstVal > 0 ? ((lastVal - firstVal) / firstVal) * 100 : null;

  return (
    <div className="rounded-lg border border-border bg-card/72 overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 pt-3 pb-1">
        <div className="flex items-center gap-2.5 min-w-0">
          <h2 className="terminal-title">Wallet value</h2>
          <span
            className={`num text-sm font-bold ${
              isUp ? "text-positive" : "text-negative"
            }`}
          >
            {formatUsdCompactMicro(lastVal)}
          </span>
          {changePct != null && Number.isFinite(changePct) && chartData.length >= 2 && (
            <span
              className={`num text-[10px] font-medium ${
                isUp ? "text-positive" : "text-negative"
              }`}
            >
              {formatDelta(changePct)}
            </span>
          )}
        </div>
        <div
          className="flex items-center rounded border border-border p-0.5"
          role="tablist"
          aria-label="Wallet value timeframe"
        >
          {WALLET_VALUE_RANGES.map((r) => {
            const active = range === r.id;
            return (
              <button
                key={r.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setRange(r.id)}
                className={`h-7 rounded px-2.5 text-[11px] font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
                  active
                    ? "bg-secondary text-foreground"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {r.label}
              </button>
            );
          })}
        </div>
      </div>
      {chartData.length >= 2 ? (
        <div ref={containerRef} style={{ height: 280 }} />
      ) : (
        <div className="px-4 py-16 text-center text-[11px] text-muted-foreground/45">
          Not enough history for this timeframe yet.
        </div>
      )}
    </div>
  );
}

/* ===============================================================
   Recent Activity
   =============================================================== */

function RecentActivity({ address }: { address: string }) {
  const [txs, setTxs] = useState<RawTx[]>([]);
  const [loading, setLoading] = useState(true);
  const [txCount, setTxCount] = useState(0);
  const explorerBase = EXPLORER_BASE;

  useEffect(() => {
    (async () => {
      try {
        const res = await fetch(
          `/api/wallet-txs?address=${encodeURIComponent(address)}&size=20`
        );
        if (!res.ok) return;
        const data = await res.json();
        const list = Array.isArray(data.txs)
          ? data.txs
          : Array.isArray(data.transactions)
            ? data.transactions
            : [];
        setTxs(list);
        setTxCount(list.length);
      } catch {
        /* ignore */
      } finally {
        setLoading(false);
      }
    })();
  }, [address]);

  function txLabel(tx: RawTx): { label: string; icon: string; color: string } {
    const direction = tx.raw?.direction;
    if (direction === "in")
      return { label: "Received", icon: "↓", color: "text-positive" };
    if (direction === "out")
      return { label: "Sent", icon: "↑", color: "text-negative" };

    const type = (tx.type ?? tx.tx_type ?? "").toLowerCase();
    if (type.includes("swap"))
      return { label: "Swap", icon: "↔", color: "text-primary" };
    if (type.includes("transfer"))
      return { label: "Transfer", icon: "→", color: "text-muted-foreground" };
    if (type.includes("buy"))
      return { label: "Buy", icon: "↓", color: "text-positive" };
    if (type.includes("sell"))
      return { label: "Sell", icon: "↑", color: "text-negative" };
    return { label: type || "Tx", icon: "•", color: "text-muted-foreground" };
  }

  function extractAssetSymbol(tx: RawTx): string {
    if (tx.raw?.symbol) return tx.raw.symbol;
    const assetId = tx.assetId || tx.asset_id;
    if (!assetId) return "";
    if (/^0x[a-fA-F0-9]{40}$/.test(assetId)) return `${assetId.slice(0, 6)}…`;
    const parts = assetId.split("/");
    if (parts.length >= 3 && parts[2] !== "none") return parts[2];
    return parts[0] || assetId;
  }

  if (loading) {
    /* Geometry-matched .skeleton rows — never a spinner panel. */
    return (
      <div className="space-y-2 rounded-lg border border-border bg-card/72 p-4">
        {Array.from({ length: 4 }).map((_, i) => (
          <div key={i} className="skeleton h-10 rounded" />
        ))}
      </div>
    );
  }

  if (txs.length === 0) {
    return (
      <div className="rounded-lg border border-border bg-card/72 p-6 text-center">
        <p className="text-xs text-muted-foreground/60">No recent activity found</p>
      </div>
    );
  }

  return (
    <div className="rounded-lg border border-border bg-card/72 overflow-hidden">
      <div className="px-4 py-3 border-b border-border/60 flex items-center justify-between">
        <h2 className="terminal-title">Recent Activity</h2>
        {txCount > 0 && (
          <span className="num text-[10px] text-muted-foreground/60">
            {txCount} recent
          </span>
        )}
      </div>
      <div className="divide-y divide-border/40">
        {txs.map((tx, i) => {
          const { label, icon, color } = txLabel(tx);
          const volume = Number(tx.usdVolume ?? tx.usd_volume) || 0;
          const qty = Number(tx.quantity) || 0;
          const symbol = extractAssetSymbol(tx);
          const created = tx.createdAt || tx.created_at;
          const hash = tx.hash || tx.tx_number;
          const inner = (
            <>
              <div
                className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-muted/50 text-sm font-bold ${color}`}
              >
                {icon}
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="text-[11px] font-semibold text-foreground">
                    {label}
                  </span>
                  {symbol && (
                    <span className="text-[10px] text-muted-foreground/60 font-mono">
                      {symbol}
                    </span>
                  )}
                </div>
                {created && (
                  <span className="text-[10px] text-muted-foreground/40">
                    {formatTimeAgo(created, { maxUnit: "mo" })}
                  </span>
                )}
              </div>
              <div className="text-right shrink-0">
                {qty > 0 && (
                  <div className="num text-[11px] text-foreground/80">
                    {formatSignedAmount(qty)}
                  </div>
                )}
                {volume > 0 && (
                  <div className="num text-[10px] text-muted-foreground/50">
                    {formatUsdCompactMicro(volume)}
                  </div>
                )}
              </div>
            </>
          );
          const className =
            "flex items-center gap-3 px-4 py-3 transition-colors duration-150 hover:bg-primary/[0.06] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50";
          const rowKey = `${hash ?? "tx"}-${tx.assetId ?? tx.asset_id ?? i}`;
          if (hash && explorerBase) {
            return (
              <a
                key={rowKey}
                href={`${explorerBase}/tx/${hash}`}
                target="_blank"
                rel="noopener noreferrer"
                className={className}
              >
                {inner}
              </a>
            );
          }
          return (
            <div key={rowKey} className={className}>
              {inner}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/* ===============================================================
   DEX swap archive (permanent history)
   =============================================================== */

type DexTradeRow = {
  tx_number: string;
  created_at: string;
  tx_type?: string | null;
  creator?: string | null;
  sender?: string | null;
  recipient?: string | null;
  usd_volume?: string | number | null;
  price_usd?: string | number | null;
  swap_token_0_name?: string | null;
  swap_token_1_name?: string | null;
  swap_token_0_asset_id?: string | null;
  swap_token_1_asset_id?: string | null;
};

function DexSwapsSection({ address }: { address: string }) {
  const [trades, setTrades] = useState<DexTradeRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(true);
  const explorerBase = EXPLORER_BASE;

  const load = useCallback(
    async (before?: number, append = false) => {
      if (append) setLoadingMore(true);
      else setLoading(true);
      try {
        const params = new URLSearchParams({
          address,
          limit: "50",
        });
        if (before != null) params.set("before", String(before));
        const res = await fetch(`/api/wallet-dex-trades?${params}`, {
          cache: "no-store",
        });
        if (!res.ok) return;
        const data = (await res.json()) as DexTradeRow[];
        if (!Array.isArray(data)) return;
        setTrades((prev) => {
          if (!append) return data;
          const seen = new Set(prev.map((t) => t.tx_number));
          return [...prev, ...data.filter((t) => !seen.has(t.tx_number))];
        });
        setHasMore(data.length >= 50);
      } catch {
        /* ignore */
      } finally {
        setLoading(false);
        setLoadingMore(false);
      }
    },
    [address],
  );

  useEffect(() => {
    setTrades([]);
    setHasMore(true);
    void load();
  }, [load]);

  const loadMore = () => {
    if (!hasMore || loadingMore || trades.length === 0) return;
    const oldest = trades[trades.length - 1];
    const ts = Math.floor(new Date(oldest!.created_at).getTime() / 1000);
    if (!Number.isFinite(ts)) return;
    void load(ts, true);
  };

  return (
    <div className="rounded-lg border border-border bg-card/72 overflow-hidden">
      <div className="px-4 py-3 border-b border-border/60 flex items-center justify-between">
        <h2 className="terminal-title">DEX Swaps</h2>
        {trades.length > 0 && (
          <span className="num text-[10px] text-muted-foreground/60">
            {trades.length}
            {hasMore ? "+" : ""} trades
          </span>
        )}
      </div>
      {loading ? (
        <div className="space-y-2 p-4">
          {Array.from({ length: 4 }).map((_, i) => (
            <div key={i} className="skeleton h-10 rounded" />
          ))}
        </div>
      ) : trades.length === 0 ? (
        <div className="p-6 text-center">
          <p className="text-xs text-muted-foreground/60">No DEX swaps found for this wallet</p>
        </div>
      ) : (
        <>
          <div className="divide-y divide-border/40">
            {trades.map((t, i) => {
              const side = (t.tx_type ?? "").toLowerCase();
              const isBuy = side.includes("buy");
              const isSell = side.includes("sell");
              const color = isBuy
                ? "text-positive"
                : isSell
                  ? "text-negative"
                  : "text-primary";
              const label = isBuy ? "Buy" : isSell ? "Sell" : "Swap";
              const vol = Number(t.usd_volume) || 0;
              const t0 = t.swap_token_0_name || t.swap_token_0_asset_id?.slice(0, 6) || "?";
              const t1 = t.swap_token_1_name || t.swap_token_1_asset_id?.slice(0, 6) || "?";
              const hash = t.tx_number;
              const inner = (
                <>
                  <div
                    className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-muted/50 text-sm font-bold ${color}`}
                  >
                    {isBuy ? "↓" : isSell ? "↑" : "↔"}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="text-[11px] font-semibold text-foreground">{label}</span>
                      <span className="text-[10px] text-muted-foreground/60 font-mono truncate">
                        {t0}/{t1}
                      </span>
                    </div>
                    <span className="text-[10px] text-muted-foreground/40">
                      {formatTimeAgo(t.created_at, { maxUnit: "mo" })}
                    </span>
                  </div>
                  <div className="text-right shrink-0">
                    {vol > 0 && (
                      <div className="num text-[11px] text-foreground/80">
                        {formatUsdCompactMicro(vol)}
                      </div>
                    )}
                  </div>
                </>
              );
              const className =
                "flex items-center gap-3 px-4 py-3 transition-colors duration-150 hover:bg-primary/[0.06] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50";
              if (hash && explorerBase) {
                return (
                  <a
                    key={`${hash}-${i}`}
                    href={`${explorerBase}/tx/${hash}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={className}
                  >
                    {inner}
                  </a>
                );
              }
              return (
                <div key={`${hash}-${i}`} className={className}>
                  {inner}
                </div>
              );
            })}
          </div>
          {hasMore && (
            <div className="px-4 py-3 border-t border-border/60">
              <button
                type="button"
                onClick={loadMore}
                disabled={loadingMore}
                className="flex h-8 w-full items-center justify-center rounded border border-border bg-secondary/50 px-3 text-[12px] font-semibold text-foreground transition-colors duration-150 hover:bg-secondary disabled:opacity-40 disabled:pointer-events-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-2 focus-visible:ring-offset-background active:translate-y-px"
              >
                {loadingMore ? "Loading…" : "Load older swaps"}
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

/* ===============================================================
   Nestfolio feature cards (disconnected hero) — every one of these is
   free: the premium subscription was retired 2026-08-26 (owner ruling,
   "no more premium subscription to this app, it's free to use").
   =============================================================== */

const FEATURES = [
  {
    icon: (
      <svg className="h-6 w-6" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
        <polyline points="22 7 13.5 15.5 8.5 10.5 2 17" />
        <polyline points="16 7 22 7 22 13" />
      </svg>
    ),
    title: "PnL Tracker",
    desc: "Auto-calculate realized & unrealized gains, cost basis, and full trade history for every token you've touched.",
  },
  {
    icon: (
      <svg className="h-6 w-6" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
        <circle cx="12" cy="12" r="10" />
        <path d="M15 9l-6 6" />
        <path d="M12 2v4" />
        <path d="M12 18v4" />
        <path d="M4.93 4.93l2.83 2.83" />
        <path d="M16.24 16.24l2.83 2.83" />
      </svg>
    ),
    title: "Nestfolio Breakdown",
    desc: "Visual pie chart showing your token allocation, with a historical value chart tracking your Nestfolio over time.",
  },
  {
    icon: (
      <svg className="h-6 w-6" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
        <path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" />
      </svg>
    ),
    title: "Favorites Sync",
    desc: "Save your favorite pairs and watchlists to your wallet — access them from any device.",
  },
];

function WalletButton({
  wallet,
  isConnecting,
  onConnect,
}: {
  wallet: { uuid: string; name: string; icon: string };
  isConnecting: boolean;
  onConnect: (uuid: string) => void;
}) {
  return (
    <button
      onClick={() => onConnect(wallet.uuid)}
      disabled={isConnecting}
      className="group flex w-full items-center gap-3 rounded-lg border border-border bg-card/72 px-4 py-3 text-left transition-colors duration-150 hover:border-foreground/25 hover:bg-primary/[0.04] disabled:opacity-40 disabled:pointer-events-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-2 focus-visible:ring-offset-background active:translate-y-px"
    >
      <WalletIcon src={wallet.icon} name={wallet.name} size={36} />
      <div className="min-w-0 flex-1">
        <p className="text-sm font-bold text-foreground transition-colors truncate">
          {wallet.name}
        </p>
      </div>
      <svg
        className="h-4 w-4 text-muted-foreground/30 group-hover:text-foreground transition-colors shrink-0"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M9 18l6-6-6-6" />
      </svg>
    </button>
  );
}

/* ===============================================================
   The connected dashboard — the layout is the approved Nestfolio rehaul:
   numbers strip → value chart + treemap hero → pulse + movers →
   positions table (trader_pnl truth) → collections held → activity,
   with Nest Tier and the Social pointer demoted to the bottom.
   =============================================================== */

function NestfolioDashboard({ address }: { address: string }) {
  const data = useNestfolio(address);
  const tiles = useMemo(
    () => buildTreemapTiles(data.positions, data.nfts, data.ethUsd),
    [data.positions, data.nfts, data.ethUsd],
  );

  if (data.loading) {
    /* Geometry-matched .skeleton blocks — no pulse, no shimmer, no spinner
       panels (house skeleton). */
    return (
      <div className="mt-4 space-y-4">
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2">
          {Array.from({ length: 5 }).map((_, i) => (
            <div key={i} className="skeleton h-[64px] rounded-lg" />
          ))}
        </div>
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <div className="skeleton h-[280px] rounded-lg" />
          <div className="skeleton h-[280px] rounded-lg" />
        </div>
        <div className="skeleton h-64 rounded-lg" />
      </div>
    );
  }

  if (data.balancesCount === 0 && data.positions.length === 0) {
    return (
      <div className="mt-4 rounded-lg border border-border bg-card/72 p-8 text-center">
        <WalletSvg className="h-8 w-8 text-muted-foreground/20 mx-auto mb-3" />
        <p className="text-sm text-muted-foreground/70">No token balances found</p>
        <p className="mt-1 text-[10px] text-muted-foreground/40">
          This wallet has no holdings on Robinhood Chain yet.
        </p>
      </div>
    );
  }

  return (
    <div className="mt-4 space-y-4">
      {/* -- Headline numbers -- */}
      <NumbersStrip strip={data.strip} />

      {/* -- Value chart + treemap hero -- */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 items-start">
        <PortfolioValueChart
          valueHistory={data.valueHistory}
          liveValue={data.strip.tokensValueUsd ?? 0}
        />
        <div>
          <PortfolioTreemap tiles={tiles} height={280} />
          <p className="mt-1.5 text-[10px] text-muted-foreground/45">
            Tile area ∝ value · fill deepens with the 24h move · NFT tiles are est. floor × held
          </p>
        </div>
      </div>

      {/* -- Pulse + movers -- */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 items-start">
        <div className="rounded-lg border border-border bg-card/72 px-4 py-4">
          <h2 className="terminal-title mb-3 block">Pulse check</h2>
          <PulseDonut pulse={data.pulse} />
        </div>
        <div className="rounded-lg border border-border bg-card/72 px-4 py-3">
          <h2 className="terminal-title mb-1 block">Highest movers · 24h</h2>
          <MoversList movers={data.movers} />
        </div>
      </div>

      {/* -- Positions on leaderboard-grade numbers -- */}
      <PositionsTable
        address={address}
        positions={data.positions}
        breakdownByToken={data.breakdownByToken}
      />

      {/* -- NFT collections held -- */}
      <CollectionsHeldTable nfts={data.nfts} ethUsd={data.ethUsd} />

      {/* -- Activity -- */}
      <RecentActivity address={address} />
      <DexSwapsSection address={address} />

      {/* -- Nest Tier + Social pointer (kept, demoted — owner ruling) -- */}
      <div>
        <h2 className="terminal-title mb-3 block">Nest Tier</h2>
        <NestTierWidget />
      </div>
      <div>
        <h2 className="terminal-title mb-3 block">Guild &amp; Friends</h2>
        <div className="rounded-lg border border-border bg-card/72 p-4 flex items-center justify-between gap-3">
          <p className="text-[11px] text-muted-foreground">
            Friends &amp; guilds moved to{" "}
            <span className="font-semibold text-foreground">Social</span>.
          </p>
          <Link
            href="/social"
            className="inline-flex h-8 shrink-0 items-center rounded border border-btn/50 bg-transparent px-3 text-[12px] font-semibold text-btn-ink transition-colors duration-150 hover:border-primary hover:bg-primary/10 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-2 focus-visible:ring-offset-background active:translate-y-px"
          >
            Open Social
          </Link>
        </div>
      </div>
    </div>
  );
}

/* ===============================================================
   Main Component
   =============================================================== */

export default function WalletClient() {
  const {
    isConnected,
    isConnecting,
    address,
    connectedWallet,
    discoveredWallets,
    connect,
    disconnect,
  } = useWallet();
  const [error, setError] = useState<string | null>(null);

  const handleConnect = async (uuid: string) => {
    setError(null);
    try {
      await connect(uuid);
    } catch (err: unknown) {
      if (err instanceof Error && err.message.includes("user rejected")) return;
      setError(err instanceof Error ? err.message : "Failed to connect wallet.");
    }
  };

  /* --- Connected state --- */
  if (isConnected && address) {
    return (
      <div className="page-enter mx-auto max-w-6xl px-4 py-4">
        {/* Nestfolio is a DESK surface — panels stay translucent; only the
            Holdings table below sits on solid card. */}
        <PageHeader>
          {/* Data-age tick off the dashboard's own balances stamp (the
              DefiClient pattern: the stamp lives at the fetch site, so the
              tick can never claim freshness the page didn't earn). */}
          <WidgetDataAge
            getLastUpdated={getNestfolioLastFetch}
            budgetMs={BALANCES_BUDGET_MS}
            label="balances feed"
          />
        </PageHeader>

        {/* -- Top bar: wallet badge + disconnect -- */}
        <div className="mt-2 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-border bg-card/72">
              {connectedWallet ? (
                <WalletIcon src={connectedWallet.icon} name={connectedWallet.name} size={24} />
              ) : (
                <WalletSvg className="h-5 w-5 text-primary" />
              )}
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-xl font-semibold leading-tight text-foreground">
                  Nestfolio
                </h1>
                <span className="inline-flex h-5 items-center rounded border border-border bg-card/60 px-1.5 font-mono text-[9px] uppercase tracking-[0.1em] text-muted-foreground">
                  Beta
                </span>
              </div>
              <div className="flex items-center gap-1.5 mt-0.5">
                {/* Static egg-dot — nothing pulses; liveness is proven by
                    data, never by decoration (docs/AURORA.md → Motion laws). */}
                <span className="inline-flex h-1.5 w-1.5 rounded-full bg-success" />
                <span className="text-[11px] text-muted-foreground">
                  {connectedWallet?.name ?? "Wallet"} connected
                </span>
              </div>
            </div>
          </div>
          <button
            onClick={disconnect}
            className="h-8 rounded border border-destructive/40 px-3 text-[12px] font-semibold text-destructive transition-colors duration-150 hover:bg-destructive/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-2 focus-visible:ring-offset-background active:translate-y-px"
          >
            Disconnect
          </button>
        </div>

        {/* -- Address bar -- */}
        <div className="mt-4 rounded-lg border border-border bg-card/72 px-4 py-2.5 flex items-center gap-2">
          <span className="terminal-title text-[9px] shrink-0">Address</span>
          <span className="text-[11px] font-mono font-semibold text-foreground truncate select-all">
            {address}
          </span>
          {/* Canonical copy-ack (Wave 6 consolidation) — className preserves
              this bar's exact pre-consolidation look. */}
          <CopyAckButton
            value={address}
            label="Copy wallet address"
            variant="quiet"
            className="ml-2 p-1 text-muted-foreground/40 hover:bg-muted/50 active:translate-y-px"
          />
        </div>

        {/* -- The dashboard -- */}
        <NestfolioDashboard address={address} />
      </div>
    );
  }

  /* --- Disconnected state --- */
  return (
    <div className="page-enter mx-auto max-w-5xl px-4 py-4">
      {/* -- Main hero card -- */}
      <div className="rounded-lg border border-border bg-card/60 overflow-hidden">
        <div className="grid grid-cols-1 lg:grid-cols-5">
          {/* -- Left column: Hero + features -- */}
          <div className="lg:col-span-3 p-8 lg:pr-0 flex flex-col">
            <div className="flex items-center gap-3 mb-4">
              <div className="flex h-12 w-12 items-center justify-center rounded-lg border border-primary/25 bg-primary/10">
                <WalletSvg className="h-6 w-6 text-primary" />
              </div>
              <div>
                <div className="flex items-center gap-2">
                  <h1 className="text-xl font-semibold leading-tight text-foreground">
                    Nestfolio
                  </h1>
                  <span className="inline-flex h-5 items-center rounded border border-border bg-card/60 px-1.5 font-mono text-[9px] uppercase tracking-[0.1em] text-muted-foreground">
                    Beta
                  </span>
                </div>
                <p className="text-[11px] text-muted-foreground/60">Robinhood Chain Nestfolio Tracker</p>
              </div>
            </div>

            <p className="text-sm text-muted-foreground leading-relaxed max-w-lg">
              Connect your Web3 wallet to track your Nestfolio, analyze your
              trading performance, and sync favorites across devices.
            </p>

            {/* Feature list — compact inline */}
            <div className="mt-5 grid gap-3 sm:grid-cols-3 flex-1">
              {FEATURES.map((f) => (
                <div
                  key={f.title}
                  className="group rounded-lg border border-border/60 bg-card/40 p-4 text-left transition-colors duration-150 hover:border-foreground/25 hover:bg-primary/[0.03]"
                >
                  <div className="mb-2.5 inline-flex h-8 w-8 items-center justify-center rounded-lg bg-primary/10 text-primary transition-colors">
                    {f.icon}
                  </div>
                  <h3 className="text-[12px] font-bold text-foreground">{f.title}</h3>
                  <p className="mt-0.5 text-[10px] text-muted-foreground/70 leading-relaxed">
                    {f.desc}
                  </p>
                </div>
              ))}
            </div>

            {/* Fine print */}
            <div className="mt-5 flex items-start gap-2 rounded bg-muted/30 border border-border/60 px-3 py-2.5">
              <svg className="h-3.5 w-3.5 shrink-0 text-muted-foreground/40 mt-0.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
              </svg>
              <p className="text-[10px] text-muted-foreground/50 leading-relaxed">
                No gas fees, no token approvals. Nest only uses your address to read on-chain balances and activity.
              </p>
            </div>
          </div>

          {/* -- Right column: Connect panel -- */}
          <div className="lg:col-span-2 p-6 lg:p-8 lg:border-l border-t lg:border-t-0 border-border/60 flex flex-col">
            <p className="terminal-title mb-4">Connect Wallet</p>

            {/* Wallet list or empty state */}
            <div className="flex-1">
              {discoveredWallets.length > 0 ? (
                <>
                  <p className="text-[10px] text-muted-foreground/50 mb-3">
                    {discoveredWallets.length} wallet{discoveredWallets.length !== 1 ? "s" : ""} detected
                  </p>
                  <div className="space-y-2">
                    {discoveredWallets.map((w) => (
                      <WalletButton
                        key={w.uuid}
                        wallet={w}
                        isConnecting={isConnecting}
                        onConnect={handleConnect}
                      />
                    ))}
                  </div>
                </>
              ) : (
                <div className="rounded-lg border border-dashed border-border p-5 text-center">
                  <div className="mx-auto mb-3 flex h-10 w-10 items-center justify-center rounded-full border border-primary/20 bg-primary/10">
                    <svg className="h-5 w-5 text-primary/70" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M20 21v-2a4 4 0 0 0-3-3.87" />
                      <path d="M4 21v-2a4 4 0 0 1 3-3.87" />
                      <circle cx="12" cy="7" r="4" />
                      <path d="M12 14v3" />
                      <path d="M10.5 15.5h3" />
                    </svg>
                  </div>
                  <p className="text-[12px] font-semibold text-foreground">No wallets detected</p>
                  <p className="mt-1 text-[10px] text-muted-foreground/60 leading-relaxed">
                    Install a Web3 wallet extension to get started.
                  </p>
                </div>
              )}
            </div>

            {/* Connecting spinner */}
            {isConnecting && (
              <div className="mt-4 flex items-center justify-center gap-2 text-[11px] text-foreground rounded border border-primary/25 bg-primary/[0.06] px-3 py-2.5">
                <svg className="h-3.5 w-3.5 motion-safe:animate-spin" viewBox="0 0 24 24" fill="none">
                  <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                  <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                </svg>
                Waiting for wallet approval...
              </div>
            )}

            {/* Error */}
            {error && (
              <div className="mt-4 rounded border border-destructive/40 bg-destructive/10 px-3 py-2.5 text-[11px] text-destructive">
                {error}
              </div>
            )}

            {/* Supported wallets */}
            <div className="mt-4 pt-4 border-t border-border/60">
              <p className="terminal-title text-[9px] mb-2.5">Supported Wallets</p>
              <div className="flex flex-wrap gap-1.5">
                {[
                  { name: "MetaMask", href: "https://metamask.io" },
                  { name: "Phantom", href: "https://phantom.app" },
                  { name: "Coinbase", href: "https://www.coinbase.com/wallet" },
                  { name: "Brave", href: "https://brave.com/wallet" },
                  { name: "Rabby", href: "https://rabby.io" },
                  { name: "Trust", href: "https://trustwallet.com" },
                ].map((w) => (
                  <a
                    key={w.name}
                    href={w.href}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="rounded border border-border/60 bg-card/40 px-2.5 py-1.5 text-[10px] text-muted-foreground/60 transition-colors duration-150 hover:text-foreground hover:border-foreground/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                  >
                    {w.name}
                  </a>
                ))}
              </div>
              <p className="mt-3 text-[10px] text-muted-foreground/45 leading-snug">
                Any EIP-6963 EVM wallet works. You&apos;ll be prompted to switch to Robinhood Chain on connect.
              </p>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

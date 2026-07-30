"use client";

import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { useRouter } from "next/navigation";
import { useWallet } from "@/lib/wallet/context";
import { useTokenImages } from "@/lib/token-image-cache";
import { NestTierWidget } from "@/components/mynest/NestTierWidget";
import { GuildWidget } from "@/components/guild/GuildWidget";

const premiumSymbol =
  process.env.NEXT_PUBLIC_PREMIUM_TOKEN_SYMBOL || "NEST";
const nativeSymbol =
  process.env.NEXT_PUBLIC_NATIVE_CURRENCY_SYMBOL || "ETH";

/* ===============================================================
   Shared helpers & icons
   =============================================================== */

const WalletSvg = ({ className }: { className?: string }) => (
  <svg
    className={className ?? "h-10 w-10 text-violet-400 drop-shadow-[0_0_8px_rgba(139,92,246,0.5)]"}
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

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* ignore */
    }
  };
  return (
    <button
      onClick={handleCopy}
      className="ml-2 shrink-0 rounded p-1 text-muted-foreground/40 transition-colors hover:text-violet-400 hover:bg-violet-500/10"
      title="Copy to clipboard"
    >
      {copied ? (
        <svg className="h-3.5 w-3.5 text-emerald-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
          <polyline points="20 6 9 17 4 12" />
        </svg>
      ) : (
        <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
          <path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1" />
        </svg>
      )}
    </button>
  );
}

/* --- Format helpers --- */

function formatBalance(n: number): string {
  if (Math.abs(n) >= 1e9) return (n / 1e9).toFixed(2) + "B";
  if (Math.abs(n) >= 1e6) return (n / 1e6).toFixed(2) + "M";
  if (Math.abs(n) >= 1e3) return (n / 1e3).toFixed(1) + "K";
  if (Math.abs(n) >= 1) return n.toFixed(2);
  if (Math.abs(n) >= 0.0001) return n.toFixed(4);
  return n.toFixed(6);
}

function formatUsd(n: number | null): string {
  if (n == null || !Number.isFinite(n) || n === 0) return "—";
  const sign = n < 0 ? "-" : "";
  const abs = Math.abs(n);
  if (abs >= 1e6) return sign + "$" + (abs / 1e6).toFixed(2) + "M";
  if (abs >= 1e3) return sign + "$" + (abs / 1e3).toFixed(1) + "K";
  if (abs >= 0.01) return sign + "$" + abs.toFixed(2);
  return sign + "$" + abs.toFixed(4);
}

function timeAgo(dateStr: string): string {
  const diff = Date.now() - new Date(dateStr).getTime();
  const secs = Math.floor(diff / 1000);
  if (secs < 60) return `${secs}s ago`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  if (days < 30) return `${days}d ago`;
  return `${Math.floor(days / 30)}mo ago`;
}

/* --- Chart colors --- */

const CHART_COLORS = [
  "#8b5cf6", // violet
  "#f59e0b", // amber
  "#3b82f6", // blue
  "#10b981", // emerald
  "#ef4444", // red
  "#ec4899", // pink
  "#06b6d4", // cyan
  "#84cc16", // lime
  "#f97316", // orange
  "#a78bfa", // light violet
];

/* ===============================================================
   Types
   =============================================================== */

interface BalanceEntry {
  assetId: string;
  symbol: string;
  balance: number;
  locked: number;
  priceUsd?: number | null;
  valueUsd?: number | null;
  image?: string | null;
}

interface EnrichedBalance extends BalanceEntry {
  priceUsd: number | null;
  valueUsd: number | null;
  img: string | null;
  pct: number;
  color: string;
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
   SVG Donut Chart (path arcs — true proportions, clean gaps)
   =============================================================== */

function donutSlicePath(
  cx: number,
  cy: number,
  rOuter: number,
  rInner: number,
  startDeg: number,
  endDeg: number
): string {
  const toRad = (d: number) => ((d - 90) * Math.PI) / 180;
  const large = endDeg - startDeg > 180 ? 1 : 0;
  const x0 = cx + rOuter * Math.cos(toRad(startDeg));
  const y0 = cy + rOuter * Math.sin(toRad(startDeg));
  const x1 = cx + rOuter * Math.cos(toRad(endDeg));
  const y1 = cy + rOuter * Math.sin(toRad(endDeg));
  const x2 = cx + rInner * Math.cos(toRad(endDeg));
  const y2 = cy + rInner * Math.sin(toRad(endDeg));
  const x3 = cx + rInner * Math.cos(toRad(startDeg));
  const y3 = cy + rInner * Math.sin(toRad(startDeg));
  return [
    `M ${x0} ${y0}`,
    `A ${rOuter} ${rOuter} 0 ${large} 1 ${x1} ${y1}`,
    `L ${x2} ${y2}`,
    `A ${rInner} ${rInner} 0 ${large} 0 ${x3} ${y3}`,
    "Z",
  ].join(" ");
}

function DonutChart({
  segments,
  totalLabel,
  size = 140,
}: {
  segments: { pct: number; color: string; label: string }[];
  totalLabel: string;
  size?: number;
}) {
  const pad = 2;
  const rOuter = size / 2 - pad;
  const rInner = rOuter * 0.62;
  const cx = size / 2;
  const cy = size / 2;

  const totalPct = segments.reduce((s, seg) => s + Math.max(0, seg.pct), 0);
  const gapDeg = segments.length > 1 ? 2.2 : 0;
  const usable = 360 - gapDeg * segments.length;
  let cursor = 0;

  const slices = segments
    .filter((seg) => seg.pct > 0)
    .map((seg) => {
      const sweep =
        totalPct > 0 ? (seg.pct / totalPct) * usable : usable / segments.length;
      const start = cursor;
      const end = cursor + Math.max(sweep, 0.01);
      cursor = end + gapDeg;
      return { ...seg, start, end };
    });

  return (
    <div className="relative shrink-0" style={{ width: size, height: size }}>
      <svg
        width={size}
        height={size}
        viewBox={`0 0 ${size} ${size}`}
        className="overflow-visible"
      >
        <circle
          cx={cx}
          cy={cy}
          r={(rOuter + rInner) / 2}
          fill="none"
          stroke="rgba(255,255,255,0.04)"
          strokeWidth={rOuter - rInner}
        />
        {slices.map((seg) => (
          <path
            key={seg.label}
            d={donutSlicePath(cx, cy, rOuter, rInner, seg.start, seg.end)}
            fill={seg.color}
            className="transition-opacity duration-300 hover:opacity-90"
            style={{ opacity: 0.92 }}
          />
        ))}
      </svg>
      <div className="absolute inset-0 flex flex-col items-center justify-center pointer-events-none">
        <span className="text-[9px] uppercase tracking-widest text-muted-foreground/45">
          Total
        </span>
        <span className="text-[15px] font-bold text-foreground tabular-nums leading-tight">
          {totalLabel}
        </span>
      </div>
    </div>
  );
}

/* ===============================================================
   PnL types (needed by both chart and PnL section)
   =============================================================== */

interface TokenPnL {
  symbol: string;
  assetId: string;
  image: string | null;
  totalBoughtQty: number;
  totalBoughtUsd: number;
  totalSoldQty: number;
  totalSoldUsd: number;
  avgCostPerToken: number;
  realizedPnl: number;
  tradeCount: number;
  trades: {
    date: string;
    side: "buy" | "sell";
    qty: number;
    usdValue: number;
    counterToken: string;
    txHash: string;
  }[];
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
      const lineColor = isUp ? "#34d399" : "#f87171";
      const topFill = isUp ? "rgba(52, 211, 153, 0.18)" : "rgba(248, 113, 113, 0.18)";
      const bottomFill = isUp ? "rgba(52, 211, 153, 0.02)" : "rgba(248, 113, 113, 0.02)";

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
        crosshairMarkerBackgroundColor: "#1a1a2e",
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
    <div className="rounded-xl border border-border/50 bg-card/50 overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 pt-3 pb-1">
        <div className="flex items-center gap-2.5 min-w-0">
          <h2 className="text-[10px] font-semibold text-muted-foreground/60 uppercase tracking-widest">
            Wallet value
          </h2>
          <span
            className={`text-sm font-bold tabular-nums ${
              isUp ? "text-emerald-400" : "text-red-400"
            }`}
          >
            {formatUsd(lastVal)}
          </span>
          {changePct != null && Number.isFinite(changePct) && chartData.length >= 2 && (
            <span
              className={`text-[10px] font-medium tabular-nums ${
                isUp ? "text-emerald-400/80" : "text-red-400/80"
              }`}
            >
              {isUp ? "+" : ""}
              {changePct.toFixed(1)}%
            </span>
          )}
        </div>
        <div
          className="flex items-center gap-0.5 rounded-lg bg-white/[0.03] p-0.5"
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
                className={`px-2 py-1 rounded-md text-[10px] font-semibold tracking-wide transition-colors ${
                  active
                    ? "bg-white/10 text-foreground"
                    : "text-muted-foreground/50 hover:text-muted-foreground/80"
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

/** Standalone wrapper that fetches value history + live balances for the chart */
function PortfolioChartStandalone({ address }: { address: string }) {
  const [valueHistory, setValueHistory] = useState<
    { time: number; value: number }[]
  >([]);
  const [liveValue, setLiveValue] = useState(0);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    (async () => {
      try {
        const [pnlRes, balRes] = await Promise.all([
          fetch(`/api/wallet-pnl?address=${encodeURIComponent(address)}`),
          fetch(`/api/wallet-balances?address=${encodeURIComponent(address)}`),
        ]);

        if (balRes.ok) {
          const balData = await balRes.json();
          const balances: BalanceEntry[] = Array.isArray(balData.balances)
            ? balData.balances
            : [];
          setLiveValue(
            balances.reduce((s, b) => s + (b.valueUsd ?? 0), 0)
          );
        }

        if (pnlRes.ok) {
          const data = await pnlRes.json();
          const series = Array.isArray(data.valueChart)
            ? data.valueChart
            : Array.isArray(data.chart)
              ? data.chart
              : [];
          const points = (series as { time: number; value: number }[])
            .filter((p) => Number.isFinite(p.time) && p.value >= 0)
            .sort((a, b) => a.time - b.time);
          setValueHistory(points);
        }
      } catch {
        /* ignore */
      } finally {
        setLoading(false);
      }
    })();
  }, [address]);

  if (loading) {
    return (
      <div className="mt-4 rounded-xl border border-border/50 bg-card/50 p-4">
        <div className="h-[180px] animate-pulse bg-muted/20 rounded" />
      </div>
    );
  }

  return (
    <div className="mt-4">
      <PortfolioValueChart valueHistory={valueHistory} liveValue={liveValue} />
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
  const explorerBase =
    process.env.NEXT_PUBLIC_EXPLORER_URL?.replace(/\/$/, "") || "";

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
      return { label: "Received", icon: "↓", color: "text-emerald-400" };
    if (direction === "out")
      return { label: "Sent", icon: "↑", color: "text-red-400" };

    const type = (tx.type ?? tx.tx_type ?? "").toLowerCase();
    if (type.includes("swap"))
      return { label: "Swap", icon: "↔", color: "text-blue-400" };
    if (type.includes("transfer"))
      return { label: "Transfer", icon: "→", color: "text-violet-400" };
    if (type.includes("buy"))
      return { label: "Buy", icon: "↓", color: "text-emerald-400" };
    if (type.includes("sell"))
      return { label: "Sell", icon: "↑", color: "text-red-400" };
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
    return (
      <div className="rounded-xl border border-border/50 bg-card/50 p-6">
        <div className="flex items-center justify-center gap-2 text-xs text-muted-foreground">
          <svg className="h-4 w-4 animate-spin" viewBox="0 0 24 24" fill="none">
            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
            <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
          </svg>
          Loading activity...
        </div>
      </div>
    );
  }

  if (txs.length === 0) {
    return (
      <div className="rounded-xl border border-border/50 bg-card/50 p-6 text-center">
        <p className="text-xs text-muted-foreground/60">No recent activity found</p>
      </div>
    );
  }

  return (
    <div className="rounded-xl border border-border/50 bg-card/50 overflow-hidden">
      <div className="px-4 py-3 border-b border-border/40 flex items-center justify-between">
        <h2 className="text-[10px] font-semibold text-muted-foreground/60 uppercase tracking-widest">
          Recent Activity
        </h2>
        {txCount > 0 && (
          <span className="text-[10px] text-muted-foreground/40 tabular-nums">
            {txCount} recent
          </span>
        )}
      </div>
      <div className="divide-y divide-white/[0.03]">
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
                className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-white/[0.04] text-sm font-bold ${color}`}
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
                    {timeAgo(created)}
                  </span>
                )}
              </div>
              <div className="text-right shrink-0">
                {qty > 0 && (
                  <div className="text-[11px] tabular-nums text-foreground/80">
                    {formatBalance(qty)}
                  </div>
                )}
                {volume > 0 && (
                  <div className="text-[10px] tabular-nums text-muted-foreground/50">
                    {formatUsd(volume)}
                  </div>
                )}
              </div>
            </>
          );
          const className =
            "flex items-center gap-3 px-4 py-3 hover:bg-white/[0.02] transition-colors";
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
   PnL helpers
   =============================================================== */

function PnlBadge({ value, className = "" }: { value: number; className?: string }) {
  if (!Number.isFinite(value) || Math.abs(value) < 0.005) {
    return <span className={`text-muted-foreground/60 ${className}`}>$0.00</span>;
  }
  const isPositive = value > 0;
  return (
    <span className={`${isPositive ? "text-emerald-400" : "text-red-400"} ${className}`}>
      {isPositive ? "+" : ""}
      {formatUsd(value)}
    </span>
  );
}

function PnlPctBadge({ pct }: { pct: number }) {
  if (!Number.isFinite(pct) || Math.abs(pct) < 0.05)
    return <span className="text-muted-foreground/40 text-[10px]">0%</span>;
  const isPositive = pct > 0;
  return (
    <span
      className={`inline-flex items-center gap-0.5 text-[10px] font-medium ${
        isPositive ? "text-emerald-400" : "text-red-400"
      }`}
    >
      <svg
        className={`h-2.5 w-2.5 ${isPositive ? "" : "rotate-180"}`}
        viewBox="0 0 24 24"
        fill="currentColor"
      >
        <path d="M12 4l8 8H4z" />
      </svg>
      {Math.abs(pct).toFixed(1)}%
    </span>
  );
}


/* ===============================================================
   Portfolio Section (chart + stats + table)
   =============================================================== */

const DUST_USD = 5;

/** Chart page for a holding — `/token/:address` resolves the primary pair. */
function holdingChartHref(assetId: string): string | null {
  if (!assetId || assetId === "native") return null;
  if (!/^0x[a-fA-F0-9]{40}$/.test(assetId)) return null;
  return `/token/${encodeURIComponent(assetId)}`;
}

function PortfolioSection({ address }: { address: string }) {
  const router = useRouter();
  const [balances, setBalances] = useState<BalanceEntry[]>([]);
  const [pnlByAsset, setPnlByAsset] = useState<Map<string, TokenPnL>>(
    () => new Map()
  );
  const [loading, setLoading] = useState(true);
  const [showUnderFive, setShowUnderFive] = useState(false);
  const [hidePnl, setHidePnl] = useState(false);

  const fetchBalances = useCallback(async () => {
    try {
      const [balRes, pnlRes] = await Promise.all([
        fetch(`/api/wallet-balances?address=${encodeURIComponent(address)}`),
        fetch(`/api/wallet-pnl?address=${encodeURIComponent(address)}`),
      ]);
      if (balRes.ok) {
        const data = await balRes.json();
        if (Array.isArray(data.balances)) setBalances(data.balances);
      }
      if (pnlRes.ok) {
        const data = await pnlRes.json();
        const map = new Map<string, TokenPnL>();
        if (Array.isArray(data.tokens)) {
          for (const t of data.tokens as TokenPnL[]) {
            map.set(t.assetId.toLowerCase(), t);
          }
        }
        setPnlByAsset(map);
      }
    } catch {
      /* ignore */
    } finally {
      setLoading(false);
    }
  }, [address]);

  useEffect(() => {
    fetchBalances();
  }, [fetchBalances]);

  // Collect asset IDs for price/image enrichment
  const assetIds = balances.map((b) => b.assetId);
  const images = useTokenImages(assetIds);

  // Enrich with price data, compute totals, assign colors & percentages.
  // IMPORTANT: only trust prices from /api/wallet-balances. token-images Nest
  // prices can be wildly wrong (`null ?? badPrice` used to inflate totals).
  const { enriched, totalValue, totalLocked, largestHolding, nativeBalance } =
    useMemo(() => {
      const withPrice = balances.map((b) => {
        const info = images[b.assetId];
        const priceUsd =
          typeof b.priceUsd === "number" && b.priceUsd > 0 ? b.priceUsd : null;
        const valueUsd =
          typeof b.valueUsd === "number" && b.valueUsd > 0
            ? b.valueUsd
            : priceUsd != null && b.balance > 0
              ? priceUsd * b.balance
              : null;
        const img = b.image ?? info?.image ?? null;
        return { ...b, priceUsd, valueUsd, img, pct: 0, color: "" };
      });

      // Sort by value descending (tokens with value first, then by balance)
      withPrice.sort((a, b) => {
        if ((b.valueUsd ?? 0) !== (a.valueUsd ?? 0))
          return (b.valueUsd ?? 0) - (a.valueUsd ?? 0);
        return b.balance - a.balance;
      });

      const total = withPrice.reduce((sum, b) => sum + (b.valueUsd ?? 0), 0);
      const locked = withPrice.reduce((sum, b) => sum + b.locked, 0);

      // Assign colors and percentages
      const result: EnrichedBalance[] = withPrice.map((b, i) => ({
        ...b,
        pct: total > 0 && b.valueUsd ? (b.valueUsd / total) * 100 : 0,
        color: CHART_COLORS[i % CHART_COLORS.length],
      }));

      const largest = result.length > 0 ? result[0] : null;
      const native = result.find(
        (b) =>
          b.assetId === "native" ||
          b.symbol.toUpperCase() === nativeSymbol.toUpperCase()
      );

      return {
        enriched: result,
        totalValue: total,
        totalLocked: locked,
        largestHolding: largest,
        nativeBalance: native,
      };
    }, [balances, images]);

  // Compact allocation: top slices + Other (rest kept proportional)
  const chartSegments = useMemo(() => {
    const valued = enriched.filter((b) => b.pct > 0 && (b.valueUsd ?? 0) > 0);
    const top = valued.slice(0, 5);
    const rest = valued.slice(5);
    const restPct = rest.reduce((s, b) => s + b.pct, 0);
    const restValue = rest.reduce((s, b) => s + (b.valueUsd ?? 0), 0);
    const segs = top.map((b) => ({
      pct: b.pct,
      color: b.color,
      label: b.symbol,
      valueUsd: b.valueUsd ?? 0,
    }));
    if (restPct > 0.05) {
      segs.push({
        pct: restPct,
        color: "#64748b",
        label: "Other",
        valueUsd: restValue,
      });
    }
    return segs;
  }, [enriched]);

  const visibleHoldings = useMemo(() => {
    const rows = showUnderFive
      ? enriched
      : enriched.filter((b) => b.valueUsd != null && b.valueUsd >= DUST_USD);

    return rows.map((b) => {
      const pnl = pnlByAsset.get(b.assetId.toLowerCase());
      let totalPnl: number | null = null;
      let pnlPct: number | null = null;
      if (
        pnl &&
        pnl.avgCostPerToken > 0 &&
        b.valueUsd != null &&
        b.priceUsd != null &&
        b.priceUsd > 0
      ) {
        const bookQty = Math.max(0, pnl.totalBoughtQty - pnl.totalSoldQty);
        // Only mark the costed inventory — unknown excess (wallet funding)
        // is excluded so we don't invent free PnL.
        const costedQty = Math.min(b.balance, bookQty);
        if (costedQty > 0) {
          const costBasis = costedQty * pnl.avgCostPerToken;
          const mark = costedQty * b.priceUsd;
          const unrealized = mark - costBasis;
          totalPnl = pnl.realizedPnl + unrealized;
          if (costBasis > 0) {
            pnlPct = (unrealized / costBasis) * 100;
          } else if (pnl.totalBoughtUsd > 0) {
            pnlPct = (totalPnl / pnl.totalBoughtUsd) * 100;
          }
        } else if (Math.abs(pnl.realizedPnl) > 1e-9) {
          totalPnl = pnl.realizedPnl;
        }
      } else if (pnl && Math.abs(pnl.realizedPnl) > 1e-9) {
        totalPnl = pnl.realizedPnl;
      }
      return { ...b, pnl, totalPnl, pnlPct };
    });
  }, [enriched, showUnderFive, pnlByAsset]);

  const underFiveCount = useMemo(
    () =>
      enriched.filter((b) => b.valueUsd == null || b.valueUsd < DUST_USD)
        .length,
    [enriched]
  );

  if (loading) {
    return (
      <div className="mt-6 space-y-4">
        {/* Skeleton cards */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          {[...Array(4)].map((_, i) => (
            <div key={i} className="rounded-xl border border-border/50 bg-card/50 p-4 animate-pulse">
              <div className="h-2 w-12 rounded bg-white/[0.06] mb-3" />
              <div className="h-5 w-20 rounded bg-white/[0.06]" />
            </div>
          ))}
        </div>
        <div className="rounded-xl border border-border/50 bg-card/50 p-8">
          <div className="flex items-center justify-center gap-2 text-xs text-muted-foreground">
            <svg className="h-4 w-4 animate-spin" viewBox="0 0 24 24" fill="none">
              <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
              <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
            </svg>
            Loading balances...
          </div>
        </div>
      </div>
    );
  }

  if (balances.length === 0) {
    return (
      <div className="mt-6 rounded-xl border border-border/50 bg-card/50 p-8 text-center">
        <WalletSvg className="h-8 w-8 text-muted-foreground/20 mx-auto mb-3" />
        <p className="text-sm text-muted-foreground/70">No token balances found</p>
        <p className="mt-1 text-[10px] text-muted-foreground/40">
          This wallet has no token holdings on Robinhood Chain.
        </p>
      </div>
    );
  }

  return (
    <div className="mt-5 space-y-4">
      {/* Stat cards */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
        <StatCard
          label="Nestfolio Value"
          value={totalValue > 0 ? formatUsd(totalValue) : "—"}
          accent
        />
        <StatCard label="Tokens Held" value={String(balances.length)} />
        <StatCard
          label="Largest Position"
          value={largestHolding ? largestHolding.symbol : "—"}
          sub={
            largestHolding?.valueUsd
              ? `${formatUsd(largestHolding.valueUsd)} · ${largestHolding.pct.toFixed(1)}%`
              : undefined
          }
        />
        <StatCard
          label={`${nativeSymbol} Balance`}
          value={nativeBalance ? formatBalance(nativeBalance.balance) : "0"}
          sub={
            nativeBalance?.valueUsd
              ? formatUsd(nativeBalance.valueUsd)
              : undefined
          }
        />
      </div>

      {/* Allocation */}
      {totalValue > 0 && chartSegments.length > 0 && (
        <div className="rounded-xl border border-border/50 bg-card/50 px-4 py-4 sm:px-5">
          <h2 className="text-[10px] font-semibold text-muted-foreground/60 uppercase tracking-widest mb-3">
            Allocation
          </h2>
          <div className="flex flex-col sm:flex-row sm:items-center gap-5 sm:gap-8">
            <div className="flex justify-center sm:justify-start shrink-0">
              <DonutChart
                segments={chartSegments}
                totalLabel={formatUsd(totalValue)}
                size={132}
              />
            </div>
            <div className="min-w-0 flex-1 space-y-2">
              {chartSegments.map((seg) => (
                <div key={seg.label} className="grid grid-cols-[1fr_auto] gap-x-3 gap-y-1 items-center">
                  <div className="flex items-center gap-2 min-w-0">
                    <span
                      className="h-2 w-2 rounded-full shrink-0"
                      style={{ backgroundColor: seg.color }}
                    />
                    <span className="text-[12px] font-medium text-foreground/90 truncate">
                      {seg.label}
                    </span>
                    <span className="text-[11px] tabular-nums text-muted-foreground/45 shrink-0">
                      {formatUsd(seg.valueUsd)}
                    </span>
                  </div>
                  <span className="text-[11px] font-semibold tabular-nums text-foreground/80 text-right w-12">
                    {seg.pct.toFixed(1)}%
                  </span>
                  <div className="col-span-2 h-1 rounded-full bg-white/[0.04] overflow-hidden">
                    <div
                      className="h-full rounded-full transition-all duration-500"
                      style={{
                        width: `${Math.min(100, Math.max(seg.pct, 0))}%`,
                        backgroundColor: seg.color,
                        opacity: 0.85,
                      }}
                    />
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Holdings + PnL (single table) */}
      <div className="rounded-xl border border-border/50 bg-card/50 overflow-hidden">
        <div className="px-4 py-3 border-b border-border/40 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2.5 min-w-0">
            <h2 className="text-[10px] font-semibold text-muted-foreground/60 uppercase tracking-widest">
              Holdings
            </h2>
            <span className="text-[10px] tabular-nums text-muted-foreground/40">
              {visibleHoldings.length}
              {!showUnderFive && underFiveCount > 0
                ? ` of ${enriched.length}`
                : ""}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            {totalLocked > 0 && (
              <span className="text-[10px] text-amber-400/50 tabular-nums">
                {formatBalance(totalLocked)} tokens locked
              </span>
            )}
            <button
              type="button"
              role="switch"
              aria-checked={hidePnl}
              onClick={() => setHidePnl((v) => !v)}
              className="flex items-center gap-2 cursor-pointer select-none group"
            >
              <span
                className={`relative h-4 w-7 shrink-0 rounded-full transition-colors ${
                  hidePnl
                    ? "bg-violet-500"
                    : "bg-white/10 group-hover:bg-white/15"
                }`}
              >
                <span
                  className={`absolute top-0.5 left-0.5 h-3 w-3 rounded-full bg-white shadow transition-transform ${
                    hidePnl ? "translate-x-3" : "translate-x-0"
                  }`}
                />
              </span>
              <span className="text-[10px] text-muted-foreground/55 group-hover:text-muted-foreground/75 transition-colors">
                Hide PnL calculations
              </span>
            </button>
            <button
              type="button"
              role="switch"
              aria-checked={showUnderFive}
              onClick={() => setShowUnderFive((v) => !v)}
              className="flex items-center gap-2 cursor-pointer select-none group"
            >
              <span
                className={`relative h-4 w-7 shrink-0 rounded-full transition-colors ${
                  showUnderFive
                    ? "bg-violet-500"
                    : "bg-white/10 group-hover:bg-white/15"
                }`}
              >
                <span
                  className={`absolute top-0.5 left-0.5 h-3 w-3 rounded-full bg-white shadow transition-transform ${
                    showUnderFive ? "translate-x-3" : "translate-x-0"
                  }`}
                />
              </span>
              <span className="text-[10px] text-muted-foreground/55 group-hover:text-muted-foreground/75 transition-colors">
                Show tokens under ${DUST_USD}
                {underFiveCount > 0 && !showUnderFive ? (
                  <span className="text-muted-foreground/35">
                    {" "}
                    ({underFiveCount})
                  </span>
                ) : null}
              </span>
            </button>
          </div>
        </div>
        {!hidePnl && (
          <p className="px-4 py-2 text-[10px] text-amber-400/70 border-b border-border/30 bg-amber-500/[0.04]">
            PnL calculations are in beta and may not be fully accurate.
          </p>
        )}
        <table className="w-full text-[11px]">
          <thead>
            <tr className="border-b border-white/[0.04] bg-white/[0.01]">
              <th className="px-4 py-2 text-left text-[9px] font-medium text-muted-foreground/50 uppercase tracking-widest">
                Token
              </th>
              <th className="px-4 py-2 text-right text-[9px] font-medium text-muted-foreground/50 uppercase tracking-widest">
                Balance
              </th>
              <th className="px-4 py-2 text-right text-[9px] font-medium text-muted-foreground/50 uppercase tracking-widest hidden sm:table-cell">
                Price
              </th>
              <th className="px-4 py-2 text-right text-[9px] font-medium text-muted-foreground/50 uppercase tracking-widest">
                Value
              </th>
              {!hidePnl && (
                <th className="px-4 py-2 text-right text-[9px] font-medium text-muted-foreground/50 uppercase tracking-widest">
                  PnL
                </th>
              )}
              <th className="px-4 py-2 text-right text-[9px] font-medium text-muted-foreground/50 uppercase tracking-widest w-14 hidden md:table-cell">
                %
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-white/[0.03]">
            {visibleHoldings.map((b) => {
              const chartHref = holdingChartHref(b.assetId);
              return (
              <tr
                key={b.assetId}
                role={chartHref ? "link" : undefined}
                tabIndex={chartHref ? 0 : undefined}
                title={chartHref ? `Open ${b.symbol} chart` : undefined}
                onClick={() => {
                  if (chartHref) router.push(chartHref);
                }}
                onKeyDown={(e) => {
                  if (!chartHref) return;
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    router.push(chartHref);
                  }
                }}
                className={
                  chartHref
                    ? "hover:bg-violet-500/[0.06] cursor-pointer transition-colors group"
                    : "hover:bg-white/[0.02] transition-colors"
                }
              >
                <td className="px-4 py-2.5">
                  <div className="flex items-center gap-2">
                    <div className="relative shrink-0">
                      {b.img ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img
                          src={b.img}
                          alt={b.symbol}
                          width={24}
                          height={24}
                          className="rounded-full"
                        />
                      ) : (
                        <span
                          className="inline-flex items-center justify-center rounded-full font-bold text-[9px]"
                          style={{
                            width: 24,
                            height: 24,
                            backgroundColor: `hsl(${(b.symbol.charCodeAt(0) * 17) % 360} 25% 18%)`,
                            color: `hsl(${(b.symbol.charCodeAt(0) * 17) % 360} 40% 65%)`,
                          }}
                        >
                          {b.symbol.slice(0, 2)}
                        </span>
                      )}
                      <span
                        className="absolute -bottom-0.5 -right-0.5 h-2 w-2 rounded-full ring-2 ring-card"
                        style={{ backgroundColor: b.color }}
                      />
                    </div>
                    <div className="min-w-0">
                      <span className="font-semibold text-foreground text-[11px] group-hover:text-violet-300 transition-colors">
                        {b.symbol}
                      </span>
                      {!hidePnl && b.pnl && b.pnl.tradeCount > 0 && (
                        <div className="text-[9px] text-muted-foreground/40">
                          {b.pnl.tradeCount} trade
                          {b.pnl.tradeCount !== 1 ? "s" : ""}
                          {b.pnl.avgCostPerToken > 0
                            ? ` · avg ${formatUsd(b.pnl.avgCostPerToken)}`
                            : ""}
                        </div>
                      )}
                    </div>
                  </div>
                </td>
                <td className="px-4 py-2.5 text-right tabular-nums text-foreground/80">
                  <div>{formatBalance(b.balance)}</div>
                  {b.locked > 0 && (
                    <div
                      className="text-[9px] text-amber-400/60"
                      title="Locked in active swaps or holds"
                    >
                      {formatBalance(b.locked)} locked
                    </div>
                  )}
                </td>
                <td className="px-4 py-2.5 text-right tabular-nums text-muted-foreground hidden sm:table-cell">
                  {b.priceUsd != null && b.priceUsd > 0
                    ? formatUsd(b.priceUsd)
                    : "—"}
                </td>
                <td className="px-4 py-2.5 text-right tabular-nums font-medium text-foreground">
                  {b.valueUsd != null && b.valueUsd > 0
                    ? formatUsd(b.valueUsd)
                    : "—"}
                </td>
                {!hidePnl && (
                  <td className="px-4 py-2.5 text-right">
                    {b.totalPnl != null &&
                    (b.totalPnl !== 0 || (b.pnl && b.pnl.tradeCount > 0)) ? (
                      <div>
                        <PnlBadge
                          value={b.totalPnl}
                          className="text-[11px] font-semibold tabular-nums"
                        />
                        {b.pnlPct != null && Number.isFinite(b.pnlPct) && (
                          <div className="mt-0.5 flex justify-end">
                            <PnlPctBadge pct={b.pnlPct} />
                          </div>
                        )}
                      </div>
                    ) : (
                      <span className="text-muted-foreground/40">—</span>
                    )}
                  </td>
                )}
                <td className="px-4 py-2.5 text-right tabular-nums text-muted-foreground/60 w-14 hidden md:table-cell">
                  {b.pct > 0 ? `${b.pct.toFixed(1)}%` : "—"}
                </td>
              </tr>
              );
            })}
            {visibleHoldings.length === 0 && (
              <tr>
                <td
                  colSpan={hidePnl ? 5 : 6}
                  className="px-4 py-8 text-center text-[11px] text-muted-foreground/50"
                >
                  {underFiveCount > 0 ? (
                    <>
                      All holdings are under ${DUST_USD}.{" "}
                      <button
                        type="button"
                        onClick={() => setShowUnderFive(true)}
                        className="text-violet-400 hover:text-violet-300 underline-offset-2 hover:underline"
                      >
                        Show them
                      </button>
                    </>
                  ) : (
                    "No holdings to display"
                  )}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <div className="mt-4">
        <RecentActivity address={address} />
      </div>
      <div className="mt-4">
        <DexSwapsSection address={address} />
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
  const explorerBase =
    process.env.NEXT_PUBLIC_EXPLORER_URL?.replace(/\/$/, "") || "";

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
    <div className="rounded-xl border border-border/50 bg-card/50 overflow-hidden">
      <div className="px-4 py-3 border-b border-border/40 flex items-center justify-between">
        <h2 className="text-[10px] font-semibold text-muted-foreground/60 uppercase tracking-widest">
          DEX Swaps
        </h2>
        {trades.length > 0 && (
          <span className="text-[10px] text-muted-foreground/40 tabular-nums">
            {trades.length}
            {hasMore ? "+" : ""} trades
          </span>
        )}
      </div>
      {loading ? (
        <div className="p-6 flex items-center justify-center gap-2 text-xs text-muted-foreground">
          <svg className="h-4 w-4 animate-spin" viewBox="0 0 24 24" fill="none">
            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
            <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
          </svg>
          Loading DEX history...
        </div>
      ) : trades.length === 0 ? (
        <div className="p-6 text-center">
          <p className="text-xs text-muted-foreground/60">No DEX swaps found for this wallet</p>
        </div>
      ) : (
        <>
          <div className="divide-y divide-white/[0.03]">
            {trades.map((t, i) => {
              const side = (t.tx_type ?? "").toLowerCase();
              const isBuy = side.includes("buy");
              const isSell = side.includes("sell");
              const color = isBuy
                ? "text-emerald-400"
                : isSell
                  ? "text-red-400"
                  : "text-blue-400";
              const label = isBuy ? "Buy" : isSell ? "Sell" : "Swap";
              const vol = Number(t.usd_volume) || 0;
              const t0 = t.swap_token_0_name || t.swap_token_0_asset_id?.slice(0, 6) || "?";
              const t1 = t.swap_token_1_name || t.swap_token_1_asset_id?.slice(0, 6) || "?";
              const hash = t.tx_number;
              const inner = (
                <>
                  <div
                    className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-white/[0.04] text-sm font-bold ${color}`}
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
                      {timeAgo(t.created_at)}
                    </span>
                  </div>
                  <div className="text-right shrink-0">
                    {vol > 0 && (
                      <div className="text-[11px] tabular-nums text-foreground/80">
                        {formatUsd(vol)}
                      </div>
                    )}
                  </div>
                </>
              );
              const className =
                "flex items-center gap-3 px-4 py-3 hover:bg-white/[0.02] transition-colors";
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
            <div className="px-4 py-3 border-t border-border/40">
              <button
                type="button"
                onClick={loadMore}
                disabled={loadingMore}
                className="w-full rounded-lg border border-border/50 bg-white/[0.02] px-3 py-2 text-[11px] font-medium text-muted-foreground hover:text-foreground hover:border-violet-500/30 disabled:opacity-50"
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

/* --- Stat card component --- */

function StatCard({
  label,
  value,
  sub,
  accent,
}: {
  label: string;
  value: string;
  sub?: string;
  accent?: boolean;
}) {
  return (
    <div className="rounded-xl border border-border/50 bg-card/50 p-4">
      <p className="text-[9px] uppercase tracking-widest text-muted-foreground/50 mb-1">
        {label}
      </p>
      <p
        className={`text-lg font-extrabold tabular-nums leading-tight ${
          accent ? "text-transparent bg-clip-text bg-gradient-to-r from-violet-400 to-purple-400" : "text-foreground"
        }`}
      >
        {value}
      </p>
      {sub && (
        <p className="text-[10px] text-muted-foreground/50 mt-0.5 tabular-nums">
          {sub}
        </p>
      )}
    </div>
  );
}

/* ===============================================================
   Get Premium banner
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
      className="group flex w-full items-center gap-3 rounded-xl border border-border/60 bg-card/80 px-4 py-3 text-left transition-all hover:border-violet-500/30 hover:bg-violet-500/[0.04] hover:shadow-[0_0_24px_rgba(139,92,246,0.06)] disabled:opacity-50 disabled:pointer-events-none"
    >
      <WalletIcon src={wallet.icon} name={wallet.name} size={36} />
      <div className="min-w-0 flex-1">
        <p className="text-sm font-bold text-foreground group-hover:text-violet-300 transition-colors truncate">
          {wallet.name}
        </p>
      </div>
      <svg
        className="h-4 w-4 text-muted-foreground/30 group-hover:text-violet-400 transition-colors shrink-0"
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
   Main Component
   =============================================================== */

function GetPremiumBanner() {
  const { isPremium, premiumLoading, isConnected } = useWallet();

  return (
    <div className={`rounded-xl border p-5 ${isPremium ? "border-emerald-500/20 bg-emerald-500/[0.03]" : "border-amber-500/20 bg-amber-500/[0.03]"}`}>
      <div className="flex items-start gap-4">
        <div className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-full ${isPremium ? "bg-emerald-500/10 ring-1 ring-emerald-500/25" : "bg-amber-500/10 ring-1 ring-amber-500/25"}`}>
          {isPremium ? (
            <svg className="h-5 w-5 text-emerald-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14" />
              <polyline points="22 4 12 14.01 9 11.01" />
            </svg>
          ) : (
            <svg className="h-5 w-5 text-amber-400" viewBox="0 0 24 24" fill="currentColor">
              <path d="M12 23c-4.97 0-9-3.58-9-8 0-3.07 2.1-6.13 4.5-8.25.34-.3.87-.05.87.41 0 1.58.89 3.07 2.13 3.84.2.12.45-.05.4-.28-.27-1.12-.2-2.36.3-3.72C12.07 4.63 14.2 2.44 16 1c.3-.24.74-.02.72.36-.1 1.88.42 3.72 1.53 5.14C19.88 8.56 21 10.86 21 13.5c0 5.28-4.03 9.5-9 9.5z" />
            </svg>
          )}
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2.5">
            <h3 className="text-sm font-bold text-foreground">{isPremium ? "Premium Active" : "Get Premium"}</h3>
            {!isPremium && (
              <span className="inline-flex items-center rounded-full bg-amber-500/10 border border-amber-500/20 px-2 py-0.5 text-[10px] font-semibold text-amber-400 uppercase tracking-wide">
                Monthly
              </span>
            )}
            {isPremium && (
              <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/10 border border-emerald-500/20 px-2 py-0.5 text-[10px] font-semibold text-emerald-400 uppercase tracking-wide">
                Active
              </span>
            )}
            {premiumLoading && isConnected && (
              <svg className="h-3.5 w-3.5 animate-spin text-muted-foreground" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <circle cx="12" cy="12" r="10" strokeOpacity="0.25" />
                <path d="M12 2a10 10 0 0 1 10 10" strokeLinecap="round" />
              </svg>
            )}
          </div>
          {isPremium ? (
            <p className="mt-1 text-[11px] text-muted-foreground leading-relaxed">
              All premium features are unlocked. Thank you for supporting Nest!
            </p>
          ) : (
            <>
              <p className="mt-1 text-[11px] text-muted-foreground leading-relaxed">
                Unlock all premium features for <span className="text-foreground/80">30 days</span> by sending{" "}
                <span className="font-bold text-amber-300">4,000 ${premiumSymbol}</span> tokens
                from your connected wallet to the address below.
                Renew each month to keep access. Premium status is checked automatically.
                Please refresh the webpage 5 minutes after completion. Clear web cache and restart browser if needed.
                A portion of ${premiumSymbol} received is permanently burned, and the rest is redistributed as staking rewards to the community.
              </p>
              <div className="mt-2.5 flex items-center gap-2 rounded-lg bg-white/[0.03] border border-white/[0.06] px-3 py-2">
                <span className="text-[10px] text-muted-foreground/60 shrink-0 uppercase tracking-wider font-medium">Send to</span>
                <code className="text-[11px] text-amber-300/90 font-mono truncate select-all">
                  Configure PREMIUM_RECIPIENT in .env
                </code>
                <button
                  type="button"
                  className="shrink-0 rounded p-1 text-muted-foreground/50 hover:text-foreground hover:bg-white/[0.06] transition-colors"
                  title="Copy address"
                  onClick={() => {
                    navigator.clipboard.writeText("Configure PREMIUM_RECIPIENT in .env");
                  }}
                >
                  <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                    <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                  </svg>
                </button>
              </div>
            </>
          )}
          <div className="mt-3 flex flex-wrap items-center gap-2">
            {[
              { label: "Live Feed", icon: <><circle cx="12" cy="12" r="10" /><path d="M2 12h20" /><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" /></>, color: "text-primary" },
              { label: "Bridge Flows", icon: <><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" /><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" /></>, color: "text-violet-400" },
              { label: "Nest Maps", icon: <><circle cx="12" cy="12" r="3" /><circle cx="6" cy="8" r="2" /><circle cx="18" cy="8" r="2" /><circle cx="8" cy="17" r="2" /><circle cx="16" cy="17" r="2" /></>, color: "text-cyan-400" },
              { label: "Multi Chart", icon: <><rect x="3" y="3" width="7" height="7" rx="1" /><rect x="14" y="3" width="7" height="7" rx="1" /><rect x="3" y="14" width="7" height="7" rx="1" /><rect x="14" y="14" width="7" height="7" rx="1" /></>, color: "text-blue-400" },
              { label: "Staking Bonus", icon: <><polyline points="22 7 13.5 15.5 8.5 10.5 2 17" /><polyline points="16 7 22 7 22 13" /></>, color: "text-emerald-400" },
              { label: "Premium Airdrops", icon: <path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" />, color: "text-amber-400" },
            ].map(({ label, icon, color }) => (
              <span
                key={label}
                className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-[10px] ${
                  isPremium
                    ? "bg-emerald-500/[0.06] border border-emerald-500/15 text-emerald-300/80"
                    : "bg-white/[0.04] border border-white/[0.06] text-muted-foreground"
                }`}
              >
                {isPremium ? (
                  <svg className="h-3 w-3 text-emerald-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                    <polyline points="20 6 9 17 4 12" />
                  </svg>
                ) : (
                  <svg className={`h-3 w-3 ${color}`} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    {icon}
                  </svg>
                )}
                {label}
              </span>
            ))}
          </div>
          {!isPremium && (
            <a
              href="/terms"
              className="mt-2 inline-flex items-center gap-1 text-[10px] text-muted-foreground/50 hover:text-muted-foreground transition-colors"
            >
              <svg className="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                <polyline points="14 2 14 8 20 8" />
                <line x1="16" y1="13" x2="8" y2="13" />
                <line x1="16" y1="17" x2="8" y2="17" />
                <polyline points="10 9 9 9 8 9" />
              </svg>
              Terms of Service
            </a>
          )}
        </div>
      </div>
    </div>
  );
}

/* ===============================================================
   Section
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
      <div className="mx-auto max-w-6xl px-4 py-8">
        {/* -- Get Premium banner (always at top) -- */}
        <div className="mb-6">
          <GetPremiumBanner />
        </div>

        {/* -- Top bar: wallet badge + disconnect -- */}
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-violet-500/10 ring-1 ring-violet-500/20">
              {connectedWallet ? (
                <WalletIcon src={connectedWallet.icon} name={connectedWallet.name} size={24} />
              ) : (
                <WalletSvg className="h-5 w-5 text-violet-400" />
              )}
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-lg font-extrabold tracking-tight text-transparent bg-clip-text bg-gradient-to-r from-violet-400 to-purple-400">
                  Nestfolio
                </h1>
                <span className="text-[8px] font-bold uppercase tracking-wider text-violet-400/70 border border-violet-500/30 bg-violet-500/10 rounded px-1.5 py-0.5">Beta</span>
              </div>
              <div className="flex items-center gap-1.5 mt-0.5">
                <span className="relative flex h-1.5 w-1.5">
                  <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75" />
                  <span className="relative inline-flex rounded-full h-1.5 w-1.5 bg-emerald-500" />
                </span>
                <span className="text-[11px] text-muted-foreground">
                  {connectedWallet?.name ?? "Wallet"} connected
                </span>
              </div>
            </div>
          </div>
          <button
            onClick={disconnect}
            className="rounded-lg border border-border/40 px-3 py-1.5 text-[11px] text-muted-foreground/60 transition-colors hover:text-red-400 hover:border-red-500/30 hover:bg-red-500/[0.04]"
          >
            Disconnect
          </button>
        </div>

        {/* -- Address bar -- */}
        <div className="mt-4 rounded-xl border border-border/50 bg-card/50 px-4 py-2.5 flex items-center gap-2">
          <span className="text-[9px] uppercase tracking-widest text-muted-foreground/50 shrink-0">
            Address
          </span>
          <span className="text-[11px] font-mono font-semibold text-violet-300 truncate select-all">
            {address}
          </span>
          <CopyButton text={address} />
        </div>

        {/* -- Portfolio Value Chart (full width) -- */}
        <PortfolioChartStandalone address={address} />

        {/* -- Nest Tier (fees & rewards from $NEST holdings) -- */}
        <div className="mt-4">
          <h2 className="text-[10px] font-semibold text-muted-foreground/60 uppercase tracking-widest mb-3">
            Nest Tier
          </h2>
          <NestTierWidget />
        </div>

        {/* -- Guild -- */}
        <div className="mt-4">
          <h2 className="text-[10px] font-semibold text-muted-foreground/60 uppercase tracking-widest mb-3">
            Guild & Friends
          </h2>
          <div className="rounded-2xl border border-border bg-card/50 p-4">
            <GuildWidget />
          </div>
        </div>

        {/* -- Portfolio (stats + chart + table + activity) -- */}
        <PortfolioSection address={address} />

      </div>
    );
  }

  /* --- Disconnected state --- */
  return (
    <div className="mx-auto max-w-5xl px-4 py-8">
      {/* -- Get Premium banner -- */}
      <div className="mb-6">
        <GetPremiumBanner />
      </div>

      {/* -- Main hero card -- */}
      <div className="rounded-2xl border border-violet-500/15 bg-gradient-to-b from-violet-500/[0.04] to-transparent overflow-hidden">
        <div className="grid grid-cols-1 lg:grid-cols-5">
          {/* -- Left column: Hero + features -- */}
          <div className="lg:col-span-3 p-8 lg:pr-0 flex flex-col">
            <div className="flex items-center gap-3 mb-4">
              <div className="flex h-12 w-12 items-center justify-center rounded-xl bg-violet-500/10 ring-1 ring-violet-500/25 shadow-[0_0_30px_rgba(139,92,246,0.08)]">
                <WalletSvg className="h-6 w-6 text-violet-400 drop-shadow-[0_0_6px_rgba(139,92,246,0.5)]" />
              </div>
              <div>
                <div className="flex items-center gap-2">
                  <h1 className="text-2xl font-extrabold tracking-tight text-transparent bg-clip-text bg-gradient-to-r from-violet-400 to-purple-400">
                    Nestfolio
                  </h1>
                  <span className="text-[8px] font-bold uppercase tracking-wider text-violet-400/70 border border-violet-500/30 bg-violet-500/10 rounded px-1.5 py-0.5">Beta</span>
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
                  className="group rounded-xl border border-white/[0.06] bg-white/[0.02] p-4 text-left transition-colors hover:border-violet-500/20 hover:bg-violet-500/[0.03]"
                >
                  <div className="mb-2.5 inline-flex h-8 w-8 items-center justify-center rounded-lg bg-violet-500/10 text-violet-400 group-hover:bg-violet-500/15 transition-colors">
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
            <div className="mt-5 flex items-start gap-2 rounded-lg bg-white/[0.02] border border-white/[0.04] px-3 py-2.5">
              <svg className="h-3.5 w-3.5 shrink-0 text-muted-foreground/40 mt-0.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
              </svg>
              <p className="text-[10px] text-muted-foreground/50 leading-relaxed">
                No gas fees, no token approvals. Nest only uses your address to read on-chain balances and activity.
              </p>
            </div>
          </div>

          {/* -- Right column: Connect panel -- */}
          <div className="lg:col-span-2 p-6 lg:p-8 lg:border-l border-t lg:border-t-0 border-white/[0.06] flex flex-col">
            <p className="text-[10px] uppercase tracking-widest text-muted-foreground/50 font-semibold mb-4">
              Connect Wallet
            </p>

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
                <div className="rounded-xl border border-dashed border-violet-500/20 bg-violet-500/[0.03] p-5 text-center">
                  <div className="mx-auto mb-3 flex h-10 w-10 items-center justify-center rounded-full bg-violet-500/10 ring-1 ring-violet-500/20">
                    <svg className="h-5 w-5 text-violet-400/60" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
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
              <div className="mt-4 flex items-center justify-center gap-2 text-[11px] text-violet-300 rounded-lg bg-violet-500/[0.06] border border-violet-500/20 px-3 py-2.5">
                <svg className="h-3.5 w-3.5 animate-spin" viewBox="0 0 24 24" fill="none">
                  <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                  <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                </svg>
                Waiting for wallet approval...
              </div>
            )}

            {/* Error */}
            {error && (
              <div className="mt-4 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2.5 text-[11px] text-red-300">
                {error}
              </div>
            )}

            {/* Supported wallets */}
            <div className="mt-4 pt-4 border-t border-white/[0.06]">
              <p className="text-[9px] uppercase tracking-widest text-muted-foreground/40 font-medium mb-2.5">
                Supported Wallets
              </p>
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
                    className="rounded-md border border-white/[0.06] bg-white/[0.02] px-2.5 py-1.5 text-[10px] text-muted-foreground/60 transition-colors hover:text-violet-300 hover:border-violet-500/25 hover:bg-violet-500/[0.04]"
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

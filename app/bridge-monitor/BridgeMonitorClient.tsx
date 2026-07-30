"use client";

import { useEffect, useState, useCallback, useRef, useMemo } from "react";
import Image from "next/image";
import Link from "next/link";
import type { BridgeTx } from "@/lib/types";
import { knownTokenLogo } from "@/lib/known-token-logos";
import { PremiumGate } from "@/components/PremiumGate";
import {
  ETHEREUM_CHAIN_ID,
  NATIVE_TOKEN_ADDRESS,
  ROBINHOOD_CHAIN_ID,
} from "@/lib/swap/constants";

const rhExplorer =
  process.env.NEXT_PUBLIC_EXPLORER_URL?.replace(/\/$/, "") ||
  "https://robinhoodchain.blockscout.com";
const ethExplorer = "https://etherscan.io";

/** Deep-link into My Nest swap: ETH on Ethereum → ETH on Robinhood (Across). */
const BRIDGE_ETH_HREF = `/my-nest?fromChainId=${ETHEREUM_CHAIN_ID}&tokenIn=${NATIVE_TOKEN_ADDRESS}&chainId=${ROBINHOOD_CHAIN_ID}&tokenOut=${NATIVE_TOKEN_ADDRESS}`;

const SINCE_OPTIONS = [
  { hours: 1, label: "1H", since: "1h" },
  { hours: 6, label: "6H", since: "6h" },
  { hours: 24, label: "24H", since: "24h" },
] as const;

type SinceOpt = (typeof SINCE_OPTIONS)[number];

// ── Helpers ────────────────────────────────────────────────────────────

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

function formatUsd(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n) || n === 0) return "—";
  const abs = Math.abs(n);
  if (abs >= 1e9) return "$" + (abs / 1e9).toFixed(2) + "B";
  if (abs >= 1e6) return "$" + (abs / 1e6).toFixed(2) + "M";
  if (abs >= 1e3) return "$" + (abs / 1e3).toFixed(1) + "K";
  if (abs >= 0.01) return "$" + abs.toFixed(2);
  return "<$0.01";
}

function formatQty(n: number): string {
  if (!Number.isFinite(n)) return "—";
  if (n >= 1e9) return (n / 1e9).toFixed(2) + "B";
  if (n >= 1e6) return (n / 1e6).toFixed(2) + "M";
  if (n >= 1e3) return (n / 1e3).toFixed(1) + "K";
  if (n >= 1) return n.toFixed(4);
  if (n >= 0.0001) return n.toFixed(6);
  return n.toExponential(2);
}

function shortAddr(addr: string): string {
  if (!addr) return "—";
  if (addr.length <= 12) return addr;
  return addr.slice(0, 6) + "…" + addr.slice(-4);
}

function gatewayLabel(g: BridgeTx["gateway"]): string {
  switch (g) {
    case "inbox":
      return "Inbox";
    case "erc20":
      return "ERC-20";
    case "custom":
      return "Custom";
    case "weth":
      return "WETH";
    case "arbsys":
      return "ArbSys";
    default:
      return g;
  }
}

function txExplorerUrl(tx: BridgeTx): string {
  if (tx.observedOn === "l1") return `${ethExplorer}/tx/${tx.txHash}`;
  return `${rhExplorer}/tx/${tx.txHash}`;
}

function TokenImg({
  symbol,
  address,
  l2,
}: {
  symbol: string;
  address?: string;
  l2?: string;
}) {
  const [err, setErr] = useState(false);
  const logo = knownTokenLogo(l2 || address, symbol);
  const letter = (symbol.slice(0, 1) || "?").toUpperCase();
  const hue = (symbol.charCodeAt(0) * 17) % 360;
  if (logo && !err) {
    return (
      <Image
        src={logo}
        alt={symbol}
        width={18}
        height={18}
        className="h-[18px] w-[18px] rounded-full object-cover shrink-0"
        onError={() => setErr(true)}
        unoptimized
      />
    );
  }
  return (
    <span
      className="inline-flex h-[18px] w-[18px] items-center justify-center rounded-full text-[8px] font-bold shrink-0"
      style={{
        backgroundColor: `hsl(${hue} 35% 22%)`,
        color: `hsl(${hue} 50% 75%)`,
      }}
    >
      {letter}
    </span>
  );
}

function SizeIcon({ usd }: { usd: number | null }) {
  if (usd == null || usd === 0) return null;
  const abs = Math.abs(usd);
  if (abs < 10)
    return (
      <span className="text-[10px] ml-1" title="<$10">
        🦐
      </span>
    );
  if (abs < 100)
    return (
      <span className="text-[10px] ml-1" title="<$100">
        🐟
      </span>
    );
  if (abs < 1000)
    return (
      <span className="text-[10px] ml-1" title="<$1K">
        🐠
      </span>
    );
  if (abs < 10_000)
    return (
      <span className="text-[10px] ml-1" title="<$10K">
        🐬
      </span>
    );
  if (abs < 100_000)
    return (
      <span className="text-[10px] ml-1" title="<$100K">
        🐋
      </span>
    );
  return (
    <span className="text-[10px] ml-1" title=">$100K">
      🐋🔥
    </span>
  );
}

// ── Flow bar ───────────────────────────────────────────────────────────

function BridgeFlowBar({
  inUsd,
  outUsd,
  inCount,
  outCount,
  windowLabel,
}: {
  inUsd: number;
  outUsd: number;
  inCount: number;
  outCount: number;
  windowLabel: string;
}) {
  const total = inUsd + outUsd;
  const inPct = total > 0 ? (inUsd / total) * 100 : 50;
  const net = inUsd - outUsd;

  return (
    <div className="rounded-lg border border-border/40 bg-card/40 px-4 py-3">
      <div className="flex items-center justify-between mb-2.5 flex-wrap gap-2">
        <div className="flex items-center gap-2">
          <span className="text-[10px] text-blue-400 font-bold tracking-wide">
            ETH
          </span>
          <span className="text-[10px] text-muted-foreground/40">⇄</span>
          <span className="text-[10px] text-primary font-bold tracking-wide">
            ROBINHOOD
          </span>
          <span className="text-[9px] text-muted-foreground/40 ml-1 uppercase tracking-wider">
            {windowLabel} canonical orbit
          </span>
        </div>
        <span
          className={`text-[10px] font-bold tabular-nums ${
            net >= 0 ? "text-green-400" : "text-red-400"
          }`}
        >
          Net {net >= 0 ? "+" : "−"}
          {formatUsd(Math.abs(net))}
        </span>
      </div>

      <div className="flex items-center gap-3 mb-2">
        <div className="flex items-center gap-1.5 min-w-0">
          <span className="h-1.5 w-1.5 rounded-full bg-green-400 shrink-0" />
          <span className="text-xs font-semibold text-green-400 tabular-nums">
            {formatUsd(inUsd)}
          </span>
          <span className="text-[9px] text-muted-foreground/40 tabular-nums">
            IN ({inCount})
          </span>
        </div>
        <div className="flex items-center gap-1.5 min-w-0 ml-auto">
          <span className="text-[9px] text-muted-foreground/40 tabular-nums">
            OUT ({outCount})
          </span>
          <span className="text-xs font-semibold text-red-400 tabular-nums">
            {formatUsd(outUsd)}
          </span>
          <span className="h-1.5 w-1.5 rounded-full bg-red-400 shrink-0" />
        </div>
      </div>

      <div className="relative h-2 rounded-full overflow-hidden bg-red-500/20">
        <div
          className="absolute inset-y-0 left-0 rounded-full bg-gradient-to-r from-green-500 to-green-400 transition-all duration-700"
          style={{ width: `${inPct}%` }}
        />
      </div>
      <div className="flex items-center justify-between mt-1">
        <span className="text-[9px] text-green-400/50 tabular-nums">
          {inPct.toFixed(0)}% in
        </span>
        <span className="text-[9px] text-muted-foreground/30 tabular-nums">
          {inCount + outCount} bridges
        </span>
        <span className="text-[9px] text-red-400/50 tabular-nums">
          {(100 - inPct).toFixed(0)}% out
        </span>
      </div>
    </div>
  );
}

// ── Main ───────────────────────────────────────────────────────────────

export function BridgeMonitorClient() {
  const [txs, setTxs] = useState<BridgeTx[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [flashKeys, setFlashKeys] = useState<Set<string>>(new Set());
  const knownKeysRef = useRef<Set<string>>(new Set());
  const isFirstLoad = useRef(true);

  const [since, setSince] = useState<SinceOpt>(SINCE_OPTIONS[2]);
  const [filter, setFilter] = useState<"all" | "in" | "out">("all");
  const [tokenQuery, setTokenQuery] = useState("");
  const [minUsd, setMinUsd] = useState("");

  const fetchBridgeTxs = useCallback(async () => {
    try {
      const res = await fetch(
        `/api/bridge-transactions?since=${since.since}&limit=500`
      );
      if (!res.ok) {
        setError(`API ${res.status}`);
        return;
      }
      const data: BridgeTx[] = await res.json();
      if (!Array.isArray(data)) {
        setError("Unexpected response");
        return;
      }
      setError(null);

      if (!isFirstLoad.current) {
        const newFlash = new Set<string>();
        for (const tx of data) {
          if (!knownKeysRef.current.has(tx.id)) newFlash.add(tx.id);
        }
        if (newFlash.size > 0) {
          setFlashKeys(newFlash);
          setTimeout(() => setFlashKeys(new Set()), 1200);
        }
      }

      knownKeysRef.current = new Set(data.map((t) => t.id));
      isFirstLoad.current = false;
      setTxs(data);
    } catch {
      setError("Failed to fetch bridge transactions");
    } finally {
      setLoading(false);
    }
  }, [since.since]);

  useEffect(() => {
    setLoading(true);
    isFirstLoad.current = true;
    fetchBridgeTxs();
  }, [fetchBridgeTxs]);

  useEffect(() => {
    if (!autoRefresh) return;
    const id = setInterval(fetchBridgeTxs, 15_000);
    return () => clearInterval(id);
  }, [autoRefresh, fetchBridgeTxs]);

  const filtered = useMemo(() => {
    const q = tokenQuery.trim().toLowerCase();
    const min = minUsd.trim() ? Number(minUsd) : 0;
    return txs.filter((tx) => {
      if (filter !== "all" && tx.direction !== filter) return false;
      if (q) {
        const hay = `${tx.assetSymbol} ${tx.assetAddress} ${tx.l2TokenAddress ?? ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      if (min > 0) {
        const usd = tx.usdVolume ?? 0;
        if (usd < min) return false;
      }
      return true;
    });
  }, [txs, filter, tokenQuery, minUsd]);

  const stats = useMemo(() => {
    let inCount = 0;
    let outCount = 0;
    let inUsd = 0;
    let outUsd = 0;
    let largest: BridgeTx | null = null;
    const tokens = new Set<string>();

    for (const tx of txs) {
      tokens.add(tx.assetSymbol.toUpperCase());
      const vol = tx.usdVolume ?? 0;
      if (tx.direction === "in") {
        inCount++;
        inUsd += vol;
      } else {
        outCount++;
        outUsd += vol;
      }
      if (
        vol > 0 &&
        (!largest || vol > (largest.usdVolume ?? 0))
      ) {
        largest = tx;
      }
    }

    return {
      inCount,
      outCount,
      inUsd,
      outUsd,
      net: inUsd - outUsd,
      uniqueTokens: tokens.size,
      largest,
      total: txs.length,
    };
  }, [txs]);

  const tokenBreakdown = useMemo(() => {
    const map = new Map<
      string,
      { symbol: string; address: string; l2?: string; inUsd: number; outUsd: number; count: number }
    >();
    for (const tx of txs) {
      const key = tx.assetSymbol.toUpperCase();
      let row = map.get(key);
      if (!row) {
        row = {
          symbol: tx.assetSymbol,
          address: tx.assetAddress,
          l2: tx.l2TokenAddress,
          inUsd: 0,
          outUsd: 0,
          count: 0,
        };
        map.set(key, row);
      }
      row.count++;
      const vol = tx.usdVolume ?? 0;
      if (tx.direction === "in") row.inUsd += vol;
      else row.outUsd += vol;
    }
    return [...map.values()]
      .sort((a, b) => b.inUsd + b.outUsd - (a.inUsd + a.outUsd))
      .slice(0, 8);
  }, [txs]);

  return (
    <div>
      <PremiumGate
        featureName="Bridge Monitor"
        description="Bridge Monitor is a premium tool for live canonical Orbit bridge flows between Ethereum and Robinhood Chain."
      />

      {/* Header */}
      <div className="flex items-center justify-between mb-3 flex-wrap gap-2">
        <div className="flex items-center gap-3">
          <div className="flex items-center gap-2">
            <svg
              className="h-5 w-5 text-violet-400"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M8 3H5a2 2 0 0 0-2 2v3" />
              <path d="M21 8V5a2 2 0 0 0-2-2h-3" />
              <path d="M3 16v3a2 2 0 0 0 2 2h3" />
              <path d="M16 21h3a2 2 0 0 0 2-2v-3" />
              <path d="M7 12h10" />
              <path d="m12 7 5 5-5 5" />
            </svg>
            <h1 className="text-lg font-bold text-foreground">Bridge Monitor</h1>
          </div>
          <div className="flex items-center gap-1.5">
            <span className="relative flex h-2 w-2">
              <span
                className={`animate-ping absolute inline-flex h-full w-full rounded-full opacity-75 ${
                  autoRefresh ? "bg-green-400" : "bg-muted-foreground"
                }`}
              />
              <span
                className={`relative inline-flex rounded-full h-2 w-2 ${
                  autoRefresh ? "bg-green-500" : "bg-muted-foreground"
                }`}
              />
            </span>
            <span className="text-[10px] text-muted-foreground">
              {autoRefresh ? "Online" : "Paused"}
            </span>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <Link
            href={BRIDGE_ETH_HREF}
            className="text-[10px] px-2.5 py-1 rounded border border-primary/40 text-primary bg-primary/10 hover:bg-primary/20 transition-colors font-semibold"
          >
            Bridge ETH → RH
          </Link>
          <div
            className="flex items-center gap-0.5 rounded-md bg-white/[0.03] border border-border/40 p-0.5"
            role="tablist"
            aria-label="Lookback window"
          >
            {SINCE_OPTIONS.map((opt) => {
              const active = opt.since === since.since;
              return (
                <button
                  key={opt.since}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setSince(opt)}
                  className={`px-2 py-0.5 rounded text-[10px] font-semibold transition-colors ${
                    active
                      ? "bg-white/10 text-foreground"
                      : "text-muted-foreground/50 hover:text-muted-foreground"
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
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
            onClick={fetchBridgeTxs}
            className="text-[10px] px-2 py-1 rounded border border-border text-muted-foreground hover:text-foreground hover:border-primary/40 transition-colors"
          >
            Refresh
          </button>
        </div>
      </div>

      <p className="text-xs text-muted-foreground mb-4">
        Live canonical Orbit bridge activity between Ethereum and Robinhood
        Chain — native ETH and any ERC-20 routed through L1/L2 gateways.
        Auto-refreshes every 15s.{" "}
        <Link
          href={BRIDGE_ETH_HREF}
          className="text-primary/80 hover:text-primary underline-offset-2 hover:underline"
        >
          Bridge ETH via Nest Swap
        </Link>{" "}
        (fast Across route — separate from the canonical Orbit rails below).
      </p>

      {/* Stats strip */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2 mb-4">
        {[
          { label: "In", value: formatUsd(stats.inUsd), sub: `${stats.inCount} txs`, tone: "text-green-400" },
          { label: "Out", value: formatUsd(stats.outUsd), sub: `${stats.outCount} txs`, tone: "text-red-400" },
          {
            label: "Net",
            value: `${stats.net >= 0 ? "+" : "−"}${formatUsd(Math.abs(stats.net))}`,
            sub: since.label,
            tone: stats.net >= 0 ? "text-green-400" : "text-red-400",
          },
          { label: "Bridges", value: String(stats.total), sub: "transfers", tone: "text-foreground" },
          { label: "Tokens", value: String(stats.uniqueTokens), sub: "unique", tone: "text-foreground" },
          {
            label: "Largest",
            value: formatUsd(stats.largest?.usdVolume),
            sub: stats.largest ? stats.largest.assetSymbol : "—",
            tone: "text-violet-300",
          },
        ].map((s) => (
          <div
            key={s.label}
            className="rounded-lg border border-border/40 bg-card/30 px-3 py-2"
          >
            <div className="text-[9px] uppercase tracking-wider text-muted-foreground/50 mb-0.5">
              {s.label}
            </div>
            <div className={`text-sm font-bold tabular-nums ${s.tone}`}>
              {loading && txs.length === 0 ? "…" : s.value}
            </div>
            <div className="text-[9px] text-muted-foreground/40 tabular-nums">
              {s.sub}
            </div>
          </div>
        ))}
      </div>

      <div className="mb-4">
        <BridgeFlowBar
          inUsd={stats.inUsd}
          outUsd={stats.outUsd}
          inCount={stats.inCount}
          outCount={stats.outCount}
          windowLabel={since.label}
        />
      </div>

      {/* Token breakdown */}
      {tokenBreakdown.length > 0 && (
        <div className="rounded-lg border border-border/40 bg-card/30 px-3 py-3 mb-4">
          <div className="text-[10px] uppercase tracking-wider text-muted-foreground/50 mb-2">
            Token breakdown
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2">
            {tokenBreakdown.map((t) => {
              const total = t.inUsd + t.outUsd;
              const inPct = total > 0 ? (t.inUsd / total) * 100 : 50;
              return (
                <div
                  key={t.symbol}
                  className="rounded-md border border-border/30 bg-background/40 px-2.5 py-2"
                >
                  <div className="flex items-center gap-1.5 mb-1.5">
                    <TokenImg
                      symbol={t.symbol}
                      address={t.address}
                      l2={t.l2}
                    />
                    <span className="text-[11px] font-semibold">{t.symbol}</span>
                    <span className="text-[9px] text-muted-foreground/40 ml-auto tabular-nums">
                      {t.count} txs
                    </span>
                  </div>
                  <div className="relative h-1 rounded-full overflow-hidden bg-red-500/15 mb-1">
                    <div
                      className="absolute inset-y-0 left-0 bg-green-500/60"
                      style={{ width: `${inPct}%` }}
                    />
                  </div>
                  <div className="flex justify-between text-[9px] tabular-nums">
                    <span className="text-green-400/70">
                      {formatUsd(t.inUsd)}
                    </span>
                    <span className="text-red-400/70">
                      {formatUsd(t.outUsd)}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Filters */}
      <div className="flex items-center gap-2 mb-3 flex-wrap">
        {(["all", "in", "out"] as const).map((f) => (
          <button
            key={f}
            onClick={() => setFilter(f)}
            className={`text-[10px] px-2.5 py-1 rounded border transition-colors uppercase tracking-wide ${
              filter === f
                ? f === "in"
                  ? "border-green-500/40 text-green-400 bg-green-500/10"
                  : f === "out"
                    ? "border-red-500/40 text-red-400 bg-red-500/10"
                    : "border-primary/40 text-primary bg-primary/10"
                : "border-border text-muted-foreground hover:text-foreground"
            }`}
          >
            {f === "all" ? "All" : f === "in" ? "Bridge In" : "Bridge Out"}
          </button>
        ))}
        <input
          type="text"
          value={tokenQuery}
          onChange={(e) => setTokenQuery(e.target.value)}
          placeholder="Filter token…"
          className="text-[10px] px-2 py-1 rounded border border-border bg-background/60 text-foreground placeholder:text-muted-foreground/40 w-32 focus:outline-none focus:border-primary/40"
        />
        <input
          type="number"
          min={0}
          value={minUsd}
          onChange={(e) => setMinUsd(e.target.value)}
          placeholder="Min USD"
          className="text-[10px] px-2 py-1 rounded border border-border bg-background/60 text-foreground placeholder:text-muted-foreground/40 w-24 focus:outline-none focus:border-primary/40"
        />
        <span className="text-[9px] text-muted-foreground/40 ml-auto tabular-nums">
          showing {filtered.length}/{txs.length}
        </span>
      </div>

      {error && (
        <div className="mb-3 text-[11px] text-red-400/80 border border-red-500/30 rounded px-3 py-2 bg-red-500/5">
          {error}
        </div>
      )}

      {/* Table */}
      <div className="overflow-x-auto rounded-lg border border-border/40">
        <table className="screener-table w-full text-left">
          <thead>
            <tr className="text-[10px] uppercase tracking-wider text-muted-foreground/50 border-b border-border/40">
              <th className="px-3 py-2 font-medium">Age</th>
              <th className="px-3 py-2 font-medium">Dir</th>
              <th className="px-3 py-2 font-medium">Token</th>
              <th className="px-3 py-2 font-medium text-right">Amount</th>
              <th className="px-3 py-2 font-medium text-right">USD</th>
              <th className="px-3 py-2 font-medium">From</th>
              <th className="px-3 py-2 font-medium">To</th>
              <th className="px-3 py-2 font-medium">Gateway</th>
              <th className="px-3 py-2 font-medium">Tx</th>
            </tr>
          </thead>
          <tbody>
            {loading && txs.length === 0 && (
              <tr>
                <td
                  colSpan={9}
                  className="px-3 py-8 text-center text-xs text-muted-foreground"
                >
                  Scanning Ethereum + Robinhood bridge contracts…
                </td>
              </tr>
            )}
            {!loading && filtered.length === 0 && (
              <tr>
                <td
                  colSpan={9}
                  className="px-3 py-8 text-center text-xs text-muted-foreground"
                >
                  No bridge transfers in this window
                  {error ? ` (${error})` : ""}.
                </td>
              </tr>
            )}
            {filtered.map((tx) => {
              const flash = flashKeys.has(tx.id);
              const isIn = tx.direction === "in";
              return (
                <tr
                  key={tx.id}
                  className={`border-b border-border/20 text-[11px] ${
                    flash ? "animate-trade-flash" : ""
                  }`}
                >
                  <td className="px-3 py-1.5 text-muted-foreground/70 tabular-nums whitespace-nowrap">
                    {timeAgo(tx.createdAt)}
                  </td>
                  <td className="px-3 py-1.5">
                    <span
                      className={`text-[9px] font-bold uppercase tracking-wide px-1.5 py-0.5 rounded ${
                        isIn
                          ? "bg-green-500/15 text-green-400"
                          : "bg-red-500/15 text-red-400"
                      }`}
                    >
                      {isIn ? "IN" : "OUT"}
                    </span>
                  </td>
                  <td className="px-3 py-1.5">
                    <div className="flex items-center gap-1.5">
                      <TokenImg
                        symbol={tx.assetSymbol}
                        address={tx.assetAddress}
                        l2={tx.l2TokenAddress}
                      />
                      <span className="font-semibold">{tx.assetSymbol}</span>
                    </div>
                  </td>
                  <td className="px-3 py-1.5 text-right tabular-nums font-medium">
                    {formatQty(tx.amount)}
                  </td>
                  <td className="px-3 py-1.5 text-right tabular-nums whitespace-nowrap">
                    {formatUsd(tx.usdVolume)}
                    <SizeIcon usd={tx.usdVolume} />
                  </td>
                  <td className="px-3 py-1.5 font-mono text-[10px] text-muted-foreground/80">
                    <a
                      href={
                        tx.observedOn === "l1"
                          ? `${ethExplorer}/address/${tx.from}`
                          : `${rhExplorer}/address/${tx.from}`
                      }
                      target="_blank"
                      rel="noopener noreferrer"
                      className="hover:text-foreground"
                    >
                      {shortAddr(tx.from)}
                    </a>
                  </td>
                  <td className="px-3 py-1.5 font-mono text-[10px] text-muted-foreground/80">
                    <a
                      href={
                        tx.direction === "in"
                          ? `${rhExplorer}/address/${tx.to}`
                          : `${ethExplorer}/address/${tx.to}`
                      }
                      target="_blank"
                      rel="noopener noreferrer"
                      className="hover:text-foreground"
                    >
                      {shortAddr(tx.to)}
                    </a>
                  </td>
                  <td className="px-3 py-1.5 text-[10px] text-muted-foreground/70">
                    {gatewayLabel(tx.gateway)}
                    <span className="text-muted-foreground/30 ml-1 uppercase">
                      {tx.observedOn}
                    </span>
                  </td>
                  <td className="px-3 py-1.5 font-mono text-[10px]">
                    <a
                      href={txExplorerUrl(tx)}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-primary/80 hover:text-primary"
                    >
                      {shortAddr(tx.txHash)}
                    </a>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

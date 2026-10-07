"use client";

/**
 * Bridge Monitor — Aurora Wave 4 INTEL surface (docs/AURORA.md → Rollout
 * waves). Skin-only migration: the 15s poll cadence, filters, and flow math
 * are untouched. The table inherits the Wave-1 organism grammar; every
 * address/hash renders mono middle-ellipsis with a copy ack; liveness is the
 * header data-age tick (module stamp at the fetch site), never a pulse.
 */

import { useEffect, useState, useCallback, useRef, useMemo } from "react";
import type { CSSProperties } from "react";
import Image from "next/image";
import Link from "next/link";
import type { BridgeTx } from "@/lib/types";
import { usePoll } from "@/lib/hooks/usePoll";
import { knownTokenLogo } from "@/lib/known-token-logos";
import {
  EM_DASH,
  formatTimeAgo,
  formatUsdCompactCents,
  tokenAccentTriple,
  tokenAvatarLetter,
} from "@/lib/format";
import { MINUS } from "@/lib/market-format";
import { WidgetDataAge } from "@/components/mynest/WidgetDataAge";
import { CopyAckButton } from "@/components/intel/CopyAckButton";
import {
  ETHEREUM_CHAIN_ID,
  NATIVE_TOKEN_ADDRESS,
  ROBINHOOD_CHAIN_ID,
} from "@/lib/swap/constants";
import { EXPLORER_BASE } from "@/lib/explorer/links";

const rhExplorer = EXPLORER_BASE;
// L1 (Ethereum) side still needs an external explorer — Nest Explorer only
// indexes Robinhood Chain.
const ethExplorer = "https://etherscan.io";

/** Deep-link into My Nest swap: ETH on Ethereum → ETH on Robinhood (Across). */
const BRIDGE_ETH_HREF = `/my-nest?fromChainId=${ETHEREUM_CHAIN_ID}&tokenIn=${NATIVE_TOKEN_ADDRESS}&chainId=${ROBINHOOD_CHAIN_ID}&tokenOut=${NATIVE_TOKEN_ADDRESS}`;

const SINCE_OPTIONS = [
  { hours: 1, label: "1H", since: "1h" },
  { hours: 6, label: "6H", since: "6h" },
  { hours: 24, label: "24H", since: "24h" },
] as const;

type SinceOpt = (typeof SINCE_OPTIONS)[number];

/** Poll is 15s; 3 missed rounds reads as stale (trust chrome budget). */
const FEED_BUDGET_MS = 45_000;

/** Epoch ms of the last successful /api/bridge-transactions payload — the
 * module stamp read by the header data-age tick via getter. */
let bridgeTxLastFetchMs: number | null = null;

export function getBridgeTxLastFetch(): number | null {
  return bridgeTxLastFetchMs;
}

// ── Helpers ────────────────────────────────────────────────────────────

function formatQty(n: number): string {
  if (!Number.isFinite(n)) return EM_DASH;
  if (n >= 1e9) return (n / 1e9).toFixed(2) + "B";
  if (n >= 1e6) return (n / 1e6).toFixed(2) + "M";
  if (n >= 1e3) return (n / 1e3).toFixed(1) + "K";
  if (n >= 1) return n.toFixed(4);
  if (n >= 0.0001) return n.toFixed(6);
  return n.toExponential(2);
}

/** Mono middle-ellipsis per the typography law (0x1234…abcd). */
function shortAddr(addr: string): string {
  if (!addr) return EM_DASH;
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
  const letter = tokenAvatarLetter(symbol);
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
  // Letter fallback rides the clamped per-token identity var (PairTable's
  // pattern) — round market object, token-tinted, zero raw color literals.
  return (
    <span
      className="inline-flex h-[18px] w-[18px] items-center justify-center rounded-full bg-token-accent/20 text-token-accent text-[8px] font-bold shrink-0"
      style={{ "--token-accent": tokenAccentTriple(symbol) } as CSSProperties}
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

/** Secondary sm button per the component grammar — sentence case, never uppercase. */
const controlBtn =
  "inline-flex h-8 items-center rounded border border-border bg-secondary/50 px-3 text-[12px] font-semibold text-foreground transition-colors duration-150 hover:bg-secondary active:translate-y-px focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50";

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
    <div className="rounded border border-border bg-card px-4 py-3">
      <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
        <span className="terminal-title">
          ETH ⇄ Robinhood · {windowLabel} canonical orbit
        </span>
        <span
          className={`num text-[10px] font-semibold ${
            net >= 0 ? "text-positive-text" : "text-negative-text"
          }`}
        >
          Net {net >= 0 ? "+" : MINUS}
          {formatUsdCompactCents(Math.abs(net))}
        </span>
      </div>

      <div className="mb-2 flex items-center gap-3">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-positive" aria-hidden />
          <span className="num text-xs font-semibold text-positive-text">
            {formatUsdCompactCents(inUsd)}
          </span>
          <span className="num text-[9px] text-muted-foreground/60">
            in ({inCount})
          </span>
        </div>
        <div className="ml-auto flex min-w-0 items-center gap-1.5">
          <span className="num text-[9px] text-muted-foreground/60">
            out ({outCount})
          </span>
          <span className="num text-xs font-semibold text-negative-text">
            {formatUsdCompactCents(outUsd)}
          </span>
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-negative" aria-hidden />
        </div>
      </div>

      {/* Depth convention: in-flow positive over a negative track; snaps. */}
      <div className="relative h-2 overflow-hidden rounded bg-negative/25">
        <div
          className="absolute inset-y-0 left-0 bg-positive/60"
          style={{ width: `${inPct}%` }}
        />
      </div>
      <div className="mt-1 flex items-center justify-between">
        <span className="num text-[9px] text-positive-text/70">
          {inPct.toFixed(0)}% in
        </span>
        <span className="num text-[9px] text-muted-foreground/50">
          {inCount + outCount} bridges
        </span>
        <span className="num text-[9px] text-negative-text/70">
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

  // The query of the newest read. Switching the time window doesn't cancel the
  // read already out, so a slow reply for the previous window bails before
  // any write instead of landing after the new one.
  const latestQuery = useRef<string | null>(null);

  const fetchBridgeTxs = useCallback(async () => {
    const query = `/api/bridge-transactions?since=${since.since}&limit=500`;
    latestQuery.current = query;
    const stale = () => latestQuery.current !== query;
    try {
      const res = await fetch(query);
      if (stale()) return;
      if (!res.ok) {
        setError(`API ${res.status}`);
        return;
      }
      const data: BridgeTx[] = await res.json();
      if (stale()) return;
      if (!Array.isArray(data)) {
        setError("Unexpected response");
        return;
      }
      setError(null);
      bridgeTxLastFetchMs = Date.now();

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
      if (!stale()) setError("Failed to fetch bridge transactions");
    } finally {
      if (!stale()) setLoading(false);
    }
  }, [since.since]);

  useEffect(() => {
    setLoading(true);
    isFirstLoad.current = true;
    fetchBridgeTxs();
  }, [fetchBridgeTxs]);

  // Auto-refresh every 15s — pauses while the tab is hidden.
  usePoll(fetchBridgeTxs, { intervalMs: 15_000, immediate: false, enabled: autoRefresh });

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

  const statCards = [
    { label: "In", value: formatUsdCompactCents(stats.inUsd), sub: `${stats.inCount} txs`, tone: "text-positive-text" },
    { label: "Out", value: formatUsdCompactCents(stats.outUsd), sub: `${stats.outCount} txs`, tone: "text-negative-text" },
    {
      label: "Net",
      value: `${stats.net >= 0 ? "+" : MINUS}${formatUsdCompactCents(Math.abs(stats.net))}`,
      sub: since.label,
      tone: stats.net >= 0 ? "text-positive-text" : "text-negative-text",
    },
    { label: "Bridges", value: String(stats.total), sub: "transfers", tone: "text-foreground" },
    { label: "Tokens", value: String(stats.uniqueTokens), sub: "unique", tone: "text-foreground" },
    {
      label: "Largest",
      value: formatUsdCompactCents(stats.largest?.usdVolume),
      sub: stats.largest ? stats.largest.assetSymbol : EM_DASH,
      tone: "text-foreground",
    },
  ];

  return (
    <div className="space-y-4">

      {/* No page title: the app header's breadcrumb already says INTEL /
          BRIDGE MONITOR. The controls ride the description line — the copy
          here is long, so it wraps beside them rather than under them, and
          the whole row stacks below sm. */}
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
        <p className="min-w-0 text-[12px] text-muted-foreground">
          Live canonical Orbit bridge activity between Ethereum and Robinhood
          Chain — native ETH and any ERC-20 routed through L1/L2 gateways.
          Auto-refreshes every 15s.{" "}
          <Link
            href={BRIDGE_ETH_HREF}
            className="text-primary/80 underline-offset-2 hover:text-primary hover:underline"
          >
            Bridge ETH via Nest Swap
          </Link>{" "}
          (fast Across route — separate from the canonical Orbit rails below).
        </p>

        <div className="flex shrink-0 flex-wrap items-center gap-3">
        <WidgetDataAge
          getLastUpdated={getBridgeTxLastFetch}
          budgetMs={FEED_BUDGET_MS}
          label="bridge feed"
        />
        {!autoRefresh && (
          <span className="num text-[10px] text-muted-foreground" title="Auto-refresh is paused">
            paused
          </span>
        )}
        {/* Lookback window — control-level segmented control. */}
        <div
          className="inline-flex items-center rounded border border-border p-0.5"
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
                className={`num h-7 rounded px-2.5 text-[11px] font-semibold transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
                  active
                    ? "bg-secondary text-foreground"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {opt.label}
              </button>
            );
          })}
        </div>
        <button type="button" onClick={() => setAutoRefresh(!autoRefresh)} className={controlBtn}>
          {autoRefresh ? "Pause" : "Resume"}
        </button>
        <button type="button" onClick={fetchBridgeTxs} className={controlBtn}>
          Refresh
        </button>
        <Link
          href={BRIDGE_ETH_HREF}
          className="inline-flex h-8 items-center rounded border border-btn/50 bg-transparent px-3 text-[12px] font-semibold text-btn-ink transition-colors duration-150 hover:border-primary hover:bg-primary/10 hover:text-primary active:translate-y-px focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
        >
          Bridge ETH → RH
        </Link>
        </div>
      </div>

      {/* Stats strip — solid cards, terminal-title labels, mono values. */}
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
        {statCards.map((s) => (
          <div
            key={s.label}
            className="rounded border border-border bg-card px-3 py-2"
          >
            <div className="terminal-title mb-0.5">{s.label}</div>
            <div className={`num text-sm font-semibold ${s.tone}`}>
              {loading && txs.length === 0 ? (
                <span className="text-muted-foreground/50">{EM_DASH}</span>
              ) : (
                s.value
              )}
            </div>
            <div className="num text-[9px] text-muted-foreground/60">
              {s.sub}
            </div>
          </div>
        ))}
      </div>

      <BridgeFlowBar
        inUsd={stats.inUsd}
        outUsd={stats.outUsd}
        inCount={stats.inCount}
        outCount={stats.outCount}
        windowLabel={since.label}
      />

      {/* Token breakdown */}
      {tokenBreakdown.length > 0 && (
        <div className="rounded border border-border bg-card px-3 py-3">
          <div className="terminal-title mb-2">Token breakdown</div>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
            {tokenBreakdown.map((t) => {
              const total = t.inUsd + t.outUsd;
              const inPct = total > 0 ? (t.inUsd / total) * 100 : 50;
              return (
                <div
                  key={t.symbol}
                  className="rounded border border-border/60 bg-background/40 px-2.5 py-2"
                >
                  <div className="mb-1.5 flex items-center gap-1.5">
                    <TokenImg
                      symbol={t.symbol}
                      address={t.address}
                      l2={t.l2}
                    />
                    <span className="text-[11px] font-semibold">{t.symbol}</span>
                    <span className="num ml-auto text-[9px] text-muted-foreground/60">
                      {t.count} txs
                    </span>
                  </div>
                  <div className="relative mb-1 h-1 overflow-hidden rounded bg-negative/20">
                    <div
                      className="absolute inset-y-0 left-0 bg-positive/60"
                      style={{ width: `${inPct}%` }}
                    />
                  </div>
                  <div className="flex justify-between">
                    <span className="num text-[9px] text-positive-text/80">
                      {formatUsdCompactCents(t.inUsd)}
                    </span>
                    <span className="num text-[9px] text-negative-text/80">
                      {formatUsdCompactCents(t.outUsd)}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Filters — direction segmented control + grammar inputs. */}
      <div className="flex flex-wrap items-center gap-2">
        <div
          className="inline-flex items-center rounded border border-border p-0.5"
          role="group"
          aria-label="Filter by direction"
        >
          {(
            [
              { id: "all", label: "All" },
              { id: "in", label: "Bridge in" },
              { id: "out", label: "Bridge out" },
            ] as const
          ).map((f) => (
            <button
              key={f.id}
              type="button"
              aria-pressed={filter === f.id}
              onClick={() => setFilter(f.id)}
              className={`h-7 rounded px-3 text-[12px] font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
                filter === f.id
                  ? "bg-secondary text-foreground"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              {f.label}
            </button>
          ))}
        </div>
        <input
          type="text"
          value={tokenQuery}
          onChange={(e) => setTokenQuery(e.target.value)}
          placeholder="Filter token…"
          className="h-8 w-32 rounded border border-border bg-input px-2 text-[12px] text-foreground placeholder:text-muted-foreground focus:border-primary/60 focus:outline-none focus:ring-1 focus:ring-primary/30"
        />
        <input
          type="number"
          min={0}
          value={minUsd}
          onChange={(e) => setMinUsd(e.target.value)}
          placeholder="Min USD"
          className="num h-8 w-24 rounded border border-border bg-input px-2 text-[12px] text-foreground placeholder:text-muted-foreground focus:border-primary/60 focus:outline-none focus:ring-1 focus:ring-primary/30"
        />
        <span className="num ml-auto text-[9px] text-muted-foreground/60">
          showing {filtered.length}/{txs.length}
        </span>
      </div>

      {error && (
        <div className="rounded border border-destructive/60 bg-destructive/10 px-3 py-2 font-mono text-[11px] text-destructive">
          {error}
        </div>
      )}

      {/* Table — the Wave-1 organism grammar */}
      <div className="overflow-x-auto rounded border border-border bg-card">
        <table className="screener-table w-full text-[length:var(--table-fs)]">
          <thead>
            <tr className="border-b border-border">
              <th className="terminal-title h-8 px-2 text-left align-middle font-medium whitespace-nowrap">Age</th>
              <th className="terminal-title h-8 px-2 text-left align-middle font-medium whitespace-nowrap">Dir</th>
              <th className="terminal-title h-8 px-2 text-left align-middle font-medium whitespace-nowrap">Token</th>
              <th className="terminal-title h-8 px-2 text-right align-middle font-medium whitespace-nowrap">Amount</th>
              <th className="terminal-title h-8 px-2 text-right align-middle font-medium whitespace-nowrap">USD</th>
              <th className="terminal-title h-8 px-2 text-left align-middle font-medium whitespace-nowrap">From</th>
              <th className="terminal-title h-8 px-2 text-left align-middle font-medium whitespace-nowrap">To</th>
              <th className="terminal-title h-8 px-2 text-left align-middle font-medium whitespace-nowrap">Gateway</th>
              <th className="terminal-title h-8 px-2 text-left align-middle font-medium whitespace-nowrap">Tx</th>
            </tr>
          </thead>
          <tbody>
            {loading && txs.length === 0 && (
              // Geometry-only skeleton rows — no shimmer, no pulse.
              Array.from({ length: 8 }).map((_, i) => (
                <tr key={i} className="h-[var(--row-h)]">
                  <td colSpan={9} className="px-2 py-1">
                    <div className="skeleton h-4 rounded" />
                  </td>
                </tr>
              ))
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
                  className={`h-[var(--row-h)] ${flash ? "animate-trade-flash" : ""}`}
                >
                  <td className="num px-2 py-0 text-muted-foreground whitespace-nowrap">
                    {formatTimeAgo(tx.createdAt)}
                  </td>
                  <td className="px-2 py-0 whitespace-nowrap">
                    {/* Direction double-encoded: word + market chip tokens. */}
                    <span
                      className={`num rounded border px-1 py-px text-[9px] font-semibold ${
                        isIn
                          ? "bg-positive/[0.12] border-positive/[0.25] text-positive-text"
                          : "bg-negative/[0.12] border-negative/[0.25] text-negative-text"
                      }`}
                    >
                      {isIn ? "in" : "out"}
                    </span>
                  </td>
                  <td className="px-2 py-0 whitespace-nowrap">
                    <div className="flex items-center gap-1.5">
                      <TokenImg
                        symbol={tx.assetSymbol}
                        address={tx.assetAddress}
                        l2={tx.l2TokenAddress}
                      />
                      <span className="font-semibold">{tx.assetSymbol}</span>
                    </div>
                  </td>
                  <td className="num px-2 py-0 text-right font-medium whitespace-nowrap">
                    {formatQty(tx.amount)}
                  </td>
                  <td className="num px-2 py-0 text-right whitespace-nowrap">
                    {formatUsdCompactCents(tx.usdVolume)}
                    <SizeIcon usd={tx.usdVolume} />
                  </td>
                  <td className="px-2 py-0 whitespace-nowrap">
                    <span className="inline-flex items-center gap-0.5">
                      <a
                        href={
                          tx.observedOn === "l1"
                            ? `${ethExplorer}/address/${tx.from}`
                            : `${rhExplorer}/address/${tx.from}`
                        }
                        target="_blank"
                        rel="noopener noreferrer"
                        className="font-mono text-[10px] text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                        title={tx.from}
                      >
                        {shortAddr(tx.from)}
                      </a>
                      <CopyAckButton value={tx.from} label="Copy sender address" />
                    </span>
                  </td>
                  <td className="px-2 py-0 whitespace-nowrap">
                    <span className="inline-flex items-center gap-0.5">
                      <a
                        href={
                          tx.direction === "in"
                            ? `${rhExplorer}/address/${tx.to}`
                            : `${ethExplorer}/address/${tx.to}`
                        }
                        target="_blank"
                        rel="noopener noreferrer"
                        className="font-mono text-[10px] text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                        title={tx.to}
                      >
                        {shortAddr(tx.to)}
                      </a>
                      <CopyAckButton value={tx.to} label="Copy recipient address" />
                    </span>
                  </td>
                  <td className="px-2 py-0 text-[10px] text-muted-foreground whitespace-nowrap">
                    {gatewayLabel(tx.gateway)}
                    <span className="num ml-1 text-[9px] text-muted-foreground/50">
                      {tx.observedOn}
                    </span>
                  </td>
                  <td className="px-2 py-0 whitespace-nowrap">
                    <span className="inline-flex items-center gap-0.5">
                      <a
                        href={txExplorerUrl(tx)}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="font-mono text-[10px] text-primary/80 transition-colors hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                        title={tx.txHash}
                      >
                        {shortAddr(tx.txHash)}
                      </a>
                      <CopyAckButton value={tx.txHash} label="Copy transaction hash" />
                    </span>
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

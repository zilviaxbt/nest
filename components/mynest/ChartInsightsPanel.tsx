"use client";

import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { formatNumber } from "@/lib/utils";
import { formatUsd, shortenAddress } from "@/lib/maps/format";
import type { Trade } from "@/lib/types";

const explorerBase = process.env.NEXT_PUBLIC_EXPLORER_URL?.replace(/\/$/, "") || "";

type InsightTab = "overview" | "holders" | "whales" | "safety" | "links";

const BASE_TABS: { id: InsightTab; label: string }[] = [
  { id: "safety", label: "Safety" },
  { id: "links", label: "Links" },
  { id: "holders", label: "Holders" },
  { id: "whales", label: "Whales" },
];

interface HolderRow {
  address: string;
  balance: number;
  percentage: number | null;
  is_contract: boolean;
}

function toNum(v: string | number | null | undefined): number | null {
  if (v == null) return null;
  const n = typeof v === "string" ? parseFloat(v) : v;
  return Number.isFinite(n) ? n : null;
}

function timeAgo(dateStr: string): string {
  const then = new Date(dateStr).getTime();
  if (!Number.isFinite(then)) return "—";
  const s = Math.max(0, Math.floor((Date.now() - then) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}

function explorerAddr(address: string): string | null {
  return explorerBase ? `${explorerBase}/address/${encodeURIComponent(address)}` : null;
}

/**
 * Tabbed insights panel that fills the space under the market panel in the
 * chart widget's single view. Reuses the existing holders and trades APIs so
 * data stays in parity with the token pages.
 */
export function ChartInsightsPanel({
  tokenAddress,
  poolAddress,
  pairHash,
  symbol,
  tvlUsd,
  volume24hUsd,
  reversed = false,
  overview,
  fill = false,
}: {
  tokenAddress: string;
  poolAddress: string;
  pairHash?: string | null;
  symbol: string;
  tvlUsd?: number | null;
  volume24hUsd?: number | null;
  reversed?: boolean;
  /** Optional default "Overview" tab content (e.g. the market stats panel). */
  overview?: ReactNode;
  /** Grow to fill the parent's height (dashboard widget) rather than sizing to content. */
  fill?: boolean;
}) {
  const tabs = useMemo(
    () => (overview ? [{ id: "overview" as const, label: "Overview" }, ...BASE_TABS] : BASE_TABS),
    [overview]
  );
  const [tab, setTab] = useState<InsightTab>(overview ? "overview" : "holders");

  const [holders, setHolders] = useState<HolderRow[]>([]);
  const [holderCount, setHolderCount] = useState<number | null>(null);
  const [loadingHolders, setLoadingHolders] = useState(true);

  const [trades, setTrades] = useState<Trade[]>([]);
  const [loadingTrades, setLoadingTrades] = useState(false);
  const [tradesLoaded, setTradesLoaded] = useState(false);

  // Holders power the Holders, Distribution and Safety tabs — always load them.
  useEffect(() => {
    if (!tokenAddress) return;
    let cancelled = false;
    setLoadingHolders(true);
    fetch(`/api/token/${encodeURIComponent(tokenAddress)}/holders?limit=50`, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error("bad"))))
      .then((data: { holders?: HolderRow[]; holder_count?: number | null }) => {
        if (cancelled) return;
        setHolders(Array.isArray(data.holders) ? data.holders : []);
        setHolderCount(typeof data.holder_count === "number" ? data.holder_count : null);
      })
      .catch(() => {
        if (!cancelled) setHolders([]);
      })
      .finally(() => {
        if (!cancelled) setLoadingHolders(false);
      });
    return () => {
      cancelled = true;
    };
  }, [tokenAddress]);

  // Trades are only needed for the Whales tab — fetch lazily on first open.
  useEffect(() => {
    if (tab !== "whales" || tradesLoaded || !poolAddress) return;
    let cancelled = false;
    setLoadingTrades(true);
    fetch(`/api/pair/${poolAddress}/trades?limit=200`, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error("bad"))))
      .then((data: unknown) => {
        if (cancelled) return;
        setTrades(Array.isArray(data) ? (data as Trade[]) : []);
        setTradesLoaded(true);
      })
      .catch(() => {
        if (!cancelled) setTrades([]);
      })
      .finally(() => {
        if (!cancelled) setLoadingTrades(false);
      });
    return () => {
      cancelled = true;
    };
  }, [tab, tradesLoaded, poolAddress]);

  const top10Pct = useMemo(() => {
    const withPct = holders.filter((h) => h.percentage != null);
    if (withPct.length === 0) return null;
    return withPct.slice(0, 10).reduce((sum, h) => sum + (h.percentage ?? 0), 0);
  }, [holders]);

  const whales = useMemo(() => {
    const rows = trades
      .map((t) => {
        const rawAmt0 = toNum(t.swap_token_0_amt);
        const rawAmt1 = toNum(t.swap_token_1_amt);
        const baseAmt = reversed ? rawAmt1 : rawAmt0;
        const isBuy =
          t.tx_subtype === "buy" || t.tx_subtype === "sell"
            ? t.tx_subtype === "buy"
            : baseAmt != null && baseAmt > 0;
        const usd = toNum(t.usd_volume) ?? 0;
        const wallet = t.recipient ?? t.sender ?? t.creator ?? null;
        return { usd, isBuy, wallet, at: t.created_at, key: `${t.tx_number}-${t.op_index ?? 0}` };
      })
      .filter((r) => r.usd > 0)
      .sort((a, b) => b.usd - a.usd)
      .slice(0, 30);
    return rows;
  }, [trades, reversed]);

  return (
    <div
      className={`flex flex-col overflow-hidden rounded-xl border border-border/70 bg-card ${
        fill ? "min-h-0 flex-1" : ""
      }`}
    >
      {/* Tab row */}
      <div className="flex shrink-0 items-center gap-0.5 overflow-x-auto border-b border-border/50 px-1.5 py-1 scrollbar-none">
        {tabs.map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={() => setTab(t.id)}
            className={`shrink-0 rounded-lg px-2.5 py-1.5 text-[11px] font-semibold transition-colors ${
              tab === t.id
                ? "bg-muted text-foreground"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      <div
        className={
          fill
            ? "min-h-0 flex-1 overflow-y-auto"
            : tab === "overview"
              ? ""
              : "max-h-[420px] overflow-y-auto"
        }
      >
        {tab === "overview" ? (
          <div>{overview}</div>
        ) : tab === "holders" ? (
          <HoldersTab
            holders={holders}
            holderCount={holderCount}
            loading={loadingHolders}
            top10Pct={top10Pct}
            symbol={symbol}
          />
        ) : tab === "whales" ? (
          <WhalesTab whales={whales} loading={loadingTrades} />
        ) : tab === "safety" ? (
          <SafetyTab
            tvlUsd={tvlUsd ?? null}
            volume24hUsd={volume24hUsd ?? null}
            holderCount={holderCount}
            top10Pct={top10Pct}
            loading={loadingHolders}
          />
        ) : (
          <LinksTab tokenAddress={tokenAddress} pairHash={pairHash} symbol={symbol} />
        )}
      </div>
    </div>
  );
}

function ConcentrationBar({ top10Pct }: { top10Pct: number | null }) {
  if (top10Pct == null) return null;
  const pct = Math.min(100, top10Pct);
  const tone = pct <= 40 ? "bg-green-500" : pct <= 65 ? "bg-amber-500" : "bg-red-500";
  return (
    <div className="border-b border-border/40 px-3 py-2">
      <div className="mb-1 flex items-center justify-between text-[11px]">
        <span className="text-muted-foreground">Top 10 hold</span>
        <span className="font-semibold tabular-nums text-foreground">{pct.toFixed(1)}%</span>
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-muted/40">
        <div className={`h-full ${tone}`} style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

function HoldersTab({
  holders,
  holderCount,
  loading,
  top10Pct,
  symbol,
}: {
  holders: HolderRow[];
  holderCount: number | null;
  loading: boolean;
  top10Pct: number | null;
  symbol: string;
}) {
  if (loading) return <div className="m-3 h-40 animate-pulse rounded-lg bg-muted/20" />;
  if (holders.length === 0)
    return <p className="p-4 text-center text-xs text-muted-foreground">No holders found.</p>;
  return (
    <>
      <ConcentrationBar top10Pct={top10Pct} />
      {holderCount != null ? (
        <div className="border-b border-border/40 px-3 py-1.5 text-[11px] text-muted-foreground">
          {holderCount.toLocaleString()} holders · top {holders.length}
        </div>
      ) : null}
      <table className="w-full text-[11px]">
        <thead className="sticky top-0 bg-card">
          <tr className="border-b border-border/50 text-[9px] uppercase tracking-wider text-muted-foreground">
            <th className="px-3 py-1.5 text-left font-medium">#</th>
            <th className="px-3 py-1.5 text-left font-medium">Address</th>
            <th className="px-3 py-1.5 text-right font-medium">{symbol}</th>
            <th className="px-3 py-1.5 text-right font-medium">%</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border/30">
          {holders.map((h, i) => {
            const url = explorerAddr(h.address);
            return (
              <tr key={h.address} className="hover:bg-muted/30">
                <td className="px-3 py-1.5 tabular-nums text-muted-foreground">{i + 1}</td>
                <td className="px-3 py-1.5">
                  <span className="inline-flex items-center gap-1.5">
                    {url ? (
                      <a
                        href={url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="font-mono text-primary/80 hover:text-primary hover:underline"
                        title={h.address}
                      >
                        {shortenAddress(h.address)}
                      </a>
                    ) : (
                      <span className="font-mono text-foreground" title={h.address}>
                        {shortenAddress(h.address)}
                      </span>
                    )}
                    {h.is_contract ? (
                      <span className="rounded border border-border px-1 py-px text-[8px] uppercase tracking-wide text-muted-foreground">
                        C
                      </span>
                    ) : null}
                  </span>
                </td>
                <td className="whitespace-nowrap px-3 py-1.5 text-right tabular-nums text-foreground">
                  {formatNumber(h.balance)}
                </td>
                <td className="px-3 py-1.5 text-right tabular-nums text-foreground">
                  {h.percentage != null ? `${h.percentage.toFixed(2)}%` : "—"}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </>
  );
}

function WhalesTab({
  whales,
  loading,
}: {
  whales: { usd: number; isBuy: boolean; wallet: string | null; at: string; key: string }[];
  loading: boolean;
}) {
  if (loading) return <div className="m-3 h-40 animate-pulse rounded-lg bg-muted/20" />;
  if (whales.length === 0)
    return <p className="p-4 text-center text-xs text-muted-foreground">No recent trades.</p>;
  return (
    <>
      <div className="border-b border-border/40 px-3 py-1.5 text-[11px] text-muted-foreground">
        Largest recent trades (by USD)
      </div>
      <table className="w-full text-[11px]">
        <thead className="sticky top-0 bg-card">
          <tr className="border-b border-border/50 text-[9px] uppercase tracking-wider text-muted-foreground">
            <th className="px-3 py-1.5 text-left font-medium">Type</th>
            <th className="px-3 py-1.5 text-right font-medium">USD</th>
            <th className="px-3 py-1.5 text-left font-medium">Wallet</th>
            <th className="px-3 py-1.5 text-right font-medium">Age</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border/30">
          {whales.map((w) => {
            const url = w.wallet ? explorerAddr(w.wallet) : null;
            return (
              <tr key={w.key} className="hover:bg-muted/30">
                <td className="px-3 py-1.5">
                  <span className={`font-medium ${w.isBuy ? "text-green-400" : "text-red-400"}`}>
                    {w.isBuy ? "Buy" : "Sell"}
                  </span>
                </td>
                <td className="px-3 py-1.5 text-right tabular-nums font-semibold text-foreground">
                  {formatUsd(w.usd)}
                </td>
                <td className="px-3 py-1.5">
                  {w.wallet ? (
                    url ? (
                      <a
                        href={url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="font-mono text-primary/80 hover:text-primary hover:underline"
                      >
                        {shortenAddress(w.wallet)}
                      </a>
                    ) : (
                      <span className="font-mono text-foreground">{shortenAddress(w.wallet)}</span>
                    )
                  ) : (
                    "—"
                  )}
                </td>
                <td className="whitespace-nowrap px-3 py-1.5 text-right text-muted-foreground">
                  {w.at ? timeAgo(w.at) : "—"}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </>
  );
}

type SafetyTone = "good" | "warn" | "bad" | "unknown";

function SafetyRow({
  label,
  value,
  tone,
  note,
}: {
  label: string;
  value: string;
  tone: SafetyTone;
  note: string;
}) {
  const dot =
    tone === "good"
      ? "bg-green-500"
      : tone === "warn"
        ? "bg-amber-500"
        : tone === "bad"
          ? "bg-red-500"
          : "bg-muted-foreground/40";
  return (
    <div className="flex items-start gap-2.5 border-b border-border/30 px-3 py-2.5 last:border-b-0">
      <span className={`mt-1 h-2 w-2 shrink-0 rounded-full ${dot}`} />
      <div className="min-w-0 flex-1">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[12px] font-medium text-foreground">{label}</span>
          <span className="tabular-nums text-[12px] font-semibold text-foreground">{value}</span>
        </div>
        <p className="text-[10.5px] text-muted-foreground/70">{note}</p>
      </div>
    </div>
  );
}

function SafetyTab({
  tvlUsd,
  volume24hUsd,
  holderCount,
  top10Pct,
  loading,
}: {
  tvlUsd: number | null;
  volume24hUsd: number | null;
  holderCount: number | null;
  top10Pct: number | null;
  loading: boolean;
}) {
  const liq: SafetyTone =
    tvlUsd == null ? "unknown" : tvlUsd >= 25_000 ? "good" : tvlUsd >= 5_000 ? "warn" : "bad";
  const vol: SafetyTone =
    volume24hUsd == null ? "unknown" : volume24hUsd >= 25_000 ? "good" : volume24hUsd >= 2_000 ? "warn" : "bad";
  const hold: SafetyTone =
    holderCount == null ? "unknown" : holderCount >= 500 ? "good" : holderCount >= 100 ? "warn" : "bad";
  const conc: SafetyTone =
    top10Pct == null ? "unknown" : top10Pct <= 40 ? "good" : top10Pct <= 65 ? "warn" : "bad";

  return (
    <div>
      <p className="border-b border-border/40 px-3 py-2 text-[10.5px] text-muted-foreground/80">
        Heuristic risk signals derived from on-chain data. Not financial advice — always DYOR.
      </p>
      <SafetyRow
        label="Liquidity"
        value={tvlUsd != null ? formatUsd(tvlUsd) : "—"}
        tone={liq}
        note={liq === "good" ? "Deep enough to trade" : liq === "warn" ? "Thin liquidity — higher slippage" : liq === "bad" ? "Very low liquidity — risky" : "Unknown"}
      />
      <SafetyRow
        label="24h Volume"
        value={volume24hUsd != null ? formatUsd(volume24hUsd) : "—"}
        tone={vol}
        note={vol === "good" ? "Actively traded" : vol === "warn" ? "Light volume" : vol === "bad" ? "Barely trading" : "Unknown"}
      />
      <SafetyRow
        label="Holders"
        value={holderCount != null ? holderCount.toLocaleString() : "—"}
        tone={hold}
        note={hold === "good" ? "Broadly distributed" : hold === "warn" ? "Modest holder base" : hold === "bad" ? "Few holders" : "Loading"}
      />
      <SafetyRow
        label="Top 10 concentration"
        value={top10Pct != null ? `${top10Pct.toFixed(1)}%` : "—"}
        tone={conc}
        note={conc === "good" ? "Low whale concentration" : conc === "warn" ? "Somewhat concentrated" : conc === "bad" ? "Highly concentrated — dump risk" : "Loading"}
      />
      {loading ? <div className="m-3 h-4 animate-pulse rounded bg-muted/20" /> : null}
    </div>
  );
}

function CopyRow({ label, value, href }: { label: string; value: string; href: string | null }) {
  const [copied, setCopied] = useState(false);
  const copy = useCallback(() => {
    navigator.clipboard.writeText(value).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    });
  }, [value]);
  return (
    <div className="flex items-center justify-between gap-2 border-b border-border/30 px-3 py-2.5 last:border-b-0">
      <div className="min-w-0">
        <div className="text-[10px] uppercase tracking-wide text-muted-foreground/70">{label}</div>
        {href ? (
          <a
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            className="font-mono text-[12px] text-primary/80 hover:text-primary hover:underline"
            title={value}
          >
            {shortenAddress(value, 8, 6)}
          </a>
        ) : (
          <span className="font-mono text-[12px] text-foreground" title={value}>
            {shortenAddress(value, 8, 6)}
          </span>
        )}
      </div>
      <button
        type="button"
        onClick={copy}
        className="shrink-0 rounded-md border border-border px-2 py-1 text-[10px] font-medium text-muted-foreground transition-colors hover:border-primary/40 hover:text-primary"
      >
        {copied ? "Copied" : "Copy"}
      </button>
    </div>
  );
}

function LinksTab({
  tokenAddress,
  pairHash,
  symbol,
}: {
  tokenAddress: string;
  pairHash?: string | null;
  symbol: string;
}) {
  return (
    <div>
      <CopyRow label={`${symbol} contract`} value={tokenAddress} href={explorerAddr(tokenAddress)} />
      {pairHash ? (
        <CopyRow label="Pair contract" value={pairHash} href={explorerAddr(pairHash)} />
      ) : null}
      <div className="flex flex-wrap gap-2 px-3 py-3">
        <a
          href={`https://twitter.com/search?q=${encodeURIComponent(tokenAddress)}`}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1.5 rounded-full border border-border bg-muted/40 px-3 py-1.5 text-[11px] font-medium text-foreground transition-colors hover:border-primary/40 hover:text-primary"
        >
          Search on X
        </a>
        {explorerBase ? (
          <a
            href={explorerAddr(tokenAddress) ?? "#"}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 rounded-full border border-border bg-muted/40 px-3 py-1.5 text-[11px] font-medium text-foreground transition-colors hover:border-primary/40 hover:text-primary"
          >
            Explorer ↗
          </a>
        ) : null}
      </div>
      <p className="px-3 pb-3 text-[10.5px] text-muted-foreground/60">
        Project socials aren&apos;t indexed on-chain — use Search on X to find the community.
      </p>
    </div>
  );
}

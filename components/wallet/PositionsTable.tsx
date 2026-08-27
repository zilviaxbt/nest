"use client";

import { Fragment, useMemo, useState, type CSSProperties } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { EM_DASH, formatSignedAmount, formatUsdCompactMicro, tokenAccentTriple, tokenAvatarLetter } from "@/lib/format";
import { formatDelta } from "@/lib/market-format";
import { Sparkline } from "@/components/defi/Sparkline";
import type { DashboardPosition } from "@/lib/portfolio/dashboard";
import type { BreakdownRow } from "./useNestfolio";

type SortKey = "value" | "realized" | "unrealized" | "gain" | "change";

const DUST_USD = 5;

function pnlCell(v: number | null): { text: string; cls: string } {
  if (v === null) return { text: EM_DASH, cls: "text-muted-foreground/40" };
  if (Math.abs(v) < 0.005) return { text: "$0.00", cls: "text-muted-foreground/60" };
  return {
    text: `${v > 0 ? "+" : "−"}${formatUsdCompactMicro(Math.abs(v))}`,
    cls: v > 0 ? "text-positive" : "text-negative",
  };
}

function Avatar({ symbol, image }: { symbol: string; image: string | null }) {
  if (image) {
    // eslint-disable-next-line @next/next/no-img-element
    return <img src={image} alt={symbol} width={24} height={24} className="rounded-full shrink-0" />;
  }
  return (
    <span
      className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[9px] font-bold"
      style={
        {
          "--token-accent": tokenAccentTriple(symbol),
          backgroundColor: "hsl(var(--token-accent) / 0.18)",
          color: "hsl(var(--token-accent))",
        } as CSSProperties
      }
    >
      {tokenAvatarLetter(symbol)}
    </span>
  );
}

function SortHeader({
  label,
  k,
  sort,
  onSort,
  className = "",
}: {
  label: string;
  k: SortKey;
  sort: { key: SortKey; desc: boolean };
  onSort: (k: SortKey) => void;
  className?: string;
}) {
  const active = sort.key === k;
  return (
    <th className={`terminal-title h-8 px-4 text-right align-middle font-medium whitespace-nowrap ${className}`}>
      <button
        type="button"
        onClick={() => onSort(k)}
        className={`inline-flex items-center gap-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 rounded ${
          active ? "text-foreground" : "hover:text-foreground"
        }`}
      >
        {label}
        <span className="text-[8px]" aria-hidden>
          {active ? (sort.desc ? "▼" : "▲") : ""}
        </span>
      </button>
    </th>
  );
}

/**
 * Token positions on leaderboard-grade numbers: realized + unrealized ride
 * straight off the trader_pnl breakdown (the SAME rows the Top Traders
 * drill-down shows), value/qty off the wallet's balances. Row expand opens
 * the engine's own accounting for that token plus the trade Replay link.
 * Tables sit on SOLID card (docs/AURORA.md D1).
 */
export function PositionsTable({
  address,
  positions,
  breakdownByToken,
}: {
  address: string;
  positions: DashboardPosition[];
  breakdownByToken: Map<string, BreakdownRow>;
}) {
  const router = useRouter();
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({ key: "value", desc: true });
  const [showDust, setShowDust] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);

  const onSort = (k: SortKey) =>
    setSort((s) => (s.key === k ? { key: k, desc: !s.desc } : { key: k, desc: true }));

  const rows = useMemo(() => {
    const filtered = showDust
      ? positions
      : positions.filter((p) => p.valueUsd == null || p.valueUsd >= DUST_USD);
    const val = (p: DashboardPosition): number => {
      switch (sort.key) {
        case "value":
          return p.valueUsd ?? -Infinity;
        case "realized":
          return p.realizedPnl ?? -Infinity;
        case "unrealized":
          return p.unrealizedPnl ?? -Infinity;
        case "gain":
          return p.gainPct ?? -Infinity;
        case "change":
          return p.change24h ?? -Infinity;
      }
    };
    return [...filtered].sort((a, b) => (sort.desc ? val(b) - val(a) : val(a) - val(b)));
  }, [positions, sort, showDust]);

  const dustCount = positions.length - positions.filter((p) => p.valueUsd == null || p.valueUsd >= DUST_USD).length;
  const hasStale = positions.some((p) => p.stale);

  return (
    <div className="rounded-lg border border-border bg-card overflow-hidden">
      <div className="px-4 py-3 border-b border-border/60 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5 min-w-0">
          <h2 className="terminal-title">Token positions</h2>
          <span className="num text-[10px] text-muted-foreground/60">{rows.length}</span>
        </div>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <span className="text-[10px] text-muted-foreground/45">
            PnL by the leaderboard engine — matches your Top Traders row exactly
          </span>
          <button
            type="button"
            role="switch"
            aria-checked={showDust}
            onClick={() => setShowDust((v) => !v)}
            className="flex items-center gap-2 cursor-pointer select-none group focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 rounded"
          >
            <span
              className={`relative h-4 w-7 shrink-0 rounded-full transition-colors ${
                showDust ? "bg-primary" : "bg-muted group-hover:bg-muted/80"
              }`}
            >
              <span
                className={`absolute top-0.5 left-0.5 h-3 w-3 rounded-full transition-transform ${
                  showDust ? "translate-x-3 bg-primary-foreground" : "translate-x-0 bg-foreground/80"
                }`}
              />
            </span>
            <span className="text-[10px] text-muted-foreground/55 group-hover:text-muted-foreground/75 transition-colors">
              Show under ${DUST_USD}
              {dustCount > 0 && !showDust ? <span className="text-muted-foreground/35"> ({dustCount})</span> : null}
            </span>
          </button>
        </div>
      </div>
      {hasStale ? (
        <p className="px-4 py-2 text-[10px] text-muted-foreground/60 border-b border-border/60">
          ◦ marks positions where an out-of-order swap was refused — those rows understate.
        </p>
      ) : null}
      <div className="overflow-x-auto">
        <table className="screener-table w-full text-[length:var(--table-fs)]">
          <thead>
            <tr>
              <th className="terminal-title h-8 px-4 text-left align-middle font-medium whitespace-nowrap">Token</th>
              <SortHeader label="Value" k="value" sort={sort} onSort={onSort} />
              <th className="terminal-title h-8 px-4 text-right align-middle font-medium whitespace-nowrap hidden md:table-cell">
                Qty
              </th>
              <th className="terminal-title h-8 px-4 text-right align-middle font-medium whitespace-nowrap hidden sm:table-cell">
                Price
              </th>
              <SortHeader label="24h" k="change" sort={sort} onSort={onSort} className="hidden sm:table-cell" />
              <SortHeader label="Realized" k="realized" sort={sort} onSort={onSort} />
              <SortHeader label="Unrealized" k="unrealized" sort={sort} onSort={onSort} />
              <SortHeader label="Gain" k="gain" sort={sort} onSort={onSort} className="hidden md:table-cell" />
              <th className="terminal-title h-8 px-4 text-right align-middle font-medium whitespace-nowrap hidden lg:table-cell">
                7d
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((p) => {
              const b = breakdownByToken.get(p.token);
              const isOpen = expanded === p.token;
              const realized = pnlCell(p.realizedPnl);
              const unrealized = pnlCell(p.unrealizedPnl);
              const gainPct = p.gainPct != null ? p.gainPct * 100 : null;
              return (
                <Fragment key={p.token}>
                  <tr
                    role="button"
                    tabIndex={0}
                    aria-expanded={isOpen}
                    onClick={() => setExpanded(isOpen ? null : p.token)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        setExpanded(isOpen ? null : p.token);
                      }
                    }}
                    className="h-[var(--row-h)] cursor-pointer group focus-visible:outline-none"
                  >
                    <td className="px-4 py-1">
                      <div className="flex items-center gap-2 min-w-0">
                        <Avatar symbol={p.symbol} image={p.image} />
                        <div className="min-w-0">
                          <span className="pair-label font-semibold text-foreground text-[11px]">
                            {p.symbol}
                            {p.stale ? (
                              <span className="text-muted-foreground/50" title="An out-of-order swap was refused; this row understates.">
                                {" "}◦
                              </span>
                            ) : null}
                          </span>
                          {b && b.tradeCount > 0 ? (
                            <div className="num text-[9px] text-muted-foreground/50">
                              {b.tradeCount} trade{b.tradeCount !== 1 ? "s" : ""}
                              {p.avgCostUsd != null ? ` · avg ${formatUsdCompactMicro(p.avgCostUsd)}` : ""}
                            </div>
                          ) : null}
                        </div>
                      </div>
                    </td>
                    <td className="num px-4 py-1 text-right font-medium text-foreground">
                      {p.valueUsd != null ? formatUsdCompactMicro(p.valueUsd) : EM_DASH}
                    </td>
                    <td className="num px-4 py-1 text-right text-foreground/80 hidden md:table-cell">
                      {formatSignedAmount(p.qty)}
                      {p.engineOnly ? (
                        <span className="text-[9px] text-muted-foreground/50" title="From the PnL engine — this token is beyond the balance list's cap.">
                          {" "}†
                        </span>
                      ) : null}
                    </td>
                    <td className="num px-4 py-1 text-right text-muted-foreground hidden sm:table-cell">
                      {p.priceUsd != null ? formatUsdCompactMicro(p.priceUsd) : EM_DASH}
                    </td>
                    <td
                      className={`num px-4 py-1 text-right hidden sm:table-cell ${
                        p.change24h == null
                          ? "text-muted-foreground/40"
                          : p.change24h >= 0
                            ? "text-positive"
                            : "text-negative"
                      }`}
                    >
                      {p.change24h != null ? formatDelta(p.change24h * 100) : EM_DASH}
                    </td>
                    <td className={`num px-4 py-1 text-right font-semibold ${realized.cls}`}>{realized.text}</td>
                    <td className={`num px-4 py-1 text-right font-semibold ${unrealized.cls}`}>{unrealized.text}</td>
                    <td
                      className={`num px-4 py-1 text-right hidden md:table-cell ${
                        gainPct == null
                          ? "text-muted-foreground/40"
                          : gainPct >= 1000
                            ? "text-gold"
                            : gainPct >= 0
                              ? "text-positive"
                              : "text-negative"
                      }`}
                    >
                      {gainPct != null ? formatDelta(gainPct) : EM_DASH}
                    </td>
                    <td className="px-4 py-1 text-right hidden lg:table-cell">
                      <div className="inline-block align-middle">
                        <Sparkline poolId={b?.primaryPool ?? null} positive={p.change24h != null ? p.change24h >= 0 : null} width={72} height={24} />
                      </div>
                    </td>
                  </tr>
                  {isOpen ? (
                    <tr className="bg-muted/20">
                      <td colSpan={9} className="px-4 py-3">
                        <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
                          {b ? (
                            <>
                              <div>
                                <div className="terminal-title text-[9px]">Bought</div>
                                <div className="num text-[11px] text-foreground/85">
                                  {formatUsdCompactMicro(b.boughtUsd)}
                                </div>
                              </div>
                              <div>
                                <div className="terminal-title text-[9px]">Sold</div>
                                <div className="num text-[11px] text-foreground/85">
                                  {formatUsdCompactMicro(b.soldUsd)}
                                </div>
                              </div>
                              <div>
                                <div className="terminal-title text-[9px]">Trades scored</div>
                                <div className="num text-[11px] text-foreground/85">
                                  {b.pricedTradeCount} of {b.tradeCount}
                                </div>
                              </div>
                            </>
                          ) : (
                            <p className="text-[11px] text-muted-foreground/55">
                              No DEX trades seen for this token — balance only.
                            </p>
                          )}
                          <div className="ml-auto flex items-center gap-2">
                            {b && b.tradeCount > 0 ? (
                              <Link
                                href={`/trader/${address.toLowerCase()}/replay/${p.token}`}
                                onClick={(e) => e.stopPropagation()}
                                className="inline-flex h-7 items-center rounded border border-btn/50 px-2.5 text-[11px] font-semibold text-btn-ink transition-colors duration-150 hover:border-primary hover:bg-primary/10 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                              >
                                Replay trades
                              </Link>
                            ) : null}
                            {/^0x[a-f0-9]{40}$/.test(p.token) ? (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  router.push(`/token/${p.token}`);
                                }}
                                className="inline-flex h-7 items-center rounded border border-btn/50 px-2.5 text-[11px] font-semibold text-btn-ink transition-colors duration-150 hover:border-primary hover:bg-primary/10 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                              >
                                Open chart
                              </button>
                            ) : null}
                          </div>
                        </div>
                      </td>
                    </tr>
                  ) : null}
                </Fragment>
              );
            })}
            {rows.length === 0 ? (
              <tr>
                <td colSpan={9} className="px-4 py-8 text-center text-[11px] text-muted-foreground/50">
                  {dustCount > 0 ? (
                    <>
                      All positions are under ${DUST_USD}.{" "}
                      <button
                        type="button"
                        onClick={() => setShowDust(true)}
                        className="text-primary underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 rounded"
                      >
                        Show them
                      </button>
                    </>
                  ) : (
                    "No token positions to display"
                  )}
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>
    </div>
  );
}

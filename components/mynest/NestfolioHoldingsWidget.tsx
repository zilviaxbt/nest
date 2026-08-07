"use client";

import Link from "next/link";
import { useCallback, useMemo, useState } from "react";
import { formatUsdPrice } from "@/lib/format";
import { useWallet } from "@/lib/wallet/context";
import {
  useWalletBalances,
  getWalletBalancesLastFetch,
} from "@/lib/swap/hooks/useWalletBalances";
import { formatBalanceDisplay, formatUsd } from "@/lib/swap/widget-logic";
import { WalletConnectModal } from "@/components/wallet/WalletConnectModal";
import { WidgetFrame } from "./WidgetFrame";

/** Allocation series ride the themeable chart ramp (--chart-1…6) — series
 * colors are never semantic (docs/AURORA.md → Data-viz rules). */
const ALLOC_COLORS = [
  "hsl(var(--chart-1))",
  "hsl(var(--chart-2))",
  "hsl(var(--chart-3))",
  "hsl(var(--chart-4))",
  "hsl(var(--chart-5))",
  "hsl(var(--chart-6))",
];

/** The residual "Other" slice is furniture, not a series. */
const OTHER_COLOR = "hsl(var(--muted-foreground) / 0.45)";

/** Balances land on mount and manual refresh (60s client cache) — past five
 * minutes the tick prompts the Refresh control beside it. */
const BALANCES_FRESH_BUDGET_MS = 5 * 60_000;

/**
 * Compact Nestfolio holdings widget for My Nest. Mirrors Nestfolio data
 * (balances + USD), with portfolio allocation and per-token
 * price/balance/value/%. WidgetFrame v2 chrome: data-age tick on the real
 * balances feed, refresh + open in the actions cluster, maximize.
 */
export function NestfolioHoldingsWidget() {
  const { address, isConnected } = useWallet();
  const { holdings, loading, refresh } = useWalletBalances(address);
  const [walletModalOpen, setWalletModalOpen] = useState(false);

  const getLastUpdated = useCallback(
    () => getWalletBalancesLastFetch(address),
    [address]
  );

  const totalUsd = useMemo(
    () => holdings.reduce((sum, h) => sum + (h.valueUsd ?? 0), 0),
    [holdings]
  );

  const rows = useMemo(() => {
    return holdings.map((h, i) => {
      const pct = totalUsd > 0 && h.valueUsd ? (h.valueUsd / totalUsd) * 100 : 0;
      return { ...h, pct, color: ALLOC_COLORS[i % ALLOC_COLORS.length] };
    });
  }, [holdings, totalUsd]);

  const allocation = useMemo(() => {
    const top = rows.filter((r) => r.pct > 0).slice(0, 6);
    const restPct = rows.slice(6).reduce((s, r) => s + r.pct, 0);
    if (restPct > 0.05) {
      return [
        ...top,
        {
          assetId: "__other__",
          symbol: "Other",
          balance: 0,
          pct: restPct,
          color: OTHER_COLOR,
          valueUsd: (restPct / 100) * totalUsd,
        },
      ];
    }
    return top;
  }, [rows, totalUsd]);

  return (
    <WidgetFrame
      title="Nestfolio — Holdings"
      flush
      feed={
        isConnected && address
          ? {
              getLastUpdated,
              budgetMs: BALANCES_FRESH_BUDGET_MS,
              label: "balances feed",
            }
          : undefined
      }
      actions={
        <>
          {isConnected && holdings.length > 0 ? (
            <span
              className="num rounded-sm bg-muted/60 px-1.5 py-0.5 text-[10px] text-muted-foreground"
              title={`${holdings.length} holdings`}
            >
              {holdings.length}
            </span>
          ) : null}
          {isConnected && totalUsd > 0 ? (
            <span className="num text-[11px] font-bold text-foreground">
              {formatUsd(totalUsd)}
            </span>
          ) : null}
          {isConnected ? (
            <button
              type="button"
              onClick={() => refresh()}
              className="rgl-no-drag rounded-sm px-1 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors duration-150 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
              title="Refresh balances"
            >
              Refresh
            </button>
          ) : null}
          <Link
            href="/wallet"
            className="rgl-no-drag rounded-sm px-1 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors duration-150 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            Open →
          </Link>
        </>
      }
    >
      <div className="flex h-full min-h-0 flex-col overflow-hidden px-2.5 pb-2 pt-2 sm:px-3">
        {!isConnected ? (
          <div className="flex h-full flex-col items-center justify-center gap-2.5 text-center">
            <p className="max-w-[220px] text-[12px] text-muted-foreground">
              Connect a wallet to see your Nestfolio holdings on Robinhood Chain.
            </p>
            <button
              type="button"
              onClick={() => setWalletModalOpen(true)}
              className="inline-flex h-8 items-center rounded border border-btn/50 bg-transparent px-3 text-[12px] font-semibold text-btn-ink transition-colors duration-150 hover:border-primary hover:bg-primary/10 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-2 focus-visible:ring-offset-background active:translate-y-px"
            >
              Connect Wallet
            </button>
            <WalletConnectModal open={walletModalOpen} onClose={() => setWalletModalOpen(false)} />
          </div>
        ) : loading && holdings.length === 0 ? (
          <div className="space-y-2 px-1 py-1">
            {[0, 1, 2, 3].map((i) => (
              <div key={i} className="flex items-center gap-2.5 py-1.5">
                <div className="skeleton h-8 w-8 rounded-full" />
                <div className="flex-1 space-y-1.5">
                  <div className="skeleton h-3 w-20 rounded" />
                  <div className="skeleton h-2 w-28 rounded" />
                </div>
                <div className="skeleton h-3 w-14 rounded" />
              </div>
            ))}
          </div>
        ) : holdings.length === 0 ? (
          <div className="flex h-full items-center justify-center">
            <p className="text-center text-[12px] text-muted-foreground">
              No token holdings on Robinhood Chain.
            </p>
          </div>
        ) : (
          <div className="flex h-full min-h-0 flex-col gap-2">
            {allocation.length > 0 && totalUsd > 0 ? (
              <div className="shrink-0 px-1">
                <div className="flex h-1.5 overflow-hidden rounded-full bg-foreground/[0.05]">
                  {allocation.map((seg) => (
                    <div
                      key={seg.assetId}
                      className="h-full first:rounded-l-full last:rounded-r-full"
                      style={{
                        width: `${Math.max(seg.pct, 0.4)}%`,
                        backgroundColor: seg.color,
                      }}
                      title={`${seg.symbol} ${seg.pct.toFixed(1)}%`}
                    />
                  ))}
                </div>
                <div className="mt-1.5 flex flex-wrap gap-x-2.5 gap-y-0.5">
                  {allocation.slice(0, 4).map((seg) => (
                    <span
                      key={seg.assetId}
                      className="inline-flex items-center gap-1 text-[10px] text-muted-foreground"
                    >
                      <span
                        className="h-1.5 w-1.5 rounded-full"
                        style={{ backgroundColor: seg.color }}
                      />
                      {seg.symbol}
                      <span className="num text-muted-foreground/60">
                        {seg.pct.toFixed(0)}%
                      </span>
                    </span>
                  ))}
                </div>
              </div>
            ) : null}

            <div className="min-h-0 flex-1 overflow-y-auto">
              <div className="terminal-title sticky top-0 z-10 grid grid-cols-[minmax(0,1.4fr)_0.9fr_0.9fr_0.55fr] gap-1 border-b border-border/40 bg-card px-1.5 pb-1 pt-0.5">
                <span>Token</span>
                <span className="text-right">Balance</span>
                <span className="text-right">Value</span>
                <span className="text-right">%</span>
              </div>
              <ul className="space-y-0.5 pt-0.5">
                {rows.map((h) => {
                  const usd = formatUsd(h.valueUsd);
                  const href =
                    h.assetId.toLowerCase() === "native"
                      ? "/wallet"
                      : `/token/${encodeURIComponent(h.assetId)}`;
                  return (
                    <li key={h.assetId}>
                      <Link
                        href={href}
                        className="grid grid-cols-[minmax(0,1.4fr)_0.9fr_0.9fr_0.55fr] items-center gap-1 rounded px-1.5 py-1.5 transition-colors duration-150 hover:bg-muted/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <span className="relative shrink-0">
                            {h.image ? (
                              // eslint-disable-next-line @next/next/no-img-element
                              <img
                                src={h.image}
                                alt={h.symbol}
                                width={28}
                                height={28}
                                className="rounded-full"
                              />
                            ) : (
                              <span className="flex h-7 w-7 items-center justify-center rounded-full bg-muted text-[9px] font-bold text-muted-foreground">
                                {h.symbol.slice(0, 2)}
                              </span>
                            )}
                            <span
                              className="absolute -bottom-0.5 -right-0.5 h-2 w-2 rounded-full ring-2 ring-card"
                              style={{ backgroundColor: h.color }}
                            />
                          </span>
                          <span className="min-w-0">
                            <span className="block truncate text-[12px] font-semibold text-foreground">
                              {h.symbol}
                            </span>
                            <span className="num block truncate text-[10px] text-muted-foreground/70">
                              {formatUsdPrice(h.priceUsd)}
                            </span>
                          </span>
                        </span>
                        <span className="num truncate text-right text-[11px] text-foreground/85">
                          {formatBalanceDisplay(h.balance)}
                        </span>
                        <span className="num truncate text-right text-[12px] font-medium text-foreground">
                          {usd ?? "—"}
                        </span>
                        <span className="num text-right text-[11px] text-muted-foreground">
                          {h.pct > 0 ? `${h.pct.toFixed(1)}%` : "—"}
                        </span>
                      </Link>
                      {h.pct > 0 ? (
                        <div className="mx-1.5 mb-0.5 h-0.5 overflow-hidden rounded-full bg-foreground/[0.05]">
                          <div
                            className="h-full rounded-full"
                            style={{
                              width: `${Math.min(100, h.pct)}%`,
                              backgroundColor: h.color,
                              opacity: 0.7,
                            }}
                          />
                        </div>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            </div>
          </div>
        )}
      </div>
    </WidgetFrame>
  );
}

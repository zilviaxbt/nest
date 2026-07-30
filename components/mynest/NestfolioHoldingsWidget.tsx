"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { useWallet } from "@/lib/wallet/context";
import { useWalletBalances } from "@/lib/swap/hooks/useWalletBalances";
import { formatBalanceDisplay, formatUsd } from "@/lib/swap/widget-logic";
import { WalletConnectModal } from "@/components/wallet/WalletConnectModal";

const ALLOC_COLORS = [
  "hsl(45 93% 47%)",
  "hsl(160 70% 40%)",
  "hsl(210 80% 55%)",
  "hsl(280 55% 58%)",
  "hsl(15 80% 55%)",
  "hsl(190 60% 45%)",
  "hsl(330 65% 55%)",
  "hsl(90 50% 42%)",
];

function formatTokenPrice(n: number | undefined): string {
  if (n === undefined || !Number.isFinite(n) || n <= 0) return "—";
  if (n >= 1000) return `$${n.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
  if (n >= 1) return `$${n.toFixed(2)}`;
  if (n >= 0.01) return `$${n.toFixed(4)}`;
  if (n >= 0.0001) return `$${n.toFixed(6)}`;
  return `$${n.toFixed(8)}`;
}

/**
 * Compact Nestfolio holdings widget for My Nest. Mirrors Nestfolio data
 * (balances + USD), with portfolio allocation and per-token
 * price/balance/value/%. Fills its grid cell; sizing is owned by the grid.
 */
export function NestfolioHoldingsWidget() {
  const { address, isConnected } = useWallet();
  const { holdings, loading, refresh } = useWalletBalances(address);
  const [walletModalOpen, setWalletModalOpen] = useState(false);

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
          color: "hsl(0 0% 35%)",
          valueUsd: (restPct / 100) * totalUsd,
        },
      ];
    }
    return top;
  }, [rows, totalUsd]);

  return (
    <section
      className="relative flex h-full w-full flex-col overflow-hidden rounded-[26px] border border-border/70 bg-card shadow-xl"
    >
      <div className="flex shrink-0 items-start justify-between gap-2 border-b border-border/50 px-3.5 pb-2.5 pt-3.5 sm:px-4">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h2 className="text-sm font-semibold text-foreground">Nestfolio</h2>
            {isConnected && holdings.length > 0 ? (
              <span className="rounded-full bg-muted/60 px-1.5 py-0.5 text-[10px] tabular-nums text-muted-foreground">
                {holdings.length} token{holdings.length === 1 ? "" : "s"}
              </span>
            ) : null}
          </div>
          <p className="text-[11px] text-muted-foreground/70">Your holdings</p>
        </div>
        <div className="flex shrink-0 flex-col items-end gap-1">
          {isConnected && totalUsd > 0 ? (
            <span className="text-base font-bold tabular-nums leading-none text-foreground">
              {formatUsd(totalUsd)}
            </span>
          ) : null}
          <div className="flex items-center gap-2">
            {isConnected ? (
              <button
                type="button"
                onClick={() => refresh()}
                className="text-[11px] text-muted-foreground/70 transition-colors hover:text-foreground"
                title="Refresh balances"
              >
                Refresh
              </button>
            ) : null}
            <Link
              href="/wallet"
              className="text-[11px] font-medium text-primary hover:text-primary/80"
            >
              Open →
            </Link>
          </div>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-hidden px-2.5 pb-2 pt-2 sm:px-3">
        {!isConnected ? (
          <div className="flex h-full flex-col items-center justify-center gap-2.5 text-center">
            <p className="max-w-[220px] text-[12px] text-muted-foreground">
              Connect a wallet to see your Nestfolio holdings on Robinhood Chain.
            </p>
            <button
              type="button"
              onClick={() => setWalletModalOpen(true)}
              className="rounded-full bg-primary px-4 py-1.5 text-[12px] font-semibold text-primary-foreground hover:bg-primary/90"
            >
              Connect Wallet
            </button>
            <WalletConnectModal open={walletModalOpen} onClose={() => setWalletModalOpen(false)} />
          </div>
        ) : loading && holdings.length === 0 ? (
          <div className="space-y-2 px-1 py-1">
            {[0, 1, 2, 3].map((i) => (
              <div key={i} className="flex items-center gap-2.5 py-1.5">
                <div className="h-8 w-8 animate-pulse rounded-full bg-muted" />
                <div className="flex-1 space-y-1.5">
                  <div className="h-3 w-20 animate-pulse rounded bg-muted" />
                  <div className="h-2 w-28 animate-pulse rounded bg-muted/70" />
                </div>
                <div className="h-3 w-14 animate-pulse rounded bg-muted" />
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
                <div className="flex h-1.5 overflow-hidden rounded-full bg-white/[0.04]">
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
                      <span className="tabular-nums text-muted-foreground/60">
                        {seg.pct.toFixed(0)}%
                      </span>
                    </span>
                  ))}
                </div>
              </div>
            ) : null}

            <div className="min-h-0 flex-1 overflow-y-auto">
              <div className="sticky top-0 z-10 grid grid-cols-[minmax(0,1.4fr)_0.9fr_0.9fr_0.55fr] gap-1 border-b border-border/40 bg-card px-1.5 pb-1 text-[9px] font-medium uppercase tracking-wider text-muted-foreground/70">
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
                        className="grid grid-cols-[minmax(0,1.4fr)_0.9fr_0.9fr_0.55fr] items-center gap-1 rounded-xl px-1.5 py-1.5 transition-colors hover:bg-muted/70"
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
                              <span className="flex h-7 w-7 items-center justify-center rounded-full bg-white/10 text-[9px] font-bold text-muted-foreground">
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
                            <span className="block truncate text-[10px] tabular-nums text-muted-foreground/70">
                              {formatTokenPrice(h.priceUsd)}
                            </span>
                          </span>
                        </span>
                        <span className="truncate text-right text-[11px] tabular-nums text-foreground/85">
                          {formatBalanceDisplay(h.balance)}
                        </span>
                        <span className="truncate text-right text-[12px] font-medium tabular-nums text-foreground">
                          {usd ?? "—"}
                        </span>
                        <span className="text-right text-[11px] tabular-nums text-muted-foreground">
                          {h.pct > 0 ? `${h.pct.toFixed(1)}%` : "—"}
                        </span>
                      </Link>
                      {h.pct > 0 ? (
                        <div className="mx-1.5 mb-0.5 h-0.5 overflow-hidden rounded-full bg-white/[0.04]">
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
    </section>
  );
}

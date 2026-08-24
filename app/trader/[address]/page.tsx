import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

import { TraderFollowButton } from "@/components/trader/TraderFollowButton";
import { env } from "@/lib/env";
import { shortenAddress } from "@/lib/explorer/format";
import { formatUsdCompact } from "@/lib/format";
import { nestApiHeaders } from "@/lib/http/nest-api";
import { getProfiles } from "@/lib/profile/store";

/**
 * The public trader share card (competitive mandate #3): one URL that proves a
 * trader's verified on-chain record — paste it anywhere and the OG card
 * renders their PnL; open it and every number has a receipt. Server-rendered
 * so the page is complete in the screenshot and crawlable.
 *
 * Honesty rules carry over from the board: realized PnL only (never
 * unrealized dressed up), scored/total coverage shown, "Tokens up" counts
 * tokens, and a wallet with no indexed history says so instead of 404ing —
 * the claim is "we watched the chain", not "we know everyone".
 */

const ADDR_RE = /^0x[0-9a-fA-F]{40}$/;
export const revalidate = 60;

interface Totals {
  realizedPnl: number;
  volumeUsd: number;
  tradeCount: number;
  pricedTradeCount: number;
  tokenCount: number;
  winTokens: number;
  lossTokens: number;
  firstTs: number;
  lastTs: number;
}

interface TokenRow {
  token: string;
  symbol: string;
  realizedPnl: number;
  tradeCount: number;
  pricedTradeCount: number;
  stale: boolean;
}

interface TradeRow {
  txHash: string;
  pair: string;
  side: string;
  amountUsd: number | null;
  ts: number;
}

async function fetchTrader(address: string): Promise<{
  totals: Totals;
  tokens: TokenRow[];
  trades: TradeRow[];
} | null> {
  try {
    // Same auth header discipline as the BFF relays — the moment the backend
    // API gate turns on, an unheadered fetch starts 401ing.
    const headers = { accept: "application/json", ...nestApiHeaders() };
    const [pnlRes, tradesRes] = await Promise.all([
      fetch(`${env.NEST_API_URL}/traders/${address}/pnl?limit=10`, {
        headers,
        next: { revalidate: 60 },
      }),
      fetch(`${env.NEST_API_URL}/traders/${address}/trades?limit=6`, {
        headers,
        next: { revalidate: 60 },
      }),
    ]);
    if (!pnlRes.ok || !tradesRes.ok) return null;
    const pnl = (await pnlRes.json()) as { totals: Totals; tokens: TokenRow[] };
    const trades = (await tradesRes.json()) as { trades?: TradeRow[] } | TradeRow[];
    return {
      totals: pnl.totals,
      tokens: pnl.tokens ?? [],
      trades: Array.isArray(trades) ? trades : (trades.trades ?? []),
    };
  } catch {
    return null;
  }
}

function signed(n: number): string {
  if (!Number.isFinite(n)) return "—";
  return `${n >= 0 ? "+" : "−"}${formatUsdCompact(Math.abs(n))}`;
}

type Props = { params: Promise<{ address: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { address: raw } = await params;
  const address = raw.toLowerCase();
  if (!ADDR_RE.test(raw)) return { title: "Trader | Nest" };
  const [data, profiles] = await Promise.all([fetchTrader(address), getProfiles([address])]);
  const name = profiles.get(address)?.displayName ?? shortenAddress(address, 6);
  const pnl = data ? signed(data.totals.realizedPnl) : null;
  return {
    title: `${name} | Nest`,
    description: pnl
      ? `${pnl} realized PnL, verified on-chain — every number has a receipt. Follow ${name} on Nest and trade their next move in one tap.`
      : `Verified on-chain trading record for ${name} on Nest.`,
  };
}

export default async function TraderPage({ params }: Props) {
  const { address: raw } = await params;
  if (!ADDR_RE.test(raw)) notFound();
  const address = raw.toLowerCase();

  const [data, profiles] = await Promise.all([fetchTrader(address), getProfiles([address])]);
  const profile = profiles.get(address) ?? null;
  const name = profile?.displayName ?? shortenAddress(address, 6);

  const totals = data?.totals ?? null;
  const tokens = data?.tokens ?? [];
  const trades = data?.trades ?? [];
  const hasHistory = totals !== null && totals.tradeCount > 0;
  const decided = totals ? totals.winTokens + totals.lossTokens : 0;
  const tokensUp =
    totals && decided > 0 ? `${Math.round((totals.winTokens / decided) * 100)}%` : "—";
  const since =
    totals && totals.firstTs > 0
      ? new Date(totals.firstTs * 1000).toLocaleDateString(undefined, {
          month: "short",
          year: "numeric",
        })
      : null;

  return (
    <div className="page-enter mx-auto max-w-2xl space-y-5 px-4 py-8">
      {/* Identity + the proof claim. */}
      <header className="space-y-3">
        <p className="font-mono text-[10px] uppercase tracking-[0.08em] text-muted-foreground">
          nest · verified on-chain trading record
        </p>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            {profile?.avatar?.imageUrl ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={profile.avatar.imageUrl}
                alt=""
                className="h-12 w-12 shrink-0 rounded border border-border object-cover"
              />
            ) : null}
            <div className="min-w-0">
              <h1 className="truncate font-display text-[24px] font-semibold leading-tight text-foreground">
                {name}
              </h1>
              <Link
                href={`/explorer/address/${address}`}
                className="num text-[11px] text-muted-foreground transition-colors hover:text-foreground"
              >
                {shortenAddress(address, 8)} ↗
              </Link>
            </div>
          </div>
          <TraderFollowButton trader={address} />
        </div>
      </header>

      {data === null ? (
        // Fetch failed ≠ empty history. Saying "no history" here would be a
        // LIE about any real trader during a backend blip — and ISR would
        // cache the lie for 60s on the one page built to be shared.
        <div className="rounded-lg border border-border bg-card px-5 py-8 text-center">
          <p className="text-[14px] text-foreground">
            This record could not be loaded right now.
          </p>
          <p className="mx-auto mt-2 max-w-sm text-[12px] leading-relaxed text-muted-foreground">
            Nothing is wrong with the wallet — the data service did not answer. Refresh in a
            moment.
          </p>
        </div>
      ) : !hasHistory ? (
        <div className="rounded-lg border border-border bg-card px-5 py-8 text-center">
          <p className="text-[14px] text-foreground">No indexed trading history for this wallet.</p>
          <p className="mx-auto mt-2 max-w-sm text-[12px] leading-relaxed text-muted-foreground">
            Nest scores wallets from swaps it watched on Robinhood Chain, from genesis. A wallet
            that has not traded a tracked pool has nothing to verify — yet.
          </p>
        </div>
      ) : (
        <>
          {/* The number the card exists for. */}
          <section className="rounded-lg border border-border bg-card px-5 py-4">
            <p className="terminal-title text-muted-foreground">All-time realized PnL</p>
            <p
              className={`num text-[40px] font-semibold leading-tight ${
                totals.realizedPnl > 0
                  ? "text-positive-text"
                  : totals.realizedPnl < 0
                    ? "text-negative-text"
                    : "text-foreground"
              }`}
            >
              {signed(totals.realizedPnl)}
            </p>
            <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4">
              <div>
                <p className="terminal-title text-muted-foreground">Tokens up</p>
                <p className="num text-[16px] text-foreground">{tokensUp}</p>
              </div>
              <div>
                <p className="terminal-title text-muted-foreground">Volume</p>
                <p className="num text-[16px] text-foreground">
                  {formatUsdCompact(totals.volumeUsd)}
                </p>
              </div>
              <div>
                <p className="terminal-title text-muted-foreground">Trades scored</p>
                <p className="num text-[16px] text-foreground">
                  {totals.pricedTradeCount < totals.tradeCount ? (
                    <>
                      {totals.pricedTradeCount.toLocaleString()}
                      <span className="text-muted-foreground/50">
                        /{totals.tradeCount.toLocaleString()}
                      </span>
                    </>
                  ) : (
                    totals.tradeCount.toLocaleString()
                  )}
                </p>
              </div>
              <div>
                <p className="terminal-title text-muted-foreground">Trading since</p>
                <p className="num text-[16px] text-foreground">{since ?? "—"}</p>
              </div>
            </div>
          </section>

          {/* Where the PnL came from. */}
          {tokens.length > 0 ? (
            <section className="rounded-lg border border-border bg-card px-5 py-4">
              <p className="terminal-title mb-2 text-muted-foreground">
                Biggest positions · {totals.tokenCount.toLocaleString()} tokens traded
              </p>
              <ul className="divide-y divide-border/60">
                {tokens.slice(0, 6).map((t) => (
                  <li key={t.token} className="flex items-baseline justify-between gap-3 py-1.5">
                    <Link
                      href={`/token/${t.token}`}
                      className="min-w-0 truncate text-[13px] font-semibold text-foreground transition-colors hover:text-primary"
                    >
                      ${t.symbol}
                    </Link>
                    <span className="num flex shrink-0 items-baseline gap-3 text-[12px]">
                      <Link
                        href={`/trader/${address}/replay/${t.token}`}
                        className="text-primary/80 transition-colors hover:text-primary"
                        title="Watch this position play out on the real chart, trade by trade"
                      >
                        Replay ▸
                      </Link>
                      <span className="text-muted-foreground/60">{t.tradeCount} trades</span>
                      <span
                        className={`font-semibold ${
                          t.realizedPnl > 0
                            ? "text-positive-text"
                            : t.realizedPnl < 0
                              ? "text-negative-text"
                              : "text-muted-foreground"
                        }`}
                      >
                        {signed(t.realizedPnl)}
                      </span>
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          {/* Receipts — the sentence FOMO cannot write. */}
          {trades.length > 0 ? (
            <section className="rounded-lg border border-border bg-card px-5 py-4">
              <p className="terminal-title mb-2 text-muted-foreground">
                Recent trades · every number has a receipt
              </p>
              <ul className="divide-y divide-border/60">
                {trades.map((t) => (
                  <li
                    key={`${t.txHash}-${t.ts}`}
                    className="flex items-baseline justify-between gap-3 py-1.5 text-[12px]"
                  >
                    <span className="num min-w-0 truncate">
                      <span
                        className={t.side === "buy" ? "text-positive-text" : "text-negative-text"}
                      >
                        {t.side === "buy" ? "BUY" : "SELL"}
                      </span>{" "}
                      <span className="text-foreground/80">
                        {t.amountUsd != null ? formatUsdCompact(t.amountUsd) : "—"}
                      </span>
                    </span>
                    <Link
                      href={`/explorer/tx/${t.txHash}`}
                      className="num shrink-0 text-primary/80 transition-colors hover:text-primary"
                    >
                      tx ↗
                    </Link>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
        </>
      )}

      {/* Methodology — the one-breath version, same claims as the board. */}
      <p className="text-[11px] leading-relaxed text-muted-foreground/70">
        Computed from every indexed swap on Robinhood Chain, in chain order, one position per coin:
        sells realize profit only against inventory Nest watched being bought, and a swap without a
        verifiable USD price is counted but scores nothing — results can be understated, never
        inflated. <Link href="/leaderboards" className="underline underline-offset-2 hover:text-foreground">See the Top Traders board →</Link>
      </p>
    </div>
  );
}

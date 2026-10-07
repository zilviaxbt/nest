"use client";

import { formatBalanceDisplay, formatTimestamp, formatUsd, shortenAddress } from "@/lib/maps/format";
import { useWalletPortfolio } from "@/lib/maps/hooks/useNestGraph";
import { useNestMaps } from "@/lib/maps/hooks/useNestMapsStore";
import type { InspectorTab } from "@/lib/maps/types";
import { LABEL_DISPLAY } from "@/lib/maps/constants";
import { formatNumber } from "@/lib/utils";

export function WalletDetailsPanel({ tab }: { tab: InspectorTab }) {
  const { walletDetails, selectedAddress } = useNestMaps();
  const { holdings, loading: portfolioLoading } = useWalletPortfolio(
    selectedAddress,
    tab === "portfolio",
  );

  if (!walletDetails) {
    return <Placeholder text="Loading wallet data…" />;
  }

  const isStale =
    selectedAddress &&
    walletDetails.address.toLowerCase() !== selectedAddress.toLowerCase();

  switch (tab) {
    case "overview":
      return (
        <Section title="Overview">
          {isStale && <Placeholder text="Loading details for selected address…" />}
          <Row label="ENS" value={walletDetails.ens ?? "—"} mono={false} />
          <Row label="Net worth" value={formatUsd(walletDetails.netWorthUsd)} />
          <Row label="Balance" value={formatUsd(walletDetails.balanceUsd)} />
          <Row label="Transactions" value={walletDetails.txCount.toLocaleString()} />
          <Row label="First seen" value={formatTimestamp(walletDetails.firstSeen)} />
          <Row label="Last seen" value={formatTimestamp(walletDetails.lastSeen)} />
          <Row label="Tags" value={walletDetails.tags.join(", ") || "—"} mono={false} />
        </Section>
      );

    case "portfolio": {
      const tokens =
        holdings.length > 0 ? holdings : walletDetails.tokensHeld;

      if (portfolioLoading && tokens.length === 0) {
        return <Placeholder text="Loading token holdings…" />;
      }

      if (tokens.length === 0) {
        return (
          <Placeholder text="No token holdings found for this address in the indexed explorer data yet." />
        );
      }

      return (
        <Section title="Token holdings">
          {tokens.map((t) => (
            <div
              key={t.tokenAddress}
              className="flex items-center justify-between rounded border border-border/50 px-3 py-2"
            >
              <div>
                <p className="text-xs font-medium text-foreground">{t.symbol}</p>
                <p className="text-[10px] text-muted-foreground">{t.name}</p>
              </div>
              <div className="text-right">
                <p className="num text-xs font-medium text-foreground">
                  {formatBalanceDisplay(t.balance, t.balanceUsd)}
                </p>
                {t.balanceUsd != null && parseFloat(t.balance) > 0 && (
                  <p className="num text-[10px] text-muted-foreground">
                    {formatNumber(parseFloat(t.balance))} {t.symbol}
                  </p>
                )}
              </div>
            </div>
          ))}
        </Section>
      );
    }

    case "transfers":
      return (
        <Section title="Recent transfers">
          {walletDetails.recentTransfers.length === 0 ? (
            <Placeholder text="No recent transfers found" />
          ) : (
            walletDetails.recentTransfers.map((tx) => (
              <div key={tx.id} className="rounded border border-border/50 px-3 py-2 text-[10px]">
                <div className="flex justify-between text-muted-foreground">
                  <span>{tx.tokenSymbol ?? "—"}</span>
                  <span className="num">{formatTimestamp(tx.timestamp)}</span>
                </div>
                <p className="mt-1 font-mono text-foreground">
                  {shortenAddress(tx.from, 4, 4)} → {shortenAddress(tx.to, 4, 4)}
                </p>
                <p className="num mt-0.5 text-foreground">{formatUsd(tx.valueUsd)}</p>
              </div>
            ))
          )}
        </Section>
      );

    case "counterparties":
      return (
        <Section title="Counterparties">
          {walletDetails.counterparties.length === 0 ? (
            <Placeholder text="No counterparties found" />
          ) : (
            walletDetails.counterparties.map((cp) => (
              <div key={cp.address} className="rounded border border-border/50 px-3 py-2">
                <p className="text-xs font-medium text-foreground">
                  {cp.nickname ?? shortenAddress(cp.address)}
                </p>
                <p className="font-mono text-[10px] text-muted-foreground" title={cp.address}>
                  {shortenAddress(cp.address, 10, 8)}
                </p>
                <div className="num mt-1 flex gap-3 text-[10px] text-muted-foreground">
                  <span>{cp.txCount} txs</span>
                  <span>{formatUsd(cp.totalVolumeUsd)}</span>
                  <span>↓{cp.inbound} ↑{cp.outbound}</span>
                </div>
              </div>
            ))
          )}
        </Section>
      );

    case "labels":
      return (
        <Section title="Labels">
          {walletDetails.labels.length === 0 ? (
            <Placeholder text="No labels assigned" />
          ) : (
            walletDetails.labels.map((l) => (
              <span key={l} className="mr-1 inline-block rounded bg-primary/10 px-2 py-1 text-[10px] text-primary">
                {LABEL_DISPLAY[l]}
              </span>
            ))
          )}
        </Section>
      );

    case "activity": {
      const events = [...walletDetails.recentTransfers].sort((a, b) => b.timestamp - a.timestamp);
      if (events.length === 0) {
        return <Placeholder text="No recent activity found for this wallet" />;
      }
      return (
        <Section title="Activity">
          {events.map((tx) => (
            <div key={tx.id} className="relative rounded border border-border/50 px-3 py-2 pl-5 text-[10px]">
              <span className="absolute left-2 top-3 h-1.5 w-1.5 rounded-full bg-primary" />
              <div className="flex justify-between text-muted-foreground">
                <span>{tx.tokenSymbol ?? "Transfer"}</span>
                <span className="num">{formatTimestamp(tx.timestamp)}</span>
              </div>
              <p className="mt-1 font-mono text-foreground">
                {shortenAddress(tx.from, 4, 4)} → {shortenAddress(tx.to, 4, 4)}
              </p>
              {tx.direction && (
                <p className="mt-0.5 capitalize text-primary/80">{tx.direction}</p>
              )}
            </div>
          ))}
        </Section>
      );
    }

    default:
      return null;
  }
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="space-y-2">
      <h3 className="terminal-title">{title}</h3>
      <div className="space-y-2">{children}</div>
    </div>
  );
}

function Row({ label, value, mono = true }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="flex justify-between border-b border-border/30 py-1.5 text-[11px]">
      <span className="text-muted-foreground">{label}</span>
      <span className={mono ? "num font-medium text-foreground" : "font-medium text-foreground"}>
        {value}
      </span>
    </div>
  );
}

function Placeholder({ text }: { text: string }) {
  return (
    <p className="rounded border border-dashed border-border px-3 py-6 text-center text-[11px] text-muted-foreground">
      {text}
    </p>
  );
}

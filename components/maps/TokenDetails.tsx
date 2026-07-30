"use client";

import { LABEL_DISPLAY } from "@/lib/maps/constants";
import { formatShare, formatTimestamp, formatUsd, shortenAddress } from "@/lib/maps/format";
import { useNestMaps } from "@/lib/maps/hooks/useNestMapsStore";
import type { InspectorTab } from "@/lib/maps/types";

export function TokenDetailsPanel({ tab }: { tab: InspectorTab }) {
  const { tokenDetails } = useNestMaps();
  if (!tokenDetails) {
    return <Placeholder text="Loading token data…" />;
  }

  switch (tab) {
    case "overview":
      return (
        <Section title="Token Overview">
          <Row label="Symbol" value={tokenDetails.symbol} />
          <Row label="Name" value={tokenDetails.name} />
          <Row label="Holders" value={tokenDetails.holderCount.toLocaleString()} />
          <Row label="Liquidity" value={formatUsd(tokenDetails.liquidityUsd)} />
        </Section>
      );

    case "supply":
      return (
        <Section title="Supply">
          <Row label="Total Supply" value={tokenDetails.totalSupply} />
          <Row label="Decimals" value={String(tokenDetails.decimals)} />
        </Section>
      );

    case "holders":
    case "distribution":
      return (
        <Section title="Top Holders">
          {tokenDetails.topHolders.map((h) => (
            <div key={h.address} className="rounded-lg border border-border/50 px-3 py-2">
              <div className="flex justify-between">
                <p className="text-xs font-medium text-foreground">
                  {h.nickname ?? shortenAddress(h.address)}
                </p>
                <p className="text-xs text-primary">{formatShare(h.share)}</p>
              </div>
              <p className="font-mono text-[10px] text-muted-foreground">{h.address}</p>
              {h.labels && h.labels.length > 0 && (
                <div className="mt-1 flex gap-1">
                  {h.labels.map((l) => (
                    <span key={l} className="rounded bg-muted px-1 text-[9px] text-muted-foreground">
                      {LABEL_DISPLAY[l]}
                    </span>
                  ))}
                </div>
              )}
            </div>
          ))}
        </Section>
      );

    case "liquidity":
      return (
        <Section title="Liquidity">
          <Row label="LP Address" value={shortenAddress(tokenDetails.lpAddress ?? "—")} />
          <Row label="Pair" value={shortenAddress(tokenDetails.pairAddress ?? "—")} />
          <Row label="TVL" value={formatUsd(tokenDetails.liquidityUsd)} />
        </Section>
      );

    case "deployer":
      return (
        <Section title="Deployer">
          <Row label="Address" value={tokenDetails.deployer ?? "—"} />
          <Row label="Treasury" value={shortenAddress(tokenDetails.treasuryAddress ?? "—")} />
          <Row label="Burn" value={shortenAddress(tokenDetails.burnAddress ?? "—")} />
        </Section>
      );

    case "pair":
      return (
        <Section title="Pair">
          <Row label="Pair Address" value={tokenDetails.pairAddress ?? "—"} />
        </Section>
      );

    case "transfers":
      return (
        <Section title="Recent Transfers">
          {tokenDetails.recentTransfers.map((tx) => (
            <div key={tx.id} className="rounded-lg border border-border/50 px-3 py-2 text-[10px]">
              <div className="flex justify-between text-muted-foreground">
                <span>{tx.tokenSymbol}</span>
                <span>{formatTimestamp(tx.timestamp)}</span>
              </div>
              <p className="mt-1 font-mono text-foreground">
                {shortenAddress(tx.from, 4, 4)} → {shortenAddress(tx.to, 4, 4)}
              </p>
            </div>
          ))}
        </Section>
      );

    default:
      return null;
  }
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="space-y-2">
      <h3 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
        {title}
      </h3>
      <div className="space-y-2">{children}</div>
    </div>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between border-b border-border/30 py-1.5 text-[11px]">
      <span className="text-muted-foreground">{label}</span>
      <span className="max-w-[60%] truncate font-medium text-foreground" title={value}>
        {value}
      </span>
    </div>
  );
}

function Placeholder({ text }: { text: string }) {
  return (
    <p className="rounded-lg border border-dashed border-border px-3 py-6 text-center text-[11px] text-muted-foreground">
      {text}
    </p>
  );
}

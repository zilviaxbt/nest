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
        <Section title="Token overview">
          <Row label="Symbol" value={tokenDetails.symbol} mono={false} />
          <Row label="Name" value={tokenDetails.name} mono={false} />
          <Row label="Holders" value={tokenDetails.holderCount.toLocaleString()} />
          <Row label="Liquidity" value={formatUsd(tokenDetails.liquidityUsd)} />
        </Section>
      );

    case "supply":
      return (
        <Section title="Supply">
          <Row label="Total supply" value={tokenDetails.totalSupply} />
          <Row label="Decimals" value={String(tokenDetails.decimals)} />
        </Section>
      );

    case "holders":
    case "distribution":
      return (
        <Section title="Top holders">
          {tokenDetails.topHolders.map((h) => (
            <div key={h.address} className="rounded border border-border/50 px-3 py-2">
              <div className="flex justify-between">
                <p className="text-xs font-medium text-foreground">
                  {h.nickname ?? shortenAddress(h.address)}
                </p>
                <p className="num text-xs text-foreground">{formatShare(h.share)}</p>
              </div>
              <p className="font-mono text-[10px] text-muted-foreground" title={h.address}>
                {shortenAddress(h.address, 10, 8)}
              </p>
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
          <Row label="LP address" value={shortenAddress(tokenDetails.lpAddress ?? "—")} />
          <Row label="Pair" value={shortenAddress(tokenDetails.pairAddress ?? "—")} />
          <Row label="TVL" value={formatUsd(tokenDetails.liquidityUsd)} />
        </Section>
      );

    case "deployer":
      return (
        <Section title="Deployer">
          <Row
            label="Address"
            value={tokenDetails.deployer ? shortenAddress(tokenDetails.deployer, 8, 6) : "—"}
          />
          <Row label="Treasury" value={shortenAddress(tokenDetails.treasuryAddress ?? "—")} />
          <Row label="Burn" value={shortenAddress(tokenDetails.burnAddress ?? "—")} />
        </Section>
      );

    case "pair":
      return (
        <Section title="Pair">
          <Row
            label="Pair address"
            value={
              tokenDetails.pairAddress ? shortenAddress(tokenDetails.pairAddress, 8, 6) : "—"
            }
          />
        </Section>
      );

    case "transfers":
      return (
        <Section title="Recent transfers">
          {tokenDetails.recentTransfers.map((tx) => (
            <div key={tx.id} className="rounded border border-border/50 px-3 py-2 text-[10px]">
              <div className="flex justify-between text-muted-foreground">
                <span>{tx.tokenSymbol}</span>
                <span className="num">{formatTimestamp(tx.timestamp)}</span>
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
      <h3 className="terminal-title">{title}</h3>
      <div className="space-y-2">{children}</div>
    </div>
  );
}

function Row({ label, value, mono = true }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="flex justify-between border-b border-border/30 py-1.5 text-[11px]">
      <span className="text-muted-foreground">{label}</span>
      <span
        className={`max-w-[60%] truncate font-medium text-foreground${mono ? " num" : ""}`}
        title={value}
      >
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

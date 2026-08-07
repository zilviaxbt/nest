"use client";

import { formatTimestamp, shortenAddress } from "@/lib/maps/format";
import { useNestMaps } from "@/lib/maps/hooks/useNestMapsStore";
import type { BundleCluster, BundleReason } from "@/lib/maps/types";
import { cn } from "@/lib/utils";

const REASON_LABEL: Record<BundleReason, string> = {
  early_buy: "Early buy",
  shared_funding: "Shared funding",
  both: "Funding + early buy",
};

export function BundlingPanel() {
  const {
    tokenDetails,
    highlightedBundleId,
    dispatch,
    selectNode,
  } = useNestMaps();

  if (!tokenDetails) {
    return (
      <p className="rounded border border-dashed border-border px-3 py-6 text-center text-[11px] text-muted-foreground">
        Loading bundling analysis…
      </p>
    );
  }

  const bundles = tokenDetails.bundles ?? [];

  if (bundles.length === 0) {
    return (
      <div className="space-y-2">
        <h3 className="terminal-title">Launch bundling</h3>
        <p className="rounded border border-dashed border-border px-3 py-6 text-center text-[11px] text-muted-foreground">
          No funding or early-buy clusters detected among top holders for this contract.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between">
        <h3 className="terminal-title">Launch bundling</h3>
        {highlightedBundleId && (
          <button
            type="button"
            className="text-[10px] text-primary/80 transition-colors hover:text-primary"
            onClick={() => dispatch({ type: "HIGHLIGHT_BUNDLE", bundleId: null })}
          >
            Clear highlight
          </button>
        )}
      </div>

      <p className="text-[10px] leading-relaxed text-muted-foreground">
        Clusters of holders that bought early after launch and/or share a common funder before
        their first acquisition.
      </p>

      <div className="space-y-2">
        {bundles.map((b) => (
          <BundleCard
            key={b.id}
            bundle={b}
            active={highlightedBundleId === b.id}
            onHighlight={() =>
              dispatch({
                type: "HIGHLIGHT_BUNDLE",
                bundleId: highlightedBundleId === b.id ? null : b.id,
              })
            }
            onSelectMember={(addr) => selectNode(addr)}
          />
        ))}
      </div>
    </div>
  );
}

function BundleCard({
  bundle,
  active,
  onHighlight,
  onSelectMember,
}: {
  bundle: BundleCluster;
  active: boolean;
  onHighlight: () => void;
  onSelectMember: (address: string) => void;
}) {
  return (
    <div
      className={cn(
        "rounded border px-3 py-2.5 transition-colors duration-150",
        // Risk/heat tier — bundling is a "hot" signal, never primary's voice.
        active
          ? "border-[hsl(var(--heat)/0.4)] bg-[hsl(var(--heat)/0.08)]"
          : "border-border/60 bg-card/60",
      )}
    >
      <button type="button" onClick={onHighlight} className="w-full text-left">
        <div className="flex items-center justify-between gap-2">
          <p className="text-[11px] font-semibold text-foreground">
            {bundle.label ?? `Cluster ${bundle.id.slice(0, 6)}`}
          </p>
          <span className="rounded bg-[hsl(var(--heat)/0.12)] px-1.5 py-0.5 font-mono text-[9px] font-medium text-[hsl(var(--heat))]">
            {bundle.members.length} wallets
          </span>
        </div>
        <p className="mt-1 text-[10px] text-muted-foreground">{REASON_LABEL[bundle.reason]}</p>
        {bundle.sharedFunder && (
          <p className="mt-0.5 font-mono text-[9px] text-muted-foreground">
            Funder {shortenAddress(bundle.sharedFunder, 6, 4)}
          </p>
        )}
        {bundle.windowStart != null && bundle.windowEnd != null && (
          <p className="num mt-0.5 text-[9px] text-muted-foreground">
            {formatTimestamp(bundle.windowStart)} → {formatTimestamp(bundle.windowEnd)}
          </p>
        )}
      </button>

      <div className="mt-2 flex flex-wrap gap-1">
        {bundle.members.slice(0, 8).map((m) => (
          <button
            key={m}
            type="button"
            onClick={() => onSelectMember(m)}
            className="rounded border border-border bg-card/60 px-1.5 py-0.5 font-mono text-[9px] text-muted-foreground transition-colors duration-150 hover:border-foreground/25 hover:text-foreground"
          >
            {shortenAddress(m, 4, 3)}
          </button>
        ))}
        {bundle.members.length > 8 && (
          <span className="num px-1 text-[9px] text-muted-foreground">+{bundle.members.length - 8}</span>
        )}
      </div>
    </div>
  );
}

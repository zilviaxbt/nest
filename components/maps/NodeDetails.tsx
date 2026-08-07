"use client";

import { LABEL_DISPLAY, NODE_COLORS } from "@/lib/maps/constants";
import { explorerAddressUrl } from "@/lib/explorer/links";
import { formatTimestamp, formatUsd, shortenAddress } from "@/lib/maps/format";
import { useNestMaps } from "@/lib/maps/hooks/useNestMapsStore";
import type { NestNode } from "@/lib/maps/types";

export function NodeDetails({
  node,
  address,
}: {
  node?: NestNode;
  address: string;
}) {
  const { expandNode, expanding, loadGraph, viewMode } = useNestMaps();

  const copyAddress = () => {
    navigator.clipboard.writeText(address).catch(() => {});
  };

  const labels = node?.labels ?? (node?.label ? [node.label] : []);

  return (
    <div className="mb-4 rounded-xl border border-border/60 bg-background/40 p-3">
      <div className="flex items-start gap-3">
        <div
          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full border"
          style={{
            backgroundColor: `${NODE_COLORS[node?.category ?? "unknown"]}22`,
            borderColor: `${NODE_COLORS[node?.category ?? "unknown"]}66`,
            color: NODE_COLORS[node?.category ?? "unknown"],
          }}
        >
          <svg className="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <rect x="3" y="6" width="18" height="14" rx="2" />
            <path d="M3 10h18" />
          </svg>
        </div>
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-semibold text-foreground">
            {node?.nickname ?? shortenAddress(address)}
          </p>
          <p className="truncate font-mono text-[10px] text-muted-foreground" title={address}>
            {address}
          </p>
          {labels.length > 0 && (
            <div className="mt-1.5 flex flex-wrap gap-1">
              {labels.map((l) => (
                <span
                  key={l}
                  className="rounded bg-primary/10 px-1.5 py-0.5 text-[9px] font-medium text-primary"
                >
                  {LABEL_DISPLAY[l]}
                </span>
              ))}
            </div>
          )}
        </div>
      </div>

      <div className="mt-3 grid grid-cols-2 gap-2 text-[10px]">
        <Stat label="Balance" value={formatUsd(node?.balanceUsd)} />
        <Stat label="Tx Count" value={node?.txCount?.toLocaleString() ?? "—"} />
        <Stat label="First Seen" value={formatTimestamp(node?.firstSeen ?? 0)} />
        <Stat label="Last Seen" value={formatTimestamp(node?.lastSeen ?? 0)} />
        <Stat label="Risk Score" value="—" />
        <Stat label="Share" value={node?.holderShare ? `${(node.holderShare * 100).toFixed(2)}%` : "—"} />
      </div>

      <div className="mt-3 flex flex-wrap gap-1.5">
        <ActionButton
          label={expanding ? "Expanding…" : "Expand"}
          onClick={() => expandNode(address)}
          disabled={expanding}
        />
        <ActionButton label="View Transactions" onClick={() => {}} disabled />
        <ActionButton label="Holdings" onClick={() => {}} disabled />
        <ActionButton label="Copy" onClick={copyAddress} />
        <ActionButton
          label="Explorer"
          onClick={() => window.open(explorerAddressUrl(address), "_blank")}
        />
        <ActionButton
          label="Center"
          onClick={() => loadGraph(address, viewMode)}
        />
      </div>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg bg-muted/30 px-2 py-1.5">
      <p className="text-muted-foreground">{label}</p>
      <p className="font-medium text-foreground">{value}</p>
    </div>
  );
}

function ActionButton({
  label,
  onClick,
  disabled,
}: {
  label: string;
  onClick?: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="rounded-md border border-border bg-background/60 px-2 py-1 text-[10px] font-medium text-foreground transition-colors hover:border-primary/40 hover:bg-primary/10 disabled:opacity-40"
    >
      {label}
    </button>
  );
}

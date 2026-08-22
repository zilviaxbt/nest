"use client";

import { useRef, useState } from "react";
import { copyText } from "@/lib/clipboard";
import { Check, Copy } from "lucide-react";
import { LABEL_DISPLAY, NODE_COLORS } from "@/lib/maps/constants";
import { explorerAddressUrl } from "@/lib/explorer/links";
import { formatTimestamp, formatUsd, shortenAddress } from "@/lib/maps/format";
import { useNestMaps } from "@/lib/maps/hooks/useNestMapsStore";
import type { NestNode } from "@/lib/maps/types";
import { EM_DASH } from "@/lib/format";

export function NodeDetails({
  node,
  address,
}: {
  node?: NestNode;
  address: string;
}) {
  const { expandNode, expanding, loadGraph, viewMode } = useNestMaps();
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<number | null>(null);

  // Copy-ack: the icon swaps to a check for 1.5s — no toast for micro-copies.
  const copyAddress = () => {
    copyText(address)
      .then(() => {
        setCopied(true);
        if (copyTimer.current) window.clearTimeout(copyTimer.current);
        copyTimer.current = window.setTimeout(() => setCopied(false), 1500);
      })
      .catch(() => {});
  };

  const labels = node?.labels ?? (node?.label ? [node.label] : []);

  return (
    <div className="mb-4 rounded-lg border border-border bg-background/40 p-3">
      <div className="flex items-start gap-3">
        {/* Node identity disc — market object (round); colored by the graph's
            entity-category palette, the same data voice the canvas speaks. */}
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
          <p className="flex items-center gap-1 font-mono text-[10px] text-muted-foreground">
            <span title={address}>{shortenAddress(address, 8, 6)}</span>
            <button
              type="button"
              aria-label="Copy address"
              title="Copy address"
              onClick={copyAddress}
              className="inline-flex items-center justify-center rounded p-0.5 text-muted-foreground transition-colors hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
            >
              {copied ? <Check className="h-3 w-3 text-success" /> : <Copy className="h-3 w-3" />}
            </button>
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
        <Stat label="Tx count" value={node?.txCount?.toLocaleString() ?? EM_DASH} />
        <Stat label="First seen" value={formatTimestamp(node?.firstSeen ?? 0)} />
        <Stat label="Last seen" value={formatTimestamp(node?.lastSeen ?? 0)} />
        <Stat label="Risk score" value={EM_DASH} />
        <Stat
          label="Share"
          value={node?.holderShare ? `${(node.holderShare * 100).toFixed(2)}%` : EM_DASH}
        />
      </div>

      <div className="mt-3 flex flex-wrap gap-1.5">
        <ActionButton
          label={expanding ? "Expanding…" : "Expand"}
          onClick={() => expandNode(address)}
          disabled={expanding}
        />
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
    <div className="rounded bg-muted/30 px-2 py-1.5">
      <p className="text-muted-foreground">{label}</p>
      <p className="num font-medium text-foreground">{value}</p>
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
      className="rounded border border-border bg-background/60 px-2 py-1 text-[10px] font-medium text-foreground transition-colors duration-150 hover:border-primary/40 hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-40"
    >
      {label}
    </button>
  );
}

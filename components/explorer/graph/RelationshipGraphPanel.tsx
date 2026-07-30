"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Maximize2 } from "lucide-react";
import type { ExplorerGraphResponse } from "@/lib/explorer/types";
import { shortenAddress } from "@/lib/explorer/format";
import { cn } from "@/lib/utils";
import { MiniGraph } from "./MiniGraph";
import { OpenInNestMapsButton } from "../OpenInNestMapsButton";

type Direction = "all" | "in" | "out";

export interface RelationshipGraphPanelProps {
  address: string;
  mode: "wallet" | "token";
  initialGraph: ExplorerGraphResponse | null;
  height?: number;
}

/**
 * Interactive relationship preview for address/token pages. Direction filters
 * refetch from the shared graph API via the BFF; the rendered graph uses the
 * exact same node/edge model as Nest Maps, so "Open in Nest Maps" is 1:1.
 */
export function RelationshipGraphPanel({ address, mode, initialGraph, height = 400 }: RelationshipGraphPanelProps) {
  const [direction, setDirection] = useState<Direction>("all");
  const [graph, setGraph] = useState<ExplorerGraphResponse | null>(initialGraph);
  const [loading, setLoading] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);

  useEffect(() => {
    if (direction === "all" && graph === initialGraph) return;
    let cancelled = false;
    setLoading(true);
    const base = mode === "token"
      ? `/api/explorer/tokens/${address}/holder-graph`
      : `/api/explorer/addresses/${address}/graph`;
    const url = mode === "token" ? base : `${base}?direction=${direction}`;
    fetch(url)
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!cancelled) setGraph(data);
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [direction]);

  if (!initialGraph && !graph) {
    return (
      <div className="flex h-64 items-center justify-center rounded-lg border border-dashed border-border text-sm text-muted-foreground">
        Relationship graph unavailable — the indexer has no aggregated relationships for this {mode}.
      </div>
    );
  }

  const selectedNode = graph?.nodes.find((n) => n.address.toLowerCase() === selected?.toLowerCase());

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {mode === "wallet" && (
          <div className="inline-flex rounded-lg border border-border p-0.5">
            {(["all", "in", "out"] as Direction[]).map((d) => (
              <button
                key={d}
                type="button"
                onClick={() => setDirection(d)}
                className={cn(
                  "rounded-md px-3 py-1 text-xs font-medium transition-colors",
                  direction === d ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground",
                )}
              >
                {d === "all" ? "All" : d === "in" ? "Incoming" : "Outgoing"}
              </button>
            ))}
          </div>
        )}
        <div className="flex items-center gap-2">
          {loading && <span className="text-xs text-muted-foreground">Loading…</span>}
          <OpenInNestMapsButton address={address} mode={mode} variant="ghost" label="Full Nest Maps" />
        </div>
      </div>

      <div className="relative">
        {graph && <MiniGraph graph={graph} height={height} onSelect={setSelected} />}
      </div>

      {selectedNode && (
        <div className="flex items-center justify-between rounded-lg border border-border bg-card/60 px-3 py-2 text-sm">
          <div className="min-w-0">
            <p className="truncate font-medium text-foreground">{selectedNode.label ?? selectedNode.name ?? shortenAddress(selectedNode.address, 6)}</p>
            <p className="font-mono text-xs text-muted-foreground">{selectedNode.address}</p>
          </div>
          <Link
            href={`/explorer/address/${selectedNode.address}`}
            className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border px-2 py-1 text-xs text-foreground hover:bg-accent"
          >
            <Maximize2 className="h-3 w-3" /> Open
          </Link>
        </div>
      )}
    </div>
  );
}

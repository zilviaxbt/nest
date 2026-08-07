"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { Maximize2, RefreshCw } from "lucide-react";
import type { ExplorerGraphResponse } from "@/lib/explorer/types";
import { shortenAddress } from "@/lib/explorer/format";
import { CopyAckButton } from "@/components/intel/CopyAckButton";
import { MiniGraph } from "./MiniGraph";
import { OpenInNestMapsButton } from "../OpenInNestMapsButton";

export interface BubbleMapPanelProps {
  address: string;
  initialGraph: ExplorerGraphResponse | null;
  height?: number;
}

/**
 * Token bubble map: top holders drawn as bubbles (sized by balance share) plus
 * the funding/transfer edges BETWEEN those holders. Renders with the shared Nest
 * Maps node/edge model (via {@link MiniGraph}), so it opens 1:1 in the full Nest
 * Maps view. Inter-holder edges populate as the backend relationship aggregator
 * catches up, so a "Refresh" pulls the latest without a full page reload.
 */
export function BubbleMapPanel({ address, initialGraph, height = 460 }: BubbleMapPanelProps) {
  const [graph, setGraph] = useState<ExplorerGraphResponse | null>(initialGraph);
  const [loading, setLoading] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);

  const refresh = () => {
    setLoading(true);
    fetch(`/api/explorer/tokens/${address}/bubble-map?limit=60`)
      .then((r) => (r.ok ? r.json() : null))
      .then((data: ExplorerGraphResponse | null) => {
        if (data) setGraph(data);
      })
      .catch(() => {})
      .finally(() => setLoading(false));
  };

  // When no server-rendered graph is supplied (e.g. embedded in the pair page's
  // Nests tab), fetch it on mount / when the token changes so the map appears
  // without a manual Refresh click.
  useEffect(() => {
    if (!initialGraph) refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [address]);

  const { holderCount, relEdgeCount } = useMemo(() => {
    if (!graph) return { holderCount: 0, relEdgeCount: 0 };
    // Ownership edges are token→holder (id `${token}-${holder}`); inter-holder
    // funding/transfer edges are prefixed `rel-`.
    const rel = graph.edges.filter((e) => e.id.startsWith("rel-")).length;
    return { holderCount: Math.max(0, graph.nodes.length - 1), relEdgeCount: rel };
  }, [graph]);

  if (loading && (!graph || graph.nodes.length <= 1)) {
    return (
      <div className="flex h-64 flex-col items-center justify-center gap-3 rounded-lg border border-dashed border-border text-sm text-muted-foreground">
        <RefreshCw className="h-4 w-4 motion-safe:animate-spin" />
        <p>Loading bubble map…</p>
      </div>
    );
  }

  if (!graph || graph.nodes.length <= 1) {
    return (
      <div className="flex h-64 flex-col items-center justify-center gap-3 rounded-lg border border-dashed border-border text-sm text-muted-foreground">
        <p>No bubble map yet — the indexer has no holder relationships for this token.</p>
        <button
          type="button"
          onClick={refresh}
          className="inline-flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-xs text-foreground hover:bg-accent"
        >
          <RefreshCw className={loading ? "h-3 w-3 motion-safe:animate-spin" : "h-3 w-3"} /> Refresh
        </button>
      </div>
    );
  }

  const selectedNode = graph.nodes.find(
    (n) => n.address.toLowerCase() === selected?.toLowerCase(),
  );

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
          <span>
            <span className="font-medium text-foreground">{holderCount}</span> holder bubbles
          </span>
          <span>
            <span className="font-medium text-foreground">{relEdgeCount}</span> inter-holder links
          </span>
          {relEdgeCount === 0 && (
            <span className="text-[hsl(var(--heat))]">
              Links still aggregating — check back shortly, then Refresh.
            </span>
          )}
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={refresh}
            className="inline-flex items-center gap-1.5 rounded-md border border-border px-2.5 py-1 text-xs text-foreground hover:bg-accent"
          >
            <RefreshCw className={loading ? "h-3 w-3 motion-safe:animate-spin" : "h-3 w-3"} /> Refresh
          </button>
          <OpenInNestMapsButton address={address} mode="token" variant="ghost" label="Full Nest Maps" />
        </div>
      </div>

      <MiniGraph graph={graph} height={height} onSelect={setSelected} />

      <p className="text-[11px] leading-relaxed text-muted-foreground">
        Bubbles are the token&apos;s top holders, sized by balance share. Lines between bubbles are
        on-chain funding/transfer relationships — a heuristic for clustering, not proof of common
        ownership.
      </p>

      {selectedNode && (
        <div className="flex items-center justify-between rounded-lg border border-border bg-card/60 px-3 py-2 text-sm">
          <div className="min-w-0">
            <p className="truncate font-medium text-foreground">
              {selectedNode.label ?? selectedNode.name ?? shortenAddress(selectedNode.address, 6)}
            </p>
            <p className="flex items-center gap-1 font-mono text-xs text-muted-foreground">
              <span title={selectedNode.address}>
                {shortenAddress(selectedNode.address, 8)}
              </span>
              <CopyAckButton variant="quiet" value={selectedNode.address} label="Copy address" />
            </p>
            {selectedNode.metrics?.holderPercentage != null && (
              <p className="num text-xs text-muted-foreground">
                {selectedNode.metrics.holderPercentage.toFixed(2)}% of top-holder balance
              </p>
            )}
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

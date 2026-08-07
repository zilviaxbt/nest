"use client";

import { useMemo, useState } from "react";
import {
  Background,
  Controls,
  ReactFlow,
  ReactFlowProvider,
  type Edge,
  type Node,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";

import { mapNodeTypes } from "@/components/maps/nodes";
import { NODE_COLORS, NODE_GLOW } from "@/lib/maps/constants";
import { computeRadialLayout, nodeSize } from "@/lib/maps/layout";
import type { ExplorerGraphResponse } from "@/lib/explorer/types";
import { explorerGraphToNest } from "@/lib/explorer/graph-adapter";

export interface MiniGraphProps {
  graph: ExplorerGraphResponse;
  height?: number;
  onSelect?: (address: string) => void;
}

/**
 * Standalone interactive relationship graph for Explorer pages. Uses the SAME
 * NestGraph model + radial layout + node components as Nest Maps, so anything a
 * user sees here opens cleanly in the full Nest Maps investigation view.
 */
export function MiniGraph({ graph, height = 380, onSelect }: MiniGraphProps) {
  const nest = useMemo(() => explorerGraphToNest(graph), [graph]);
  const [selected, setSelected] = useState<string | null>(null);
  const [hovered, setHovered] = useState<string | null>(null);

  const { nodes, edges } = useMemo(() => {
    const layout = computeRadialLayout(nest.nodes, nest.centerAddress);
    const center = nest.centerAddress.toLowerCase();

    const flowNodes: Node[] = nest.nodes.map((n) => {
      const isCenter = n.address.toLowerCase() === center;
      const size = nodeSize(n, isCenter);
      const category = n.category;
      let nodeType = "walletNode";
      if (category === "token_contract") nodeType = "tokenNode";
      else if (category === "liquidity_pool") nodeType = "poolNode";
      return {
        id: n.address,
        type: nodeType,
        position: layout.get(n.address) ?? { x: 0, y: 0 },
        data: {
          node: n,
          size,
          color: NODE_COLORS[category],
          glow: NODE_GLOW[category],
          showLabel: true,
          isSelected: selected?.toLowerCase() === n.address.toLowerCase(),
          isHovered: hovered?.toLowerCase() === n.address.toLowerCase(),
          isCenter,
        },
        selected: selected?.toLowerCase() === n.address.toLowerCase(),
      };
    });

    const focus = (hovered ?? selected)?.toLowerCase();
    const flowEdges: Edge[] = nest.edges.map((e) => {
      const highlighted =
        focus != null &&
        (e.source.toLowerCase() === focus || e.target.toLowerCase() === focus);
      return {
        id: e.id,
        source: e.source,
        target: e.target,
        animated: highlighted,
        // Token-driven strokes (Wave 4 acceptance: React Flow surfaces
        // re-read tokens): --graph-edge is THE edge voice; emphasis = primary.
        style: {
          stroke: highlighted ? "hsl(var(--primary))" : "hsl(var(--graph-edge) / 0.6)",
          strokeWidth: highlighted ? 2.5 : 1.5,
        },
      };
    });

    return { nodes: flowNodes, edges: flowEdges };
  }, [nest, selected, hovered]);

  return (
    <div className="nest-graph-canvas relative w-full overflow-hidden rounded-lg border border-border bg-background/60" style={{ height }}>
      <ReactFlowProvider>
        <ReactFlow
          nodes={nodes}
          edges={edges}
          nodeTypes={mapNodeTypes}
          fitView
          fitViewOptions={{ padding: 0.25, maxZoom: 1.2 }}
          minZoom={0.15}
          maxZoom={2.5}
          proOptions={{ hideAttribution: true }}
          onNodeClick={(_e, node) => {
            setSelected(node.id);
            onSelect?.(node.id);
          }}
          onNodeMouseEnter={(_e, node) => setHovered(node.id)}
          onNodeMouseLeave={() => setHovered(null)}
        >
          <Background color="hsl(var(--border) / 0.45)" gap={20} />
          <Controls showInteractive={false} className="!bg-card !border-border !shadow-none" />
        </ReactFlow>
      </ReactFlowProvider>
      {graph.truncated && (
        <div className="absolute bottom-2 left-2 rounded border border-heat/30 bg-background/90 px-2 py-1 font-mono text-[10px] text-heat">
          Graph truncated — open in Nest Maps for the full network
        </div>
      )}
    </div>
  );
}

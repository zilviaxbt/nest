"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Background,
  Controls,
  MarkerType,
  Panel,
  ReactFlow,
  ReactFlowProvider,
  applyEdgeChanges,
  applyNodeChanges,
  useEdgesState,
  useNodesState,
  useReactFlow,
  type Edge,
  type EdgeChange,
  type Node,
  type NodeChange,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { RotateCcw } from "lucide-react";

import { NODE_COLORS, NODE_GLOW } from "@/lib/maps/constants";
import type { TransferDto } from "@/lib/explorer/types";
import { buildTxFlowGraph, type TxFlowGraphModel } from "@/lib/explorer/tx-flow-graph";
import { txFlowEdgeTypes, type TxFlowEdgeData } from "./TxFlowEdge";
import { txFlowNodeTypes } from "./TxFlowNode";

export interface TxFlowGraphProps {
  from: string;
  to: string | null;
  createdContract: string | null;
  method?: string | null;
  nativeValue?: string;
  tokenTransfers: TransferDto[];
  nativeSymbol?: string;
  height?: number;
}

function buildFlowNodes(model: TxFlowGraphModel, selected: string | null, hovered: string | null): Node[] {
  return model.nodes.map((n) => {
    const isCenter = n.role === "sender";
    return {
      id: n.id,
      type: "txFlowNode",
      position: n.position,
      draggable: true,
      zIndex: 10,
      data: {
        node: n.nest,
        size: n.size,
        color: NODE_COLORS[n.category],
        glow: NODE_GLOW[n.category],
        showLabel: true,
        isSelected: selected === n.id,
        isHovered: hovered === n.id,
        isCenter,
        isRelated: false,
        isDimmed: false,
        isBundled: false,
        inBundleHighlight: false,
      },
      selected: selected === n.id,
    };
  });
}

function buildFlowEdges(model: TxFlowGraphModel, focus: string | null): Edge[] {
  return model.edges.map((e) => {
    const highlighted = focus != null && (e.source === focus || e.target === focus);
    const isCall = e.kind === "call";
    const data: TxFlowEdgeData = {
      kind: e.kind,
      amountText: e.amountText,
      tokenSymbol: e.tokenSymbol,
      tokenAddress: e.tokenAddress,
      direction: e.direction,
      laneOffset: e.laneOffset,
      highlighted,
    };
    return {
      id: e.id,
      type: "txFlowEdge",
      source: e.source,
      target: e.target,
      data,
      interactionWidth: 28,
      zIndex: highlighted ? 5 : isCall ? 1 : 2,
      markerEnd: {
        type: MarkerType.ArrowClosed,
        width: 14,
        height: 14,
        color: highlighted ? (isCall ? "#a78bfa" : "#22d3ee") : isCall ? "#7c6a9e" : "#6b7c93",
      },
    };
  });
}

function TxFlowCanvas({
  model,
  height,
}: {
  model: TxFlowGraphModel;
  height: number;
}) {
  const { fitView } = useReactFlow();
  const [selected, setSelected] = useState<string | null>(null);
  const [hovered, setHovered] = useState<string | null>(null);
  const structureKey = useMemo(
    () => `${model.nodes.map((n) => n.id).join(",")}|${model.edges.map((e) => e.id).join(",")}`,
    [model],
  );
  const structureKeyRef = useRef("");
  const fittedKeyRef = useRef("");

  const [nodes, setNodes] = useNodesState<Node>([]);
  const [edges, setEdges] = useEdgesState<Edge>([]);

  // Structure sync — preserve node positions + edge bend points.
  useEffect(() => {
    const structureChanged = structureKey !== structureKeyRef.current;
    structureKeyRef.current = structureKey;

    setNodes((prev) => {
      const layoutNodes = buildFlowNodes(model, selected, hovered);
      if (!structureChanged && prev.length) {
        const prevById = new Map(prev.map((n) => [n.id, n]));
        return layoutNodes.map((ln) => {
          const old = prevById.get(ln.id);
          if (!old) return ln;
          return {
            ...ln,
            position: old.position,
            dragging: old.dragging,
          };
        });
      }
      return layoutNodes;
    });

    setEdges((prev) => {
      const focus = (hovered ?? selected)?.toLowerCase() ?? null;
      const bendById = new Map<string, { x: number; y: number }>();
      if (!structureChanged) {
        for (const e of prev) {
          const bend = (e.data as TxFlowEdgeData | undefined)?.bendPoint;
          if (bend) bendById.set(e.id, bend);
        }
      }
      return buildFlowEdges(model, focus).map((le) => {
        const bend = bendById.get(le.id);
        if (!bend) return le;
        return {
          ...le,
          data: {
            ...(le.data as TxFlowEdgeData),
            bendPoint: bend,
          },
        };
      });
    });
  }, [model, structureKey, selected, hovered, setNodes, setEdges]);

  // Fit once per structure (don't fight bend/drag with continuous fitView prop).
  useEffect(() => {
    if (fittedKeyRef.current === structureKey) return;
    if (!model.nodes.length) return;
    fittedKeyRef.current = structureKey;
    const t = window.setTimeout(() => {
      fitView({ padding: 0.4, maxZoom: 1.1, duration: 220 });
    }, 40);
    return () => window.clearTimeout(t);
  }, [structureKey, model.nodes.length, fitView]);

  const onNodesChange = useCallback(
    (changes: NodeChange[]) => {
      setNodes((nds) => applyNodeChanges(changes, nds));
    },
    [setNodes],
  );

  const onEdgesChange = useCallback(
    (changes: EdgeChange[]) => {
      setEdges((eds) => applyEdgeChanges(changes, eds));
    },
    [setEdges],
  );

  const resetLayout = useCallback(() => {
    setSelected(null);
    setHovered(null);
    fittedKeyRef.current = "";
    setNodes(buildFlowNodes(model, null, null));
    setEdges(buildFlowEdges(model, null));
    requestAnimationFrame(() => {
      fitView({ padding: 0.4, maxZoom: 1.1, duration: 250 });
      fittedKeyRef.current = structureKey;
    });
  }, [model, structureKey, setNodes, setEdges, fitView]);

  return (
    <div
      className="nest-graph-canvas relative w-full overflow-visible rounded-lg border border-border bg-background/60"
      style={{ height }}
    >
      <div className="pointer-events-none absolute left-1/2 top-3 z-10 -translate-x-1/2">
        <span className="rounded-full bg-accent px-2.5 py-0.5 text-[10px] font-medium text-accent-foreground shadow-sm ring-1 ring-border/60">
          {model.methodLabel}
        </span>
      </div>

      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={txFlowNodeTypes}
        edgeTypes={txFlowEdgeTypes}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        fitViewOptions={{ padding: 0.4, maxZoom: 1.1 }}
        minZoom={0.15}
        maxZoom={2}
        nodesDraggable
        nodesConnectable={false}
        elementsSelectable
        edgesFocusable
        elevateEdgesOnSelect
        panOnDrag
        selectionOnDrag={false}
        proOptions={{ hideAttribution: true }}
        onNodeClick={(_e, node) => setSelected(node.id)}
        onNodeMouseEnter={(_e, node) => setHovered(node.id)}
        onNodeMouseLeave={() => setHovered(null)}
        onPaneClick={() => setSelected(null)}
        defaultEdgeOptions={{
          interactionWidth: 28,
        }}
      >
        <Background color="#1f2937" gap={20} />
        <Controls showInteractive={false} className="!bg-card !border-border" />
        <Panel position="top-right" className="m-2">
          <button
            type="button"
            onClick={resetLayout}
            title="Reset layout"
            className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-card/95 px-2.5 py-1.5 text-[11px] font-medium text-foreground shadow-sm transition-colors hover:bg-muted"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            Reset
          </button>
        </Panel>
      </ReactFlow>
    </div>
  );
}

/**
 * Nest Maps–style bubble graph for a single transaction: Sender / Recipient
 * hubs with intermediate participants and transfer edges labeled by amount.
 */
export function TxFlowGraph({
  from,
  to,
  createdContract,
  method,
  nativeValue,
  tokenTransfers,
  nativeSymbol = "ETH",
  height = 320,
}: TxFlowGraphProps) {
  const model = useMemo(
    () =>
      buildTxFlowGraph({
        from,
        to,
        createdContract,
        method,
        nativeValue,
        tokenTransfers,
        nativeSymbol,
      }),
    [from, to, createdContract, method, nativeValue, tokenTransfers, nativeSymbol],
  );

  if (model.nodes.length === 0) {
    return (
      <div
        className="flex items-center justify-center rounded-lg border border-border bg-background/60 text-sm text-muted-foreground"
        style={{ height }}
      >
        No participants to visualize
      </div>
    );
  }

  return (
    <div className="relative space-y-2">
      <ReactFlowProvider>
        <TxFlowCanvas model={model} height={height} />
      </ReactFlowProvider>

      {model.hiddenTransferCount > 0 && (
        <p className="text-center text-[11px] text-muted-foreground">
          +{model.hiddenTransferCount} more transfers in Asset movements
        </p>
      )}
    </div>
  );
}

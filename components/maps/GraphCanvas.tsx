"use client";

import { useCallback, useEffect, useRef } from "react";
import {
  Background,
  Controls,
  MarkerType,
  MiniMap,
  ReactFlow,
  applyEdgeChanges,
  applyNodeChanges,
  useEdgesState,
  useNodesState,
  useReactFlow,
  type Edge,
  type EdgeChange,
  type Node,
  type NodeChange,
  type NodeMouseHandler,
  type NodePositionChange,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { mapEdgeTypes } from "@/components/maps/edges/TransferEdge";
import { mapNodeTypes } from "@/components/maps/nodes";
import { resolveCircleOverlaps } from "@/lib/maps/collision";
import { NODE_COLORS } from "@/lib/maps/constants";
import { useNestGraphFlow } from "@/lib/maps/hooks/useNestGraph";
import { useNestMaps } from "@/lib/maps/hooks/useNestMapsStore";
import { Legend } from "./Legend";

/**
 * React Flow canvas — draggable bubbles with collision push-apart and bendable edges.
 */
export function GraphCanvas() {
  const {
    nodes: layoutNodes,
    edges: layoutEdges,
    structureKey,
  } = useNestGraphFlow();
  const [nodes, setNodes] = useNodesState<Node>([]);
  const [edges, setEdges] = useEdgesState<Edge>([]);
  const { selectNode, dispatch, loading, graph } = useNestMaps();
  const structureKeyRef = useRef("");
  const fittedKeyRef = useRef("");

  // Sync layout → local RF state without wiping user-dragged positions.
  useEffect(() => {
    const structureChanged = structureKey !== structureKeyRef.current;
    structureKeyRef.current = structureKey;

    setNodes((prev) => {
      const prevById = new Map(prev.map((n) => [n.id.toLowerCase(), n]));
      let next = layoutNodes.map((ln) => {
        const old = prevById.get(ln.id.toLowerCase());
        // On graph structure changes, take fresh organized layout positions.
        // Otherwise keep user-dragged positions.
        if (old && !structureChanged) {
          return {
            ...ln,
            position: old.position,
            dragging: old.dragging,
            selected: ln.selected,
          };
        }
        return ln;
      });

      if (structureChanged && next.length) {
        next = resolveCircleOverlaps(next, { iterations: 16, padding: 16 });
      }
      return next;
    });

    setEdges((prev) => {
      // Drop bends on graph structure changes so tree routing isn't overridden
      // by stale zig-zag control points from a prior layout.
      const bendById = new Map<string, { x: number; y: number }>();
      if (!structureChanged) {
        for (const e of prev) {
          const bend = (e.data as { bendPoint?: { x: number; y: number } } | undefined)
            ?.bendPoint;
          if (bend) bendById.set(e.id, bend);
        }
      }
      return layoutEdges.map((le) => {
        const bend = bendById.get(le.id);
        return {
          ...le,
          data: {
            ...(le.data as object),
            ...(bend ? { bendPoint: bend } : {}),
          },
        };
      });
    });
  }, [layoutNodes, layoutEdges, structureKey, setNodes, setEdges]);

  const onNodesChange = useCallback(
    (changes: NodeChange[]) => {
      setNodes((nds) => {
        let next = applyNodeChanges(changes, nds);

        const activeDrag = changes.find(
          (c): c is NodePositionChange =>
            c.type === "position" && Boolean(c.dragging) && Boolean(c.position),
        );

        if (activeDrag) {
          next = resolveCircleOverlaps(next, {
            pinnedIds: new Set([activeDrag.id]),
            iterations: 6,
            padding: 14,
          });
        } else if (changes.some((c) => c.type === "position" && c.dragging === false)) {
          next = resolveCircleOverlaps(next, { iterations: 12, padding: 14 });
        }

        return next;
      });
    },
    [setNodes],
  );

  const onEdgesChange = useCallback(
    (changes: EdgeChange[]) => {
      setEdges((eds) => applyEdgeChanges(changes, eds));
    },
    [setEdges],
  );

  const onNodeClick: NodeMouseHandler = useCallback(
    (_, node) => {
      selectNode(node.id);
    },
    [selectNode],
  );

  const onNodeMouseEnter: NodeMouseHandler = useCallback(
    (_, node) => {
      dispatch({ type: "HOVER_NODE", address: node.id });
    },
    [dispatch],
  );

  const onNodeMouseLeave: NodeMouseHandler = useCallback(() => {
    dispatch({ type: "HOVER_NODE", address: null });
  }, [dispatch]);

  const onPaneClick = useCallback(() => {
    dispatch({ type: "SELECT_NODE", address: null });
    dispatch({ type: "HIGHLIGHT_BUNDLE", bundleId: null });
  }, [dispatch]);

  return (
    <div className="relative h-full w-full nest-graph-canvas overflow-hidden">
      {/* Canvas ground — derived from theme tokens so every theme re-reads it */}
      <div
        aria-hidden
        className="pointer-events-none absolute inset-0 z-0"
        style={{
          background:
            "radial-gradient(ellipse 70% 55% at 50% 45%, hsl(var(--muted) / 0.45) 0%, transparent 70%)," +
            "linear-gradient(180deg, hsl(var(--background)) 0%, hsl(var(--card)) 100%)",
        }}
      />

      {loading && (
        <div className="absolute inset-0 z-10 flex items-center justify-center bg-background/55">
          <div className="flex flex-col items-center gap-3">
            <div className="h-8 w-8 motion-safe:animate-spin rounded-full border-2 border-primary border-t-transparent" />
            <p className="text-xs text-muted-foreground">Loading graph…</p>
          </div>
        </div>
      )}

      {!loading && !graph && (
        <div className="absolute inset-0 z-[5] flex items-center justify-center text-sm text-muted-foreground">
          Search an address or contract to begin investigation
        </div>
      )}

      <ReactFlow
        nodes={nodes}
        edges={edges}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        nodeTypes={mapNodeTypes}
        edgeTypes={mapEdgeTypes}
        onNodeClick={onNodeClick}
        onNodeMouseEnter={onNodeMouseEnter}
        onNodeMouseLeave={onNodeMouseLeave}
        onPaneClick={onPaneClick}
        nodesDraggable
        nodesConnectable={false}
        elementsSelectable
        panOnDrag
        selectionOnDrag={false}
        minZoom={0.15}
        maxZoom={2.5}
        proOptions={{ hideAttribution: true }}
        className="!bg-transparent"
        defaultEdgeOptions={{
          markerEnd: {
            type: MarkerType.ArrowClosed,
            width: 14,
            height: 14,
            color: "hsl(var(--graph-edge))",
          },
        }}
      >
        <FitViewOnStructure structureKey={structureKey} fittedKeyRef={fittedKeyRef} />
        <Background gap={28} size={1} color="hsl(var(--border) / 0.45)" />
        {/* Container chrome only — button skins come from the react-flow
            token overrides in globals.css. */}
        <Controls
          showInteractive={false}
          position="bottom-right"
          className="!m-3 !overflow-hidden !rounded-lg !border !border-border !bg-card !shadow-none"
        />
        <MiniMap
          nodeColor={(n) => (n.data as { color?: string }).color ?? NODE_COLORS.unknown}
          maskColor="hsl(var(--background) / 0.88)"
          position="bottom-left"
          pannable
          zoomable
          className="!m-3 !overflow-hidden"
        />
      </ReactFlow>

      <Legend />
    </div>
  );
}

function FitViewOnStructure({
  structureKey,
  fittedKeyRef,
}: {
  structureKey: string;
  fittedKeyRef: React.MutableRefObject<string>;
}) {
  const { fitView } = useReactFlow();

  useEffect(() => {
    if (!structureKey || fittedKeyRef.current === structureKey) return;
    const t = window.setTimeout(() => {
      void fitView({ padding: 0.25, maxZoom: 1.15, duration: 280 });
      fittedKeyRef.current = structureKey;
    }, 50);
    return () => window.clearTimeout(t);
  }, [structureKey, fitView, fittedKeyRef]);

  return null;
}

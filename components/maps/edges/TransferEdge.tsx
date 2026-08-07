"use client";

import { memo, useCallback, useRef, useState } from "react";
import {
  BaseEdge,
  EdgeLabelRenderer,
  useInternalNode,
  useReactFlow,
  useStore,
  type EdgeProps,
  type Node,
} from "@xyflow/react";
import { useNestMaps } from "@/lib/maps/hooks/useNestMapsStore";
import { routeBubbleEdge, type Point } from "@/lib/maps/edgeRouting";
import type { NestEdge } from "@/lib/maps/types";
import { cn } from "@/lib/utils";

export interface TransferEdgeData {
  /** Absent until `data` has been populated by the graph builder. */
  edge?: NestEdge;
  highlighted?: boolean;
  dimmed?: boolean;
  animate?: boolean;
  showTransferLabels?: boolean;
  /** Highway lane shift in px (left of travel). */
  laneOffset?: number;
  /** Which end is the branch root (high-degree / center). */
  hub?: "source" | "target" | null;
  /** Sector siblings that share the curved trunk. */
  siblingIds?: string[];
  /** Stable sector bisector (radians). */
  trunkAngle?: number | null;
  /** Mid-fork subgroup within the sector. */
  forkSiblingIds?: string[];
  /** Absolute flow-coordinate on-curve bend point (user-dragged). */
  bendPoint?: { x: number; y: number };
}

function bubbleCenter(node: {
  internals?: { positionAbsolute: { x: number; y: number } };
  positionAbsolute?: { x: number; y: number };
  position?: { x: number; y: number };
  data: unknown;
}): { cx: number; cy: number; r: number } {
  const size = Math.max(24, (node.data as { size?: number } | undefined)?.size ?? 48);
  const pos =
    node.internals?.positionAbsolute ??
    node.positionAbsolute ??
    node.position ??
    { x: 0, y: 0 };
  return {
    cx: pos.x + size / 2,
    cy: pos.y + size / 2,
    r: size / 2 - 1,
  };
}

function liveCenters(
  nodeLookup: Map<string, Node> | undefined,
  nodes: Node[],
  ids: string[],
): Point[] {
  if (!ids.length) return [];
  const want = new Set(ids.map((a) => a.toLowerCase()));
  const out: Point[] = [];
  for (const n of nodes) {
    if (!want.has(n.id.toLowerCase())) continue;
    const resolved = nodeLookup?.get(n.id) ?? n;
    const c = bubbleCenter(resolved as never);
    out.push({ x: c.cx, y: c.cy });
  }
  return out;
}

function directionStyle(direction: NestEdge["direction"] | undefined, highlighted: boolean) {
  if (highlighted) {
    return { stroke: "#22d3ee", glow: "rgba(34, 211, 238, 0.45)" };
  }
  if (direction === "in") {
    return { stroke: "#3ecf8e", glow: "rgba(62, 207, 142, 0.4)" };
  }
  if (direction === "out") {
    return { stroke: "#f0754a", glow: "rgba(240, 117, 74, 0.4)" };
  }
  return { stroke: "#6b7c93", glow: "rgba(107, 124, 147, 0.3)" };
}

function TransferEdgeComponent({
  id,
  source,
  target,
  sourceX,
  sourceY,
  targetX,
  targetY,
  data,
  style,
  markerEnd,
  selected,
}: EdgeProps) {
  const { openTokenView } = useNestMaps();
  const { setEdges, screenToFlowPosition } = useReactFlow();
  const sourceNode = useInternalNode(source);
  const targetNode = useInternalNode(target);
  const edgeData = data as TransferEdgeData | undefined;
  const bend = edgeData?.bendPoint;
  const laneOffset = edgeData?.laneOffset ?? 0;
  const hub = edgeData?.hub ?? null;
  const trunkAngle = edgeData?.trunkAngle ?? null;
  const siblingIds = edgeData?.siblingIds ?? [];
  const forkSiblingIds = edgeData?.forkSiblingIds ?? [];

  const rfNodes = useStore((s) => s.nodes);
  const nodeLookup = useStore((s) => s.nodeLookup as Map<string, Node> | undefined);
  const siblingCenters = liveCenters(nodeLookup, rfNodes, siblingIds);
  const forkSiblingCenters = liveCenters(nodeLookup, rfNodes, forkSiblingIds);

  const [hovered, setHovered] = useState(false);
  const draggingBend = useRef(false);

  let route;
  if (sourceNode && targetNode) {
    const s = bubbleCenter(sourceNode);
    const t = bubbleCenter(targetNode);
    route = routeBubbleEdge({
      sourceCenter: { x: s.cx, y: s.cy },
      targetCenter: { x: t.cx, y: t.cy },
      sourceRadius: s.r,
      targetRadius: t.r,
      bend: bend ?? null,
      laneOffset,
      hub,
      trunkAngle,
      siblingCenters,
      forkSiblingCenters,
    });
  } else {
    route = routeBubbleEdge({
      sourceCenter: { x: sourceX, y: sourceY },
      targetCenter: { x: targetX, y: targetY },
      sourceRadius: 8,
      targetRadius: 8,
      bend: bend ?? null,
      laneOffset,
      hub,
      trunkAngle,
      siblingCenters,
      forkSiblingCenters,
    });
  }

  const { path: edgePath, labelX, labelY, handleX, handleY } = route;

  const edge = edgeData?.edge;
  const symbol = edge?.tokenSymbol;
  const tokenAddress = edge?.tokenAddress;
  const txCount = edge?.txCount;
  const showTransferLabels = edgeData?.showTransferLabels !== false;
  const hasLabel = showTransferLabels && Boolean(symbol || txCount);
  const highlighted = Boolean(edgeData?.highlighted || selected);
  const dimmed = edgeData?.dimmed;
  const flowing = Boolean(edgeData?.animate);
  const { stroke, glow } = directionStyle(edge?.direction, highlighted);
  const canOpenToken = Boolean(
    (tokenAddress && tokenAddress !== "native" && /^0x[a-fA-F0-9]{40}$/.test(tokenAddress)) ||
      symbol,
  );

  const handleTokenClick = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();
      e.preventDefault();
      const dest =
        tokenAddress && /^0x[a-fA-F0-9]{40}$/.test(tokenAddress) ? tokenAddress : symbol;
      if (dest) void openTokenView(dest);
    },
    [tokenAddress, symbol, openTokenView],
  );

  const updateBend = useCallback(
    (point: { x: number; y: number } | null) => {
      setEdges((eds) =>
        eds.map((ed) => {
          if (ed.id !== id) return ed;
          const { bendPoint: _drop, ...rest } = ed.data ?? {};
          return { ...ed, data: point == null ? rest : { ...rest, bendPoint: point } };
        }),
      );
    },
    [id, setEdges],
  );

  const onBendPointerDown = useCallback(
    (e: React.PointerEvent) => {
      e.stopPropagation();
      e.preventDefault();
      draggingBend.current = true;
      (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);

      const onMove = (ev: PointerEvent) => {
        updateBend(screenToFlowPosition({ x: ev.clientX, y: ev.clientY }));
      };
      const onUp = () => {
        draggingBend.current = false;
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);

      updateBend(screenToFlowPosition({ x: e.clientX, y: e.clientY }));
    },
    [screenToFlowPosition, updateBend],
  );

  const onBendDoubleClick = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();
      e.preventDefault();
      updateBend(null);
    },
    [updateBend],
  );

  const showHandle = hovered || Boolean(bend) || Boolean(selected);
  const showGlow = hovered || highlighted;
  const opacity = dimmed ? 0.12 : highlighted ? 0.95 : hovered ? 0.88 : 0.68;

  return (
    <>
      <path
        d={edgePath}
        fill="none"
        stroke="transparent"
        strokeWidth={16}
        className="react-flow__edge-interaction"
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => {
          if (!draggingBend.current) setHovered(false);
        }}
      />

      {showGlow && (
        <path
          d={edgePath}
          className="nest-transfer-edge-glow"
          style={{
            stroke: glow,
            strokeWidth: highlighted ? 4.5 : 3.5,
            opacity: dimmed ? 0.04 : 0.35,
          }}
        />
      )}

      <BaseEdge
        id={id}
        path={edgePath}
        style={{
          ...style,
          stroke,
          strokeWidth: highlighted ? 1.85 : 1.4,
          opacity,
          strokeDasharray: flowing ? "6 5" : undefined,
          strokeDashoffset: flowing ? 0 : undefined,
        }}
        markerEnd={markerEnd}
        className={cn("nest-transfer-edge", flowing && "nest-edge-flowing")}
      />

      <EdgeLabelRenderer>
        {showHandle && (
          <div
            style={{
              transform: `translate(-50%, -50%) translate(${handleX}px,${handleY}px)`,
              pointerEvents: "all",
            }}
            className="nodrag nopan absolute"
            onPointerDown={onBendPointerDown}
            onDoubleClick={onBendDoubleClick}
            title="Drag to bend · double-click to reset"
          >
            <span
              className={cn(
                "flex h-2.5 w-2.5 cursor-grab items-center justify-center rounded-full border shadow-md active:cursor-grabbing",
                bend
                  ? "border-cyan-300/80 bg-cyan-400/90"
                  : "border-white/45 bg-white/70",
              )}
            />
          </div>
        )}
        {hasLabel && !dimmed && (
          <div
            style={{
              transform: `translate(-50%, -50%) translate(${labelX}px,${labelY + (showHandle ? 11 : 0)}px)`,
            }}
            className={cn(
              "absolute flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[9px] font-medium ring-1 backdrop-blur-sm transition-opacity duration-200",
              highlighted
                ? "bg-cyan-400/15 text-cyan-300 ring-cyan-400/30 opacity-100"
                : // Label ground rides --card so it sits on the token-derived
                  // canvas in every CORE theme (was hard-coded navy 222 28% 8%
                  // — Wave 6 debt closure; edge palette voice unchanged).
                  "bg-card/[0.88] text-white/55 ring-white/10 opacity-75",
            )}
          >
            {symbol && canOpenToken ? (
              <button
                type="button"
                onClick={handleTokenClick}
                className="nodrag nopan pointer-events-auto cursor-pointer font-semibold text-cyan-300 hover:underline"
                title={
                  tokenAddress
                    ? `Open ${symbol} contract view (${tokenAddress})`
                    : `Open ${symbol} contract view`
                }
              >
                {symbol}
              </button>
            ) : (
              <span className="pointer-events-none">{symbol}</span>
            )}
            {txCount ? (
              <span className="pointer-events-none">
                {symbol ? " · " : ""}
                {txCount}
              </span>
            ) : null}
          </div>
        )}
      </EdgeLabelRenderer>
    </>
  );
}

export const TransferEdge = memo(TransferEdgeComponent);

export const mapEdgeTypes = {
  transferEdge: TransferEdge,
};

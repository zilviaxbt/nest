"use client";

import { memo, useCallback, useRef, useState } from "react";
import {
  BaseEdge,
  EdgeLabelRenderer,
  useInternalNode,
  useReactFlow,
  type EdgeProps,
} from "@xyflow/react";
import { GripVertical } from "lucide-react";
import { routeBubbleEdge } from "@/lib/maps/edgeRouting";
import type { NestEdge } from "@/lib/maps/types";
import { TokenSymbolMenu } from "@/components/explorer/ui/TokenSymbolMenu";
import { cn } from "@/lib/utils";

export type TxFlowEdgeData = {
  kind?: "transfer" | "call";
  amountText: string;
  tokenSymbol: string;
  tokenAddress: string | null;
  direction?: NestEdge["direction"];
  laneOffset?: number;
  highlighted?: boolean;
  /** Absolute flow-coordinate bend point (user-dragged). */
  bendPoint?: { x: number; y: number };
  [key: string]: unknown;
};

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

function directionStyle(
  kind: TxFlowEdgeData["kind"],
  direction: NestEdge["direction"] | undefined,
  highlighted: boolean,
) {
  if (kind === "call") {
    return highlighted
      ? { stroke: "#a78bfa", glow: "rgba(167, 139, 250, 0.4)" }
      : { stroke: "#7c6a9e", glow: "rgba(124, 106, 158, 0.3)" };
  }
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

function TxFlowEdgeComponent({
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
  const { setEdges, screenToFlowPosition } = useReactFlow();
  const sourceNode = useInternalNode(source);
  const targetNode = useInternalNode(target);
  const edgeData = data as TxFlowEdgeData | undefined;
  const laneOffset = edgeData?.laneOffset ?? 0;
  const bend = edgeData?.bendPoint;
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
      hub: null,
      trunkAngle: null,
      siblingCenters: [],
      forkSiblingCenters: [],
    });
  } else {
    route = routeBubbleEdge({
      sourceCenter: { x: sourceX, y: sourceY },
      targetCenter: { x: targetX, y: targetY },
      sourceRadius: 8,
      targetRadius: 8,
      bend: bend ?? null,
      laneOffset,
      hub: null,
      trunkAngle: null,
      siblingCenters: [],
      forkSiblingCenters: [],
    });
  }

  const { path: edgePath, labelX, labelY, handleX, handleY } = route;
  const isCall = edgeData?.kind === "call";
  const highlighted = Boolean(edgeData?.highlighted || selected || hovered);
  const { stroke, glow } = directionStyle(edgeData?.kind, edgeData?.direction, highlighted);
  const amountText = edgeData?.amountText ?? "";
  const tokenSymbol = edgeData?.tokenSymbol ?? "";
  const tokenAddress = edgeData?.tokenAddress ?? null;
  const showHandle = true; // always show — tx flow edges are few and need discoverability

  const updateBend = useCallback(
    (point: { x: number; y: number } | null) => {
      setEdges((eds) =>
        eds.map((ed) => {
          if (ed.id !== id) return ed;
          const prev = (ed.data ?? {}) as TxFlowEdgeData;
          const { bendPoint: _drop, ...rest } = prev;
          return {
            ...ed,
            data: point == null ? { ...rest } : { ...rest, bendPoint: point },
          };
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
      setHovered(true);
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

  return (
    <>
      {/* Wide hit target — RF edges are otherwise hard to grab */}
      <path
        d={edgePath}
        fill="none"
        stroke="transparent"
        strokeWidth={28}
        className="react-flow__edge-interaction"
        style={{ pointerEvents: "stroke", cursor: "pointer" }}
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => {
          if (!draggingBend.current) setHovered(false);
        }}
        onPointerDown={onBendPointerDown}
      />

      {/* Soft glowing underlay — always on for transfers so flow feels energized */}
      {!isCall && (
        <path
          d={edgePath}
          className="nest-transfer-edge-glow tx-flow-energy-glow"
          style={{
            stroke: glow,
            strokeWidth: highlighted || hovered ? 6 : 4.5,
            opacity: highlighted || hovered ? 0.45 : 0.28,
            pointerEvents: "none",
          }}
        />
      )}
      {(isCall && (highlighted || hovered)) && (
        <path
          d={edgePath}
          className="nest-transfer-edge-glow"
          style={{
            stroke: glow,
            strokeWidth: 3.5,
            opacity: 0.3,
            pointerEvents: "none",
          }}
        />
      )}

      <BaseEdge
        id={id}
        path={edgePath}
        style={{
          ...style,
          stroke,
          strokeWidth: isCall ? (highlighted ? 1.6 : 1.25) : highlighted ? 2.2 : 1.7,
          opacity: isCall ? (highlighted ? 0.85 : 0.55) : highlighted ? 0.98 : 0.88,
          strokeDasharray: isCall ? "5 4" : "7 5",
          strokeDashoffset: 0,
          pointerEvents: "none",
        }}
        markerEnd={markerEnd}
        className={cn(
          "nest-transfer-edge",
          !isCall && "nest-edge-flowing tx-flow-energy",
          isCall && "tx-flow-call-dash",
        )}
      />

      <EdgeLabelRenderer>
        {showHandle && (
          <div
            style={{
              transform: `translate(-50%, -50%) translate(${handleX}px,${handleY - 14}px)`,
              pointerEvents: "all",
              zIndex: 30,
            }}
            className="nodrag nopan absolute"
            onPointerDown={onBendPointerDown}
            onDoubleClick={onBendDoubleClick}
            onMouseEnter={() => setHovered(true)}
            title="Drag to reshape · double-click to reset curve"
          >
            <span
              className={cn(
                "flex h-5 w-5 cursor-grab items-center justify-center rounded-full border shadow-md active:cursor-grabbing",
                bend
                  ? "border-cyan-300/90 bg-cyan-400 text-[hsl(222_40%_8%)]"
                  : isCall
                    ? "border-violet-300/50 bg-violet-400/80 text-[hsl(222_40%_8%)]"
                    : "border-white/50 bg-white/85 text-slate-700",
              )}
            >
              <GripVertical className="h-3 w-3" />
            </span>
          </div>
        )}
        {isCall ? (
          <div
            style={{
              transform: `translate(-50%, -50%) translate(${labelX}px,${labelY + 12}px)`,
              pointerEvents: "none",
              zIndex: 20,
            }}
            className={cn(
              "absolute rounded-md px-1.5 py-0.5 text-[10px] font-medium ring-1 backdrop-blur-sm",
              highlighted
                ? "bg-violet-400/15 text-violet-200 ring-violet-400/30"
                : "bg-[hsl(222_28%_8%/0.92)] text-violet-200/70 ring-violet-400/15",
            )}
            title="Contract call — not a token transfer"
          >
            call
          </div>
        ) : (
          (amountText || tokenSymbol) && (
            <div
              style={{
                transform: `translate(-50%, -50%) translate(${labelX}px,${labelY + 12}px)`,
                pointerEvents: "all",
                zIndex: 20,
              }}
              className={cn(
                "nodrag nopan absolute flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-medium ring-1 backdrop-blur-sm",
                highlighted
                  ? "bg-cyan-400/15 text-cyan-200 ring-cyan-400/30"
                  : "bg-[hsl(222_28%_8%/0.92)] text-white/80 ring-white/10",
              )}
              onMouseEnter={() => setHovered(true)}
              onMouseLeave={() => {
                if (!draggingBend.current) setHovered(false);
              }}
              onClick={(e) => e.stopPropagation()}
              onMouseDown={(e) => e.stopPropagation()}
            >
              {amountText ? <span className="tabular-nums">{amountText}</span> : null}
              {tokenAddress ? (
                <TokenSymbolMenu
                  address={tokenAddress}
                  symbol={tokenSymbol}
                  className={highlighted ? "text-cyan-300" : "text-amber-300/90"}
                />
              ) : (
                <span className={highlighted ? "text-cyan-300" : "text-amber-300/90"}>{tokenSymbol}</span>
              )}
            </div>
          )
        )}
      </EdgeLabelRenderer>
    </>
  );
}

export const TxFlowEdge = memo(TxFlowEdgeComponent);

export const txFlowEdgeTypes = {
  txFlowEdge: TxFlowEdge,
};

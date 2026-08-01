"use client";

import { memo } from "react";
import { BaseEdge, getSmoothStepPath, type EdgeProps } from "@xyflow/react";

export interface WarRoomEdgeData extends Record<string, unknown> {
  /** Live data path — dashed drift. Idle/dormant edges are static faint dashes. */
  active?: boolean;
}

/**
 * Schematic flow edge. Motion is owned by the `.warroom-edge-active` keyframes
 * shipped in a <style> tag by WarRoomClient (globals.css stays untouched —
 * in-flight landing work).
 */
function WarRoomEdgeComponent({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  data,
}: EdgeProps) {
  const [path] = getSmoothStepPath({
    sourceX,
    sourceY,
    targetX,
    targetY,
    sourcePosition,
    targetPosition,
    borderRadius: 12,
  });
  const active = Boolean((data as WarRoomEdgeData | undefined)?.active);

  return (
    <BaseEdge
      id={id}
      path={path}
      className={active ? "warroom-edge-active" : undefined}
      style={{
        stroke: active ? "hsl(var(--primary) / 0.5)" : "hsl(var(--muted-foreground) / 0.2)",
        strokeWidth: active ? 1.5 : 1.1,
        strokeDasharray: active ? "7 5" : "3 6",
        strokeLinecap: "round",
        fill: "none",
      }}
    />
  );
}

export const WarRoomEdge = memo(WarRoomEdgeComponent);

export const warRoomEdgeTypes = {
  warroomEdge: WarRoomEdge,
};

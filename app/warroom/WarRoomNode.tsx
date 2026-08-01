"use client";

import { memo } from "react";
import { Handle, Position, type NodeProps } from "@xyflow/react";

import { cn } from "@/lib/utils";
import type { NodeStatus } from "@/lib/warroom/health";

export interface WarRoomStatLine {
  label: string;
  value: string;
  tone?: "default" | "warn" | "alert";
}

export interface WarRoomNodeData extends Record<string, unknown> {
  title: string;
  subtitle?: string;
  stats: WarRoomStatLine[];
  status: NodeStatus;
  statusText: string;
  alertCount: number;
  /** Dormant outline card (the waiting archive-node slot). */
  ghost?: boolean;
}

/** Health tint = border/text shift only. No blobs, no pulsing dots. */
const STATUS_BORDER: Record<NodeStatus, string> = {
  ok: "border-border",
  warn: "border-amber-500/40",
  alert: "border-destructive/50",
  down: "border-border/60",
  standby: "border-border/70",
};

const STATUS_TEXT: Record<NodeStatus, string> = {
  ok: "text-muted-foreground",
  warn: "text-amber-400",
  alert: "text-destructive",
  down: "text-muted-foreground",
  standby: "text-muted-foreground",
};

const VALUE_TONE: Record<NonNullable<WarRoomStatLine["tone"]>, string> = {
  default: "text-foreground",
  warn: "text-amber-400",
  alert: "text-destructive",
};

function WarRoomNodeComponent({ data, selected }: NodeProps) {
  const d = data as unknown as WarRoomNodeData;
  const dormant = d.ghost || d.status === "standby";

  return (
    <div
      className={cn(
        "w-[200px] cursor-pointer rounded-xl border px-3 py-2.5 transition-colors",
        dormant ? "border-dashed bg-card/20" : "bg-card/50",
        STATUS_BORDER[d.status],
        selected && "ring-1 ring-primary/40",
      )}
    >
      <div className="flex items-baseline justify-between gap-2">
        <span
          className={cn(
            "truncate text-xs font-medium",
            dormant || d.status === "down" ? "text-muted-foreground" : "text-foreground",
          )}
        >
          {d.title}
        </span>
        <span className={cn("shrink-0 text-[10px]", STATUS_TEXT[d.status])}>{d.statusText}</span>
      </div>

      {d.subtitle && <p className="mt-0.5 text-[10px] leading-snug text-muted-foreground">{d.subtitle}</p>}

      {d.stats.length > 0 && (
        <dl className="mt-2 space-y-1">
          {d.stats.map((s) => (
            <div key={s.label} className="flex items-baseline justify-between gap-2 text-[11px]">
              <dt className="text-muted-foreground">{s.label}</dt>
              <dd className={cn("tabular-nums", VALUE_TONE[s.tone ?? "default"])}>{s.value}</dd>
            </div>
          ))}
        </dl>
      )}

      {d.alertCount > 0 && (
        <p className={cn("mt-1.5 text-[10px]", STATUS_TEXT[d.status === "ok" ? "warn" : d.status])}>
          {d.alertCount} {d.alertCount === 1 ? "alert" : "alerts"}
        </p>
      )}

      {/* Invisible attachment points — the schematic's lines, not UI affordances. */}
      <Handle type="target" position={Position.Left} className="!h-1 !w-1 !min-h-0 !min-w-0 !border-0 !bg-transparent" />
      <Handle type="source" position={Position.Right} className="!h-1 !w-1 !min-h-0 !min-w-0 !border-0 !bg-transparent" />
    </div>
  );
}

export const WarRoomNode = memo(WarRoomNodeComponent);

export const warRoomNodeTypes = {
  warroomNode: WarRoomNode,
};

"use client";

import { memo } from "react";
import { Handle, Position, type NodeProps } from "@xyflow/react";
import { LABEL_DISPLAY } from "@/lib/maps/constants";
import { shortenAddress } from "@/lib/maps/format";
import type { NestNode } from "@/lib/maps/types";
import { cn } from "@/lib/utils";

export interface MapNodeData {
  node: NestNode;
  size: number;
  color: string;
  glow: string;
  showLabel: boolean;
  isSelected: boolean;
  isHovered: boolean;
  isCenter: boolean;
  isRelated: boolean;
  isDimmed: boolean;
  isBundled: boolean;
  inBundleHighlight: boolean;
}

function NodeIcon({ category }: { category: NestNode["category"] }) {
  const cls = "h-[42%] w-[42%]";
  switch (category) {
    case "liquidity_pool":
      return (
        <svg className={cls} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75">
          <circle cx="12" cy="12" r="3" />
          <circle cx="12" cy="12" r="7" opacity="0.55" />
          <circle cx="12" cy="12" r="10" opacity="0.25" />
        </svg>
      );
    case "token_contract":
      return (
        <svg className={cls} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75">
          <rect x="5" y="5" width="14" height="14" rx="3" />
          <path d="M9 12h6M12 9v6" />
        </svg>
      );
    case "exchange":
      return (
        <svg className={cls} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75">
          <path d="M4 8h12l-2-2M20 16H8l2 2" />
          <path d="M7 12a5 5 0 0 0 5 5h1M17 12a5 5 0 0 0-5-5h-1" opacity="0.7" />
        </svg>
      );
    case "bridge":
      return (
        <svg className={cls} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75">
          <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
          <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
        </svg>
      );
    default:
      return (
        <svg className={cls} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75">
          <circle cx="12" cy="9" r="3.5" />
          <path d="M5.5 19a6.5 6.5 0 0 1 13 0" />
        </svg>
      );
  }
}

function BaseMapNode({ data }: NodeProps) {
  const d = data as unknown as MapNodeData;
  const {
    node,
    size,
    color,
    glow,
    showLabel,
    isSelected,
    isHovered,
    isRelated,
    isDimmed,
    isBundled,
    inBundleHighlight,
  } = d;
  const label = node.nickname ?? (node.label ? LABEL_DISPLAY[node.label] : null);
  const accent =
    isSelected || isRelated || inBundleHighlight ? "#22d3ee" : color;
  const dashed =
    node.category === "token_contract" ||
    node.category === "liquidity_pool" ||
    node.category === "exchange" ||
    isBundled;

  return (
    <div
      className={cn(
        "group relative flex cursor-grab flex-col items-center active:cursor-grabbing",
        isDimmed && "opacity-35",
      )}
      style={{
        width: size,
        height: size,
        // Avoid CSS transform transitions — they fight React Flow drag positioning.
        transform: isSelected ? "scale(1.08)" : isHovered ? "scale(1.04)" : undefined,
      }}
    >
      {/* Centered invisible handles — TransferEdge routes rim-to-rim itself. */}
      <Handle
        type="target"
        position={Position.Top}
        className="!pointer-events-none !h-1 !w-1 !opacity-0"
        style={{ left: "50%", top: "50%", transform: "translate(-50%, -50%)" }}
      />
      <Handle
        type="source"
        position={Position.Bottom}
        className="!pointer-events-none !h-1 !w-1 !opacity-0"
        style={{ left: "50%", top: "50%", transform: "translate(-50%, -50%)" }}
      />
      <div
        className={cn(
          "relative flex items-center justify-center rounded-full transition-all duration-300",
          // Ring offset fakes the canvas behind the node — it must follow the
          // canvas ground, which Wave 4 re-derived from tokens (GraphCanvas
          // starts its gradient at --background).
          (isSelected || inBundleHighlight) && "ring-2 ring-cyan-300/70 ring-offset-2 ring-offset-background",
        )}
        style={{
          width: size,
          height: size,
          // Outer stop is the node's GROUND, not palette voice — it follows
          // the canvas (GraphCanvas gradients --background → --card), so CORE
          // themes read through. Was the old hard-coded navy `222 30% 8%`
          // (Wave 6 debt closure; the accent/glow palette stays verbatim).
          background: `radial-gradient(circle at 35% 30%, ${accent}55 0%, ${accent}18 45%, hsl(var(--card) / 0.85) 100%)`,
          border: `${dashed ? "1.5px dashed" : "1.5px solid"} ${
            isSelected || isHovered || inBundleHighlight ? accent : `${accent}66`
          }`,
          boxShadow:
            isHovered || isSelected || inBundleHighlight
              ? `0 0 28px ${glow}, 0 0 56px ${accent}44, inset 0 0 20px ${accent}22`
              : `0 0 14px ${glow}, inset 0 0 12px ${accent}14`,
          color: accent,
        }}
      >
        <NodeIcon category={node.category} />
        {isBundled && (
          <span className="absolute -top-0.5 -right-0.5 h-3 w-3 rounded-full bg-amber-400 ring-2 ring-background shadow-[0_0_8px_rgba(251,191,36,0.8)]" />
        )}
      </div>
      {showLabel && (
        <div className="pointer-events-none absolute left-1/2 top-full mt-1.5 w-[128px] -translate-x-1/2 text-center">
          {label && (
            <p className="truncate text-[10px] font-semibold text-white/85">{label}</p>
          )}
          <p className="truncate font-mono text-[9px] text-white/40">
            {shortenAddress(node.address, 4, 4)}
          </p>
        </div>
      )}
    </div>
  );
}

export const WalletNode = memo(BaseMapNode);
export const TokenNode = memo(BaseMapNode);
export const PoolNode = memo(BaseMapNode);

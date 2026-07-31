"use client";

import { timeAgo, formatTimestamp } from "@/lib/explorer/format";
import { formatAbsoluteTime, useAgeTick, useTimeDisplayMode } from "@/lib/explorer/time-display";
import { cn } from "@/lib/utils";

/**
 * Time display that follows the shared age ⇄ absolute toggle (TimeModeHeader).
 * In age mode it live-ticks off ONE shared module-level interval no matter how
 * many instances are on the page; the tooltip always carries the other
 * representation so neither mode loses information.
 * Client-only to avoid SSR hydration drift.
 */
export function BlockAge({ ts, className }: { ts: number | null | undefined; className?: string }) {
  const mode = useTimeDisplayMode();
  const absolute = mode === "absolute";
  useAgeTick(!absolute && ts != null);
  return (
    <span
      className={cn(absolute && "whitespace-nowrap tabular-nums", className)}
      title={absolute ? timeAgo(ts) : formatTimestamp(ts)}
      suppressHydrationWarning
    >
      {absolute ? formatAbsoluteTime(ts) : timeAgo(ts)}
    </span>
  );
}

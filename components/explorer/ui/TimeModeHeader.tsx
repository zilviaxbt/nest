"use client";

import { ArrowLeftRight } from "lucide-react";
import { toggleTimeDisplayMode, useTimeDisplayMode } from "@/lib/explorer/time-display";
import { cn } from "@/lib/utils";

/**
 * Clickable time-column header. Shows the current display mode and, on click,
 * flips every time cell across the explorer between relative age and absolute
 * local time (persisted in localStorage via the shared time-display store).
 *
 * Drop inside a `<th>`; it inherits the header row's type scale.
 */
export function TimeModeHeader({
  ageLabel = "Age",
  absoluteLabel = "Date & time",
  className,
}: {
  /** Label while showing relative ages (e.g. "Age", "Last seen"). */
  ageLabel?: string;
  /** Label while showing absolute local times. */
  absoluteLabel?: string;
  className?: string;
}) {
  const mode = useTimeDisplayMode();
  const showingAge = mode === "age";
  return (
    <button
      type="button"
      onClick={toggleTimeDisplayMode}
      title={
        showingAge
          ? "Showing relative age — click to show local date & time"
          : "Showing local date & time — click to show relative age"
      }
      // Column-header furniture: rides the host Th's .terminal-title voice —
      // same 0.1em tracking so the toggle blends with sibling headers.
      className={cn(
        "inline-flex cursor-pointer items-center gap-1 font-medium uppercase tracking-[0.1em] text-muted-foreground transition-colors duration-150 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
        className,
      )}
    >
      <span className="underline decoration-dotted decoration-muted-foreground/60 underline-offset-2">
        {showingAge ? ageLabel : absoluteLabel}
      </span>
      <ArrowLeftRight className="h-2.5 w-2.5 opacity-70" aria-hidden />
    </button>
  );
}

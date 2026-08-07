"use client";

import { useEffect, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";

/**
 * Copy-ack micro-button for mono address/hash cells (docs/AURORA.md →
 * Typography: middle-ellipsis mono truncation always ships with a working
 * copy). The ack is the icon swapping to a check for 1.5s — no toast for
 * micro-copies. Shared by the INTEL sibling routes (live-feed,
 * bridge-monitor); the explorer keeps its own equivalent.
 */
export function CopyAckButton({
  value,
  label,
  className = "",
}: {
  value: string;
  /** Accessible name, e.g. "Copy transaction hash". */
  label?: string;
  className?: string;
}) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    []
  );

  return (
    <button
      type="button"
      aria-label={label ?? "Copy to clipboard"}
      title={label ?? "Copy"}
      onClick={async (e) => {
        e.preventDefault();
        e.stopPropagation();
        try {
          await navigator.clipboard.writeText(value);
          setCopied(true);
          if (timer.current) clearTimeout(timer.current);
          timer.current = setTimeout(() => setCopied(false), 1500);
        } catch {
          /* clipboard unavailable */
        }
      }}
      className={`inline-flex shrink-0 items-center justify-center rounded p-1 text-muted-foreground/40 transition-colors duration-150 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${className}`}
    >
      {copied ? (
        <Check className="h-3 w-3 text-success" />
      ) : (
        <Copy className="h-3 w-3" />
      )}
    </button>
  );
}

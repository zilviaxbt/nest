"use client";

import { useEffect, useRef, useState } from "react";
import { copyText } from "@/lib/clipboard";
import { Check, Copy } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * The canonical copy-ack micro-button for mono address/hash cells
 * (docs/AURORA.md → Typography: middle-ellipsis mono truncation always ships
 * with a working copy). The ack is the icon swapping to a check for 1.5s —
 * no toast for micro-copies; press ack rides the motion table's 120ms
 * translate where a call site opts in.
 *
 * Wave 6 debt closure: the explorer's CopyButton and the Nestfolio inline
 * copy button consolidated here — one implementation, two visual presets so
 * nothing on screen changed:
 *  - "faint" (default): 12px icon, faint ink, primary hover — the INTEL
 *    grammar (live-feed, bridge-monitor, social panels).
 *  - "quiet": 14px icon, muted ink, foreground hover — the explorer grammar
 *    (detail pages, AddressChip, Nestfolio address bar).
 */
const VARIANTS = {
  faint: {
    button: "p-1 text-muted-foreground/40 hover:text-primary",
    icon: "h-3 w-3",
  },
  quiet: {
    button: "p-0.5 text-muted-foreground hover:text-foreground",
    icon: "h-3.5 w-3.5",
  },
} as const;

export function CopyAckButton({
  value,
  label,
  className,
  variant = "faint",
}: {
  value: string;
  /** Accessible name, e.g. "Copy transaction hash". */
  label?: string;
  className?: string;
  variant?: keyof typeof VARIANTS;
}) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    []
  );

  const look = VARIANTS[variant];

  return (
    <button
      type="button"
      aria-label={label ?? "Copy to clipboard"}
      title={label ?? "Copy"}
      onClick={async (e) => {
        e.preventDefault();
        e.stopPropagation();
        try {
          await copyText(value);
          setCopied(true);
          if (timer.current) clearTimeout(timer.current);
          timer.current = setTimeout(() => setCopied(false), 1500);
        } catch {
          /* clipboard unavailable */
        }
      }}
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
        look.button,
        className
      )}
    >
      {copied ? (
        <Check className={cn(look.icon, "text-success")} />
      ) : (
        <Copy className={look.icon} />
      )}
    </button>
  );
}

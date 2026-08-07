"use client";

import { useEffect, useId, useRef, useState } from "react";
import Link from "next/link";
import { BarChart2, Info, Share2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { explorerFlags } from "@/lib/explorer/flags";

/**
 * Clickable token symbol that opens a small menu with explorer + chart links.
 * The symbol itself is an <a> to the explorer page so right-click / Ctrl/Cmd-click /
 * middle-click open that destination; unmodified left-click toggles the menu.
 * Menu items are real links so they also support open-in-new-tab.
 */
export function TokenSymbolMenu({
  address,
  symbol,
  className,
  mono = false,
}: {
  address: string;
  symbol: string;
  className?: string;
  /** True when `symbol` is a shortened address — addresses stay mono. */
  mono?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const infoHref = `/explorer/token/${address}`;
  const chartHref = `/token/${encodeURIComponent(address)}`;
  const mapsHref = `/nestmaps?token=${encodeURIComponent(address)}&mode=token`;
  const showMaps = explorerFlags.graph;

  useEffect(() => {
    if (!open) return;
    function onDoc(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") setOpen(false);
    }
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div ref={ref} className={cn("relative inline-flex", className)}>
      <Link
        href={infoHref}
        title={address}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={(e) => {
          e.stopPropagation();
          if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
          e.preventDefault();
          setOpen((v) => !v);
        }}
        onMouseDown={(e) => e.stopPropagation()}
        className={cn(
          "transition-colors hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
          mono ? "font-mono" : "font-sans",
        )}
      >
        {symbol}
      </Link>
      {open ? (
        <div
          id={menuId}
          role="menu"
          className="l2-cast animate-dropdown-in absolute right-0 top-full z-50 mt-1 min-w-[148px] overflow-hidden rounded border border-border bg-popover p-1"
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
        >
          <Link
            href={infoHref}
            role="menuitem"
            onClick={(e) => {
              e.stopPropagation();
              setOpen(false);
            }}
            className="flex items-center gap-2 rounded px-2.5 py-1.5 text-xs text-foreground transition-colors duration-150 hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            <Info className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            View info
          </Link>
          <Link
            href={chartHref}
            role="menuitem"
            onClick={(e) => {
              e.stopPropagation();
              setOpen(false);
            }}
            className="flex items-center gap-2 rounded px-2.5 py-1.5 text-xs text-foreground transition-colors duration-150 hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            <BarChart2 className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            View chart
          </Link>
          {showMaps ? (
            <Link
              href={mapsHref}
              role="menuitem"
              onClick={(e) => {
                e.stopPropagation();
                setOpen(false);
              }}
              className="flex items-center gap-2 rounded px-2.5 py-1.5 text-xs text-foreground transition-colors duration-150 hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
            >
              <Share2 className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              View Maps
            </Link>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

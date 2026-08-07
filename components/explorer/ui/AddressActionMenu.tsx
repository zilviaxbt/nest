"use client";

import { useEffect, useId, useRef, useState } from "react";
import Link from "next/link";
import { Info, Share2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { explorerFlags } from "@/lib/explorer/flags";

export type AddressActionKind = "address" | "contract" | "token";

/**
 * Clickable address/label that opens View info + View Maps.
 * Real <a> tags so right-click / Ctrl/Cmd-click / open-in-new-tab work.
 */
export function AddressActionMenu({
  address,
  label,
  kind = "address",
  className,
  /** When true, render only the menu panel (e.g. NodeToolbar). */
  open: controlledOpen,
  onOpenChange,
  panelOnly = false,
}: {
  address: string;
  label?: string;
  kind?: AddressActionKind;
  className?: string;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  panelOnly?: boolean;
}) {
  const [internalOpen, setInternalOpen] = useState(false);
  const open = controlledOpen ?? internalOpen;
  const setOpen = onOpenChange ?? setInternalOpen;
  const ref = useRef<HTMLDivElement>(null);
  const menuId = useId();

  const infoHref =
    kind === "token"
      ? `/explorer/token/${address}`
      : kind === "contract"
        ? `/explorer/contract/${address}`
        : `/explorer/address/${address}`;
  const mapsHref =
    kind === "token"
      ? `/nestmaps?token=${encodeURIComponent(address)}&mode=token`
      : `/nestmaps?address=${encodeURIComponent(address)}&mode=wallet`;
  const showMaps = explorerFlags.graph;

  useEffect(() => {
    if (!open || panelOnly) return;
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
  }, [open, panelOnly, setOpen]);

  const menu = (
    <div
      id={menuId}
      role="menu"
      className="l2-cast animate-dropdown-in min-w-[148px] overflow-hidden rounded border border-border bg-popover p-1"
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
  );

  if (panelOnly) {
    return open ? <div className={cn("nodrag nopan", className)}>{menu}</div> : null;
  }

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
          setOpen(!open);
        }}
        className={cn(
          "transition-colors hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
          label ? "font-sans" : "font-mono",
        )}
      >
        {label ?? address}
      </Link>
      {open ? <div className="absolute right-0 top-full z-50 mt-1">{menu}</div> : null}
    </div>
  );
}

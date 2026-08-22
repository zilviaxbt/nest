"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { CommandPalette } from "./CommandPalette";
import { PALETTE_OPEN_EVENT } from "./palette-data";

/**
 * The header's Command Palette trigger (docs/AURORA.md → "Navigation shell"
 * HEADER): a bordered input-look button reading "/ Search pairs, wallets,
 * txs… ⌘K" that replaces SearchBox as the front door. The palette itself is
 * an L3 overlay owned here so it opens from anywhere: the trigger click,
 * ⌘/Ctrl+K (toggle), or "/" outside editable fields — "/" seeds the route
 * jump per the prefix grammar. Focus returns to wherever it was on close.
 */

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

export function PaletteTrigger() {
  const [open, setOpen] = useState(false);
  const [initialQuery, setInitialQuery] = useState("");
  // Rendered statically for SSR; corrected to the real platform after mount.
  const [modKeyLabel, setModKeyLabel] = useState("⌘K");
  const openedFromRef = useRef<HTMLElement | null>(null);
  const openRef = useRef(open);
  openRef.current = open;

  useEffect(() => {
    const ua = `${navigator.platform ?? ""} ${navigator.userAgent ?? ""}`;
    if (!/mac|iphone|ipad|ipod/i.test(ua)) setModKeyLabel("Ctrl K");
  }, []);

  const openPalette = useCallback((seed = "") => {
    openedFromRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setInitialQuery(seed);
    setOpen(true);
  }, []);

  const closePalette = useCallback(() => {
    setOpen(false);
    openedFromRef.current?.focus();
    openedFromRef.current = null;
  }, []);

  // Global shortcuts. While open, the palette's own trapped keydown handles
  // ⌘K/Escape; these only fire when nothing inside the dialog has focus.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        if (openRef.current) closePalette();
        else openPalette("");
        return;
      }
      if (
        e.key === "/" &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        !openRef.current &&
        !isEditableTarget(e.target)
      ) {
        e.preventDefault();
        openPalette("/");
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [openPalette, closePalette]);

  // Shell-wide open bridge — the mobile tab bar's More tab dispatches this
  // (it cannot reach the trigger's local state from the bottom bar).
  useEffect(() => {
    const onOpen = () => {
      if (!openRef.current) openPalette("");
    };
    window.addEventListener(PALETTE_OPEN_EVENT, onOpen);
    return () => window.removeEventListener(PALETTE_OPEN_EVENT, onOpen);
  }, [openPalette]);

  return (
    <div className="flex w-full items-center">
      {/* Mobile: a compact input-look pill IN the bar, between the brand and
          the bell (owner ruling 2026-08-21, third pass -- the icon read as
          chrome, the second-row bar cost a row; this is the explorer voice
          shrunk to the header's h-8 control height). The header grid's
          middle column carries it; min-w-0 + truncate absorb whatever width
          the action cluster leaves on any phone. */}
      <button
        type="button"
        onClick={() => openPalette("")}
        aria-label="Search"
        aria-haspopup="dialog"
        aria-expanded={open}
        className="flex h-8 w-full min-w-0 items-center gap-2 rounded border border-border bg-input px-2.5 font-mono text-[12px] text-muted-foreground transition-colors duration-150 hover:border-primary/40 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 md:hidden"
      >
        <svg
          className="h-3.5 w-3.5 shrink-0"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          aria-hidden
        >
          <circle cx="11" cy="11" r="8" />
          <path d="M21 21l-4.3-4.3" />
        </svg>
        <span className="truncate">Search anything, tokens, wallets, txs…</span>
      </button>

      {/* Desktop: the input-look front door. */}
      <button
        type="button"
        onClick={() => openPalette("")}
        aria-label="Open command palette"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-keyshortcuts="Control+K Meta+K"
        className="hidden h-8 w-full items-center gap-2 rounded-md border border-border bg-muted/40 px-2.5 text-xs text-muted-foreground transition-colors duration-150 hover:border-foreground/25 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 md:flex"
      >
        <kbd className="shrink-0 rounded border border-border bg-card/60 px-1 font-mono text-[10px] leading-4 text-muted-foreground/80">
          /
        </kbd>
        <span className="truncate">Search anything, tokens, wallets, txs…</span>
        <kbd className="ml-auto shrink-0 rounded border border-border bg-card/60 px-1.5 font-mono text-[10px] leading-4 text-muted-foreground/80">
          {modKeyLabel}
        </kbd>
      </button>

      {open ? (
        <CommandPalette initialQuery={initialQuery} onClose={closePalette} />
      ) : null}
    </div>
  );
}

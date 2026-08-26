"use client";

import { useEffect, useRef, useState } from "react";
import { usePathname } from "next/navigation";

import { MultiChannelChatPanel } from "@/components/chat/MultiChannelChatPanel";
import { useChat } from "@/lib/chat/context";

/**
 * Floating chat launcher + popup. Aurora chrome (docs/AURORA.md → Shape &
 * elevation): the machine is square — the launcher is a flat 4px-radius
 * primary tile, no glow, no hover scale. The popup wears the chat WIDGET's
 * chrome (owner ruling 2026-08-26): WidgetFrame's skeleton — rounded-lg,
 * hairline border, solid bg-card, the h-7 terminal-title header — plus the
 * L3 shadow, which stays because this genuinely floats over content.
 *
 * Desktop popups DRAG (by the header) and RESIZE (top-left grip — the box
 * anchors bottom-right, so growth goes up and left) — owner ruling
 * 2026-08-26, SESSION-ONLY by the same ruling: closing forgets the
 * arrangement and the next open lands at the default corner again. Phones
 * keep the fixed full-width sheet; no drag there.
 */

/** Desktop defaults (px): the corner the popup always comes back to. */
const DEF_RIGHT = 20;
const DEF_BOTTOM = 80;
const DEF_W = 384;
const DEF_H = 560;
const MIN_W = 320;
const MIN_H = 360;

export function GlobalChatWidget() {
  const [open, setOpen] = useState(false);
  // The mobile tab bar (h-14 + safe-area pad, <md) exists on every shell
  // route but not the marketing landing -- mirror AppShell's isMarketing
  // split so launcher and popup clear the bar exactly where the bar exists.
  const isMarketing = usePathname() === "/";

  // Phone-size popup fills the page (owner ruling 2026-08-21): full width,
  // top pinned below the nav-drawer handle, bottom just above the tab bar.
  // The phone sheet is fixed — drag/resize (and their inline styles, which
  // would beat the max-md classes) exist only off-phone.
  const [isPhone, setIsPhone] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia("(max-width: 767px)");
    const sync = () => setIsPhone(mq.matches);
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);

  /** Session-only arrangement: null = the default corner/size. */
  const [off, setOff] = useState<{ right: number; bottom: number } | null>(null);
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);
  const gesture = useRef<{
    kind: "move" | "resize";
    startX: number;
    startY: number;
    right: number;
    bottom: number;
    w: number;
    h: number;
  } | null>(null);

  // Closing forgets the arrangement — reopening lands at the default.
  useEffect(() => {
    if (!open) {
      setOff(null);
      setSize(null);
    }
  }, [open]);

  const currentBox = () => ({
    right: off?.right ?? DEF_RIGHT,
    bottom: off?.bottom ?? DEF_BOTTOM,
    w: size?.w ?? Math.min(DEF_W, window.innerWidth - 40),
    h: size?.h ?? Math.min(DEF_H, window.innerHeight - 128),
  });

  const beginGesture = (kind: "move" | "resize") => (e: React.PointerEvent) => {
    if (isPhone) return;
    // The close button lives in the drag header — its click must stay a click.
    if ((e.target as HTMLElement).closest("button")) return;
    e.preventDefault();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    gesture.current = { kind, startX: e.clientX, startY: e.clientY, ...currentBox() };
  };

  const onGestureMove = (e: React.PointerEvent) => {
    const g = gesture.current;
    if (!g) return;
    const dx = e.clientX - g.startX;
    const dy = e.clientY - g.startY;
    if (g.kind === "move") {
      // Anchored by its bottom-right offsets, so pointer-right shrinks
      // `right` and pointer-down shrinks `bottom`; clamps keep it on screen.
      setOff({
        right: Math.min(Math.max(g.right - dx, 0), Math.max(window.innerWidth - g.w, 0)),
        bottom: Math.min(Math.max(g.bottom - dy, 0), Math.max(window.innerHeight - g.h, 0)),
      });
    } else {
      // Top-left grip: pointer up/left grows the box away from its anchor.
      setSize({
        w: Math.min(Math.max(g.w - dx, MIN_W), window.innerWidth - g.right - 8),
        h: Math.min(Math.max(g.h - dy, MIN_H), window.innerHeight - g.bottom - 8),
      });
    }
  };

  const endGesture = () => {
    gesture.current = null;
  };

  const { widgetOpenRequestId } = useChat();

  // Honor programmatic open requests (e.g. a profile's "Send message" button):
  // every bump re-opens the widget, even if the user closed it since the last.
  useEffect(() => {
    if (widgetOpenRequestId > 0) setOpen(true);
  }, [widgetOpenRequestId]);

  const desktopStyle =
    isPhone && !isMarketing
      ? undefined
      : {
          right: off?.right ?? DEF_RIGHT,
          bottom: off?.bottom ?? DEF_BOTTOM,
          width: size?.w ?? undefined,
          height: size?.h ?? undefined,
        };

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        // Floats over scrolling content, so the hover tint must stay opaque:
        // the ghost-button hover (bg-primary/10) would let the page bleed
        // through — mix the tint over the card color instead.
        className={`fixed bottom-5 right-5 z-50 flex h-12 w-12 items-center justify-center rounded border border-btn/50 bg-card text-btn-ink transition-colors duration-150 hover:border-primary hover:bg-[color-mix(in_srgb,hsl(var(--primary))_10%,hsl(var(--card)))] hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-2 focus-visible:ring-offset-background active:translate-y-px${isMarketing ? "" : " max-md:bottom-[calc(3.5rem_+_env(safe-area-inset-bottom)_+_1.25rem)]"}`}
        title="Chat"
        aria-expanded={open}
        aria-label={open ? "Close chat" : "Open chat"}
      >
        {open ? (
          <svg className="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
            <path d="M18 6L6 18" /><path d="M6 6l12 12" />
          </svg>
        ) : (
          <svg className="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
          </svg>
        )}
      </button>

      {open ? (
        <div
          style={desktopStyle}
          className={`fixed z-50 flex flex-col overflow-hidden rounded-lg border border-border bg-card/75 shadow-[0_24px_48px_-24px_rgba(0,0,0,0.6)] ${
            size ? "" : "w-96 max-w-[calc(100vw-2.5rem)] h-[min(560px,calc(100vh-8rem))]"
          }${
            isMarketing
              ? ""
              : " max-md:inset-x-0 max-md:h-auto max-md:w-auto max-md:max-w-none max-md:top-[calc(50%_+_2rem)] max-md:bottom-[calc(3.5rem_+_env(safe-area-inset-bottom)_+_0.5rem)]"
          }`}
        >
          <header
            onPointerDown={beginGesture("move")}
            onPointerMove={onGestureMove}
            onPointerUp={endGesture}
            onPointerCancel={endGesture}
            className="group flex h-7 shrink-0 touch-none select-none items-center gap-2 border-b border-border pl-6 pr-2.5 md:cursor-move"
            title="Drag to move"
          >
            {/* The dashboard's own grip dots — always on here (this box is
                always movable), brightening under the pointer. */}
            <span
              aria-hidden
              className="hidden shrink-0 text-muted-foreground/70 transition-colors group-hover:text-foreground md:block"
            >
              <svg width="6" height="10" viewBox="0 0 6 10" fill="currentColor">
                <circle cx="1" cy="1" r="1" /><circle cx="5" cy="1" r="1" />
                <circle cx="1" cy="5" r="1" /><circle cx="5" cy="5" r="1" />
                <circle cx="1" cy="9" r="1" /><circle cx="5" cy="9" r="1" />
              </svg>
            </span>
            <svg className="h-3.5 w-3.5 shrink-0 text-primary" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
            </svg>
            <h2 className="terminal-title truncate">Chat</h2>
            {/* Say it in words too — the affordance nobody has to discover. */}
            <span className="ml-1 hidden truncate font-mono text-[9px] uppercase tracking-wider text-muted-foreground/50 md:inline">
              drag to move
            </span>
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="ml-auto flex h-5 w-5 items-center justify-center rounded text-muted-foreground transition-colors duration-150 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
              aria-label="Close chat"
            >
              <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                <path d="M18 6L6 18" /><path d="M6 6l12 12" />
              </svg>
            </button>
          </header>

          <div className="min-h-0 flex-1">
            <MultiChannelChatPanel embedded />
          </div>

          {/* Resize grip — top-left, where a bottom-right-anchored box grows
              (the header's pl-6 keeps this corner its own). A double-headed
              diagonal arrow says exactly what it does; it brightens to the
              brand under the pointer. Hidden on phones (the sheet is fixed). */}
          <div
            onPointerDown={beginGesture("resize")}
            onPointerMove={onGestureMove}
            onPointerUp={endGesture}
            onPointerCancel={endGesture}
            className="absolute left-0 top-0 z-10 hidden h-6 w-6 cursor-nwse-resize touch-none items-center justify-center text-muted-foreground transition-colors hover:text-primary md:flex"
            title="Drag to resize"
            aria-hidden
          >
            <svg className="h-3.5 w-3.5" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
              <path d="M2 6V2h4" /><path d="M12 8v4H8" /><path d="M2.5 2.5l9 9" />
            </svg>
          </div>
        </div>
      ) : null}
    </>
  );
}

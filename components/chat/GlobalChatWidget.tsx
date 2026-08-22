"use client";

import { useEffect, useState } from "react";
import { usePathname } from "next/navigation";

import { MultiChannelChatPanel } from "@/components/chat/MultiChannelChatPanel";
import { useChat } from "@/lib/chat/context";

/**
 * Floating chat launcher + popup. Aurora chrome (docs/AURORA.md → Shape &
 * elevation): the machine is square — the launcher is a flat 4px-radius
 * primary tile, no glow, no hover scale. The popup is an L3 overlay: solid
 * bg-popover, hairline border, the system's one sanctioned drop shadow.
 * Title is a .terminal-title micro-label. All chat wiring unchanged.
 */
export function GlobalChatWidget() {
  const [open, setOpen] = useState(false);
  // The mobile tab bar (h-14 + safe-area pad, <md) exists on every shell
  // route but not the marketing landing -- mirror AppShell's isMarketing
  // split so launcher and popup clear the bar exactly where the bar exists.
  const isMarketing = usePathname() === "/";

  // Phone-size popup fills the page (owner ruling 2026-08-21): full width,
  // top pinned at the nav-drawer handle's BOTTOM edge (the handle is h-16
  // centred at 50%, so calc(50% + 2rem) keeps the popup from ever rising
  // above it -- and keeps the handle itself tappable), bottom just above the
  // tab bar. The chat panel switches to its embedded fill-parent mode there;
  // desktop keeps the h-96 card exactly as before.
  const [isPhone, setIsPhone] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia("(max-width: 767px)");
    const sync = () => setIsPhone(mq.matches);
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);
  const { widgetOpenRequestId } = useChat();

  // Honor programmatic open requests (e.g. a profile's "Send message" button):
  // every bump re-opens the widget, even if the user closed it since the last.
  useEffect(() => {
    if (widgetOpenRequestId > 0) setOpen(true);
  }, [widgetOpenRequestId]);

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
        <div className={`fixed bottom-20 right-5 z-50 w-80 overflow-hidden rounded border border-border bg-popover shadow-[0_24px_48px_-24px_rgba(0,0,0,0.6)]${isMarketing ? "" : " max-md:inset-x-0 max-md:w-auto max-md:top-[calc(50%_+_2rem)] max-md:bottom-[calc(3.5rem_+_env(safe-area-inset-bottom)_+_0.5rem)] max-md:flex max-md:flex-col"}`}>
          <div className="flex h-9 items-center justify-between border-b border-border bg-[hsl(var(--sidebar))] px-3">
            <div className="flex items-center gap-2">
              <svg className="h-3.5 w-3.5 text-primary" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
              </svg>
              <span className="terminal-title">Chat</span>
            </div>
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="flex h-6 w-6 items-center justify-center rounded text-muted-foreground transition-colors duration-150 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
              aria-label="Close chat"
            >
              <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                <path d="M18 6L6 18" /><path d="M6 6l12 12" />
              </svg>
            </button>
          </div>

          <div className={isMarketing ? undefined : "max-md:min-h-0 max-md:flex-1"}>
            <MultiChannelChatPanel embedded={isPhone && !isMarketing} />
          </div>
        </div>
      ) : null}
    </>
  );
}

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
  // tab bar. Since the widget-chrome rework (2026-08-26) the panel runs its
  // embedded fill mode at EVERY size, so no media-query state is needed.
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
        /* The popup wears the CHAT WIDGET's chrome (owner ruling 2026-08-26):
           WidgetFrame's exact skeleton — rounded-lg, hairline border, solid
           bg-card, the h-7 terminal-title header — sized like a widget cell
           and running the panel in its embedded fill mode. The L3 shadow
           stays: unlike a board cell this genuinely floats over content. */
        <div
          className={`fixed bottom-20 right-5 z-50 flex w-96 max-w-[calc(100vw-2.5rem)] flex-col overflow-hidden rounded-lg border border-border bg-card shadow-[0_24px_48px_-24px_rgba(0,0,0,0.6)]${
            isMarketing
              ? " h-[min(560px,calc(100vh-8rem))]"
              : " h-[min(560px,calc(100vh-8rem))] max-md:inset-x-0 max-md:h-auto max-md:w-auto max-md:max-w-none max-md:top-[calc(50%_+_2rem)] max-md:bottom-[calc(3.5rem_+_env(safe-area-inset-bottom)_+_0.5rem)]"
          }`}
        >
          <header className="flex h-7 shrink-0 items-center gap-2 border-b border-border px-2.5">
            <svg className="h-3.5 w-3.5 text-primary" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
            </svg>
            <h2 className="terminal-title truncate">Chat</h2>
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
        </div>
      ) : null}
    </>
  );
}

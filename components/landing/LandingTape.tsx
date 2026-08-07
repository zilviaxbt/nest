"use client";

import { useState } from "react";
import { TapeStrip, useTapePrints } from "@/components/layout/TapeStrip";
import { TapeTelemetry } from "@/components/layout/TapeTelemetry";

/**
 * The StatusRail's ticker row as a REAL Tape instance (Wave 6 surgical move
 * 1; acceptance: "landing and app share the literal Tape component"). The
 * organism — print builders, marquee, em-dash placeholder — is the shared
 * TapeStrip the app shell mounts; only the rail chrome here is landing's.
 *
 * Hydration-safety contract kept from the old CSS ticker: the shared caches
 * are empty during SSR and the first client render, so the server always
 * renders the strip's deterministic em-dash placeholder branch and the
 * client hydrates it identically; real prints arrive via effects.
 *
 * The PAUSE control survives as a real button (aria-pressed): pausing sets
 * animation-play-state on the strip's `.animate-marquee` carrier via the
 * descendant variant — no re-render of the strip, no timeline reset. Under
 * reduced motion the strip is already static, so the control hides.
 */
export function LandingTape() {
  const feed = useTapePrints();
  const [paused, setPaused] = useState(false);

  return (
    <div className="flex h-9 items-center gap-2 border-b border-border bg-background pl-3 pr-3 lg:pr-8">
      <p className="sr-only">{feed.summary}</p>
      <TapeStrip
        feed={feed}
        className={`flex-1 ${
          paused ? "[&_.animate-marquee]:[animation-play-state:paused]" : ""
        }`}
      />
      <TapeTelemetry blockHeight={feed.blockHeight} lastPrintMs={feed.lastPrintMs} />
      <button
        type="button"
        aria-pressed={paused}
        onClick={() => setPaused((p) => !p)}
        className="hidden h-6 shrink-0 items-center rounded px-2 font-mono text-[10px] tracking-widest text-muted-foreground transition-colors duration-150 hover:bg-muted/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 aria-pressed:text-primary motion-safe:inline-flex"
      >
        Pause
      </button>
    </div>
  );
}

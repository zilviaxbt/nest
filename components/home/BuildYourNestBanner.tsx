"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { ArrowRight, X } from "lucide-react";

// v2: the banner gained "Claim your profile" (2026-08-25) — a content change
// earns ONE re-show for people who dismissed the old version; dismissing
// again persists as before.
const STORAGE_KEY = "screener-build-nest-banner-dismissed-v2";

/**
 * Call-to-action banner on the Screener page linking to "My Nest".
 * Dismissible; the dismissal persists to localStorage so it stays hidden
 * until storage is cleared.
 *
 * Aurora component grammar: an L1 panel (rounded 4px, hairline border,
 * solid card ground) carrying the inset 2px heat edge in primary — the
 * toast vocabulary for "Nest speaking" — with the spec primary button.
 * No gradients, no drop shadow, no round buttons, no uppercase.
 */
export function BuildYourNestBanner() {
  const [dismissed, setDismissed] = useState(true);

  useEffect(() => {
    setDismissed(localStorage.getItem(STORAGE_KEY) === "1");
  }, []);

  if (dismissed) return null;

  const close = () => {
    setDismissed(true);
    try {
      localStorage.setItem(STORAGE_KEY, "1");
    } catch {
      /* storage may be unavailable */
    }
  };

  return (
    <div
      className="relative rounded border border-border bg-card p-4 sm:p-5"
      // The sanctioned emphasis gesture — a machined inset heat edge, never a glow.
      style={{ boxShadow: "inset 2px 0 0 hsl(var(--primary))" }}
    >
      <button
        type="button"
        onClick={close}
        aria-label="Dismiss banner"
        className="absolute right-2 top-2 flex h-8 w-8 items-center justify-center rounded text-muted-foreground transition-colors duration-150 hover:bg-muted/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
      >
        <X className="h-4 w-4" />
      </button>

      <div className="flex flex-col gap-3 pr-8 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <h2 className="text-base font-semibold text-foreground">
            Build your nest here
          </h2>
          <p className="mt-1 text-[13px] text-muted-foreground">
            Create your personal dashboard — swap, track holdings, and watch
            charts all in one place.
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <Link
            href="/social"
            className="inline-flex h-9 shrink-0 items-center justify-center gap-2 rounded border border-btn/50 bg-transparent px-4 text-[13px] font-semibold text-btn-ink transition-colors duration-150 hover:border-primary hover:bg-primary/10 hover:text-primary active:translate-y-px focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-2 focus-visible:ring-offset-background"
          >
            Claim your profile
          </Link>
          <Link
            href="/my-nest"
            className="inline-flex h-9 shrink-0 items-center justify-center gap-2 rounded border border-btn/50 bg-transparent px-4 text-[13px] font-semibold text-btn-ink transition-colors duration-150 hover:border-primary hover:bg-primary/10 hover:text-primary active:translate-y-px focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-2 focus-visible:ring-offset-background"
          >
            Build your nest
            <ArrowRight className="h-4 w-4" />
          </Link>
        </div>
      </div>
    </div>
  );
}

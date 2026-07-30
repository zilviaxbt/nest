"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { ArrowRight, X } from "lucide-react";

const STORAGE_KEY = "screener-build-nest-banner-dismissed";

/**
 * Prominent call-to-action banner on the Screener page that links to the
 * "My Nest" dashboard. Dismissible; the dismissal persists to localStorage so
 * it stays hidden until storage is cleared.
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
    <div className="relative overflow-hidden rounded-3xl border border-primary/40 bg-gradient-to-r from-primary/20 via-primary/10 to-transparent p-5 shadow-lg sm:p-6">
      <button
        type="button"
        onClick={close}
        aria-label="Dismiss banner"
        className="absolute right-3 top-3 rounded-full p-1.5 text-muted-foreground/70 transition-colors hover:bg-background/60 hover:text-foreground"
      >
        <X className="h-4 w-4" />
      </button>

      <div className="flex flex-col gap-4 pr-6 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <h2 className="text-xl font-bold text-foreground sm:text-2xl">
            Build your nest here
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">
            Create your personal dashboard — swap, track holdings, and watch charts all in one place.
          </p>
        </div>
        <Link
          href="/my-nest"
          className="inline-flex shrink-0 items-center justify-center gap-2 rounded-full bg-primary px-5 py-3 text-sm font-semibold text-primary-foreground shadow-md transition-colors hover:bg-primary/90"
        >
          Go to My Nest
          <ArrowRight className="h-4 w-4" />
        </Link>
      </div>
    </div>
  );
}

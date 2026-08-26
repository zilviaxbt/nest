"use client";

import { usePathname } from "next/navigation";
import type { ReactNode } from "react";
import { BackdropTunnel } from "@/components/layout/BackdropTunnel";
import { MobileNavDrawer, MobileTabBar, Sidebar } from "@/components/layout/Sidebar";
import { Header } from "@/components/layout/Header";
import { TrendingBanner } from "@/components/layout/TrendingBanner";
import { Toaster } from "@/components/ui/Toaster";

/**
 * Product chrome for all dApp routes (docs/AURORA.md → "Navigation shell"):
 * zoned sidebar (≥md), the Tape, header, and the <sm bottom tab bar. The
 * marketing landing at `/` renders children full-bleed with no shell.
 *
 * The Tape rides the h-8 rail ABOVE the header on EVERY app page (owner
 * ruling 2026-08-26, retiring the Wave-5 MARKETS+INTEL scoping). It still
 * hides itself on mobile portrait via CSS.
 */
export function AppShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const isMarketing = pathname === "/";

  if (isMarketing) {
    return <>{children}</>;
  }

  return (
    <>
      <div aria-hidden className="app-backdrop">
        <BackdropTunnel />
      </div>
      <Sidebar />
      <div className="ml-0 md:ml-[var(--app-sidebar-width,3rem)] flex min-h-screen flex-col transition-[margin] duration-200 ease-in-out">
        {/* Owner ruling 2026-08-26: the Tape rides every app page — the old
            MARKETS+INTEL scoping is retired (isTapeRoute went with it). */}
        <TrendingBanner />
        <Header />
        {/* Bottom padding <sm clears the fixed tab bar + device safe area. */}
        {/* Bar covers <md (the sidebar's hidden range) — no nav dead zone. */}
        <main className="flex-1 px-4 py-3 max-md:pb-[calc(3.5rem_+_max(env(safe-area-inset-bottom),0.5rem))]">
          {children}
        </main>
      </div>
      <MobileTabBar />
      <MobileNavDrawer />
      {/* Alerts evaluate on the BACKEND now (they must fire with the tab
          closed), so nothing loops here — the header bell polls the count and
          the Alerts Center reads the book. One Toaster for the whole shell. */}
      <Toaster />
    </>
  );
}

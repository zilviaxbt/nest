"use client";

/**
 * Standalone /swap page body (owner ruling 2026-08-26): the swap ticket by
 * itself — full-width on phones (the wallet-app pattern: Phantom/MetaMask
 * mobile), a centered column on desktop. The same SwapClient organism the
 * dashboard embeds, so behavior can never drift between the two homes.
 */

import dynamic from "next/dynamic";

const SwapClient = dynamic(() => import("./SwapClient").then((m) => m.SwapClient), {
  ssr: false,
  loading: () => <div className="skeleton h-[480px] w-full rounded-lg" />,
});

export function SwapPageClient({
  initialTokenIn,
  initialTokenOut,
}: {
  initialTokenIn?: { chainId: number; address: string };
  initialTokenOut?: { chainId: number; address: string };
}) {
  return (
    /* Desktop: dead-center of the VIEWPORT, so the ticket sits on the
       backdrop tunnel's vanishing point (owner ruling 2026-08-26). The
       tunnel is fixed to the viewport but this column lives in the content
       area, which the sidebar pushes right — so the ticket slides back left
       by half the sidebar's own width variable (tracking its expanded
       state). Vertically, the min-h subtracts the surrounding chrome —
       tape+header on desktop, header+tab-bar on phones (owner follow-up
       2026-08-26: phones center too) — landing the center at ~50vh. */
    <div className="page-enter flex min-h-[calc(100vh-13rem)] w-full items-center justify-center md:min-h-[calc(100vh-11rem)]">
      <div className="w-full max-w-md md:-translate-x-[calc(var(--app-sidebar-width,3rem)/2)]">
        <SwapClient initialTokenIn={initialTokenIn} initialTokenOut={initialTokenOut} />
      </div>
    </div>
  );
}

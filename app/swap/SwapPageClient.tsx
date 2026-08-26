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
    /* Desktop: dead-center of the content area, so the ticket sits on the
       backdrop tunnel's vanishing point (owner ruling 2026-08-26) — the
       min-h subtracts the tape+header+padding chrome and the small upward
       nudge compensates for the chrome sitting above the viewport center.
       Phones keep the top-aligned full-width sheet. */
    <div className="page-enter flex w-full justify-center pt-2 md:min-h-[calc(100vh-11rem)] md:items-center md:pt-0">
      <div className="w-full max-w-md md:-translate-y-6">
        <SwapClient initialTokenIn={initialTokenIn} initialTokenOut={initialTokenOut} />
      </div>
    </div>
  );
}

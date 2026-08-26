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
    <div className="page-enter mx-auto w-full max-w-md pt-2 md:pt-8">
      <SwapClient initialTokenIn={initialTokenIn} initialTokenOut={initialTokenOut} />
    </div>
  );
}

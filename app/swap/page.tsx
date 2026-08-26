import { SwapPageClient } from "./SwapPageClient";

export const metadata = {
  title: "Swap | Nest",
  description: "Non-custodial token swaps on Robinhood Chain.",
};

interface SwapPageProps {
  searchParams: Promise<{
    chainId?: string;
    tokenOut?: string;
    fromChainId?: string;
    tokenIn?: string;
  }>;
}

/** Same prefill contract the dashboard honors (token pages link with these). */
function parseTokenPrefill(
  chainIdRaw: string | undefined,
  addressRaw: string | undefined,
): { chainId: number; address: string } | undefined {
  if (!chainIdRaw || !addressRaw) return undefined;
  const chainId = Number(chainIdRaw);
  if (!Number.isFinite(chainId) || chainId <= 0) return undefined;
  const address = addressRaw.trim();
  if (!/^0x[a-fA-F0-9]{40}$/.test(address)) return undefined;
  return { chainId, address };
}

/**
 * /swap — the standalone swap page (owner ruling 2026-08-26; previously a
 * legacy redirect into /my-nest). The sidebar's Swap item and the mobile tab
 * bar's center CTA both land here: just the ticket, full-width on phones,
 * centered on desktop. The dashboard keeps its own embedded ticket.
 */
export default async function SwapPage({ searchParams }: SwapPageProps) {
  const sp = await searchParams;
  return (
    <SwapPageClient
      initialTokenIn={parseTokenPrefill(sp.fromChainId, sp.tokenIn)}
      initialTokenOut={parseTokenPrefill(sp.chainId, sp.tokenOut)}
    />
  );
}

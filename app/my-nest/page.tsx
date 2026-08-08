import { MyNestClient } from "@/app/swap/MyNestClient";

export const metadata = {
  title: "My Nest | Nest",
  description:
    "Your personal Nest dashboard — non-custodial swaps and live token charts on Robinhood Chain.",
};

interface MyNestPageProps {
  searchParams: Promise<{
    chainId?: string;
    tokenOut?: string;
    fromChainId?: string;
    tokenIn?: string;
  }>;
}

function parseTokenPrefill(
  chainIdRaw: string | undefined,
  addressRaw: string | undefined
): { chainId: number; address: string } | undefined {
  if (!chainIdRaw || !addressRaw) return undefined;
  const chainId = Number(chainIdRaw);
  if (!Number.isFinite(chainId) || chainId <= 0) return undefined;
  const address = addressRaw.trim();
  if (!/^0x[a-fA-F0-9]{40}$/.test(address)) return undefined;
  return { chainId, address };
}

export default async function MyNestPage({ searchParams }: MyNestPageProps) {
  const sp = await searchParams;
  const initialTokenIn = parseTokenPrefill(sp.fromChainId, sp.tokenIn);
  const initialTokenOut = parseTokenPrefill(sp.chainId, sp.tokenOut);

  return (
    <div className="page-enter space-y-2 px-3 py-2">
      {/* My Nest is a DESK surface — panels stay translucent over the grid
          (no data-surface="solid"). The zone crumb lives in the app Header;
          density now lives in the header's App settings panel. */}
      <MyNestClient
        initialTokenIn={initialTokenIn}
        initialTokenOut={initialTokenOut}
      />
    </div>
  );
}

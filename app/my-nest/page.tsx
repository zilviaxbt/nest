import { MyNestClient } from "@/app/swap/MyNestClient";
import { PageHeader } from "@/components/layout/PageHeader";
import { DensityToggle } from "@/components/layout/DensityToggle";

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
      {/* Page-header grammar (docs/AURORA.md → Navigation shell): mono
          breadcrumb strip; the board's own 20px title row sits below. My Nest
          is a DESK surface — panels stay translucent over the grid (no
          data-surface="solid"). The density toggle is real here: the Live DEX
          Tokens / Hottest Pairs widgets ride var(--row-h). */}
      <PageHeader breadcrumb={["Desk", "My Nest"]}>
        <DensityToggle />
      </PageHeader>
      <MyNestClient
        initialTokenIn={initialTokenIn}
        initialTokenOut={initialTokenOut}
      />
    </div>
  );
}

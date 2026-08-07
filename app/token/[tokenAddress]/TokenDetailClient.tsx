"use client";

import { useEffect, useState } from "react";
import dynamic from "next/dynamic";
import Image from "next/image";
import { PageHeader } from "@/components/layout/PageHeader";
import { DensityToggle } from "@/components/layout/DensityToggle";
import { PairCard } from "@/components/pairs/PairCard";
import type { Pool, Token } from "@/lib/types";

const PairDetailClient = dynamic(
  () =>
    import("@/app/pair/[pairAddress]/PairDetailClient").then((m) => m.PairDetailClient),
  {
    ssr: false,
    loading: () => <TokenPairSkeleton />,
  },
);

/** Geometry-matched to the embedded pair organism (masthead, chart + panel,
 * trades card) — numbers never skeleton, these blocks hold layout only with
 * the sanctioned two-step .skeleton breathe (docs/AURORA.md → Skeletons). */
function TokenPairSkeleton() {
  return (
    <div className="space-y-4">
      <div className="skeleton h-16 w-full max-w-lg rounded-lg" />
      <div className="flex flex-col gap-3 lg:flex-row">
        <div className="skeleton h-[420px] min-w-0 flex-1 rounded-lg" />
        <div className="skeleton h-[420px] w-full shrink-0 rounded-lg lg:w-[400px]" />
      </div>
      <div className="skeleton h-48 w-full rounded-lg" />
    </div>
  );
}

type TokenDetailClientProps = {
  token: Token;
  pairs: Pool[];
  primaryPool: Pool | null;
  primaryPoolAddress: string | null;
};

/**
 * Aurora Wave 2 — token detail chrome. The page composes the pair organism
 * (PairDetailClient embedded + showPairControls), which brings the shared
 * masthead (44px mono price, token-accent surfaces, BUY/SELL), token-info
 * panels (supply / holders / description via baseTokenInfo → PairMarketPanel)
 * and the density-governed trades/holders tables. This wrapper owns only the
 * route chrome: page-header strip, solid data surface, page-enter, and the
 * other-pairs grid.
 */
export function TokenDetailClient({
  token,
  pairs,
  primaryPool,
  primaryPoolAddress,
}: TokenDetailClientProps) {
  const [mountDetail, setMountDetail] = useState(false);
  const symbol =
    token.asset_type ||
    token.asset_collection ||
    token.asset_id?.split("/")[0] ||
    token.asset_id;
  const otherPairs =
    primaryPool != null
      ? pairs.filter((p) => p.pool_name !== primaryPool.pool_name)
      : pairs;
  // Address is market voice: mono, middle-ellipsis, full value in the title.
  const shortAddress =
    token.asset_id.length > 14
      ? `${token.asset_id.slice(0, 6)}…${token.asset_id.slice(-4)}`
      : token.asset_id;

  // Defer the heavy chart/swap client until after first paint.
  useEffect(() => {
    const id = requestAnimationFrame(() => setMountDetail(true));
    return () => cancelAnimationFrame(id);
  }, []);

  return (
    <div className="page-enter space-y-4" data-surface="solid">
      {/* Page-header grammar: mono breadcrumb (MARKETS / SYMBOL), page-scoped
          density control for the trades/holders tables below. */}
      <PageHeader breadcrumb={["Markets", symbol]}>
        <DensityToggle />
      </PageHeader>

      {primaryPool && primaryPoolAddress ? (
        mountDetail ? (
          <PairDetailClient
            pool={primaryPool}
            poolAddress={primaryPoolAddress}
            embedded
            showPairControls
            holdersTokenAddress={token.asset_id}
            baseTokenInfo={{
              assetId: token.asset_address ?? token.asset_id,
              supply: token.supply,
              decimals: token.decimals ?? 18,
              holders: token.holders,
            }}
          />
        ) : (
          <TokenPairSkeleton />
        )
      ) : (
        /* No pool to price a masthead from — identity row only. The pair
           masthead (and its token-accent surfaces) belongs to the organism. */
        <div className="flex flex-wrap items-center gap-3">
          {token.asset_image ? (
            <Image
              src={token.asset_image}
              alt={symbol}
              width={40}
              height={40}
              className="h-10 w-10 rounded-full object-cover"
            />
          ) : (
            <span className="flex h-10 w-10 items-center justify-center rounded-full bg-muted text-sm font-bold text-muted-foreground">
              {symbol.slice(0, 1).toUpperCase() || "?"}
            </span>
          )}
          <h1 className="text-xl font-semibold leading-tight text-foreground">
            {symbol}
          </h1>
          <span
            className="num text-[11px] text-muted-foreground"
            title={token.asset_id}
          >
            {shortAddress}
          </span>
        </div>
      )}

      {otherPairs.length > 0 && (
        <section>
          {/* Section heading — 16px Satoshi 600 (docs/AURORA.md → Typography). */}
          <h2 className="mb-3 text-base font-semibold text-foreground">
            {primaryPool ? "Other pairs" : "Top pairs"}
          </h2>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {otherPairs.map((pool) => (
              <PairCard key={pool.pool_name} pool={pool} />
            ))}
          </div>
        </section>
      )}

      {pairs.length === 0 && (
        <p className="text-sm text-muted-foreground">
          No pairs found for this token.
        </p>
      )}
    </div>
  );
}

"use client";

import { useEffect, useState } from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import Image from "next/image";
import { PairCard } from "@/components/pairs/PairCard";
import type { Pool } from "@/lib/types";
import type { Token } from "@/lib/types";

const PairDetailClient = dynamic(
  () =>
    import("@/app/pair/[pairAddress]/PairDetailClient").then((m) => m.PairDetailClient),
  {
    ssr: false,
    loading: () => (
      <div className="h-[480px] w-full motion-safe:animate-pulse rounded-lg bg-muted/20" />
    ),
  },
);

type TokenDetailClientProps = {
  token: Token;
  pairs: Pool[];
  primaryPool: Pool | null;
  primaryPoolAddress: string | null;
};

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

  // Defer the heavy chart/swap client until after first paint.
  useEffect(() => {
    const id = requestAnimationFrame(() => setMountDetail(true));
    return () => cancelAnimationFrame(id);
  }, []);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center gap-4">
        <Link href="/pairs" className="text-muted-foreground hover:text-foreground text-sm">
          ← Pairs
        </Link>
        <div className="flex items-center gap-3">
          {token.asset_image ? (
            <Image
              src={token.asset_image}
              alt={symbol}
              width={32}
              height={32}
              className="rounded-full"
            />
          ) : (
            <div className="h-8 w-8 rounded-full bg-muted" />
          )}
          <h1 className="text-2xl font-bold">{symbol}</h1>
        </div>
        <span className="text-muted-foreground text-sm break-all">{token.asset_id}</span>
      </div>

      {primaryPool && primaryPoolAddress && mountDetail ? (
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
      ) : primaryPool && primaryPoolAddress ? (
        <div className="h-[480px] w-full motion-safe:animate-pulse rounded-lg bg-muted/20" />
      ) : null}

      {otherPairs.length > 0 && (
        <section>
          <h2 className="text-lg font-semibold mb-4">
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
        <p className="text-muted-foreground text-sm">No pairs found for this token.</p>
      )}
    </div>
  );
}

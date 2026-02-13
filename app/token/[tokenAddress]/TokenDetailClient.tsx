"use client";

import Link from "next/link";
import Image from "next/image";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { PairCard } from "@/components/pairs/PairCard";
import { formatNumber } from "@/lib/utils";
import type { Pool } from "@/lib/types";
import type { Token } from "@/lib/types";

type TokenDetailClientProps = {
  token: Token;
  pairs: Pool[];
};

export function TokenDetailClient({ token, pairs }: TokenDetailClientProps) {
  const symbol = token.asset_id?.split("/")[0] ?? token.asset_id;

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
        <span className="text-muted-foreground text-sm break-all">
          {token.asset_id}
        </span>
      </div>

      <div className="grid gap-4 md:grid-cols-2">
        <Card>
          <CardHeader className="text-sm font-medium">Token info</CardHeader>
          <CardContent className="text-sm space-y-1">
            <p>Asset ID: {token.asset_id}</p>
            {token.supply != null && <p>Supply: {formatNumber(token.supply)}</p>}
            {token.holders != null && <p>Holders: {token.holders}</p>}
          </CardContent>
        </Card>
      </div>

      <section>
        <h2 className="text-lg font-semibold mb-4">Top pairs</h2>
        {pairs.length === 0 ? (
          <p className="text-muted-foreground text-sm">No pairs found for this token.</p>
        ) : (
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {pairs.map((pool) => (
              <PairCard key={pool.pool_name} pool={pool} />
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

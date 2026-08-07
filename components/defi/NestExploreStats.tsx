"use client";

import { formatUsdCompact } from "@/lib/format";

/**
 * Headline stat tiles for the Liquidity Pools page — Aurora grammar:
 * solid cards, .terminal-title labels, featured numbers in the mono data
 * voice (.num). Live digits outside .num are a review defect.
 */
export function NestExploreStats({
  volume24h,
  tvl,
  v2Tvl,
  v3Tvl,
  poolCount,
}: {
  volume24h: number;
  tvl: number;
  v2Tvl: number;
  v3Tvl: number;
  poolCount: number;
}) {
  const items = [
    { label: "1D volume", value: formatUsdCompact(volume24h), hint: "Robinhood Chain" },
    { label: "Total Nest TVL", value: formatUsdCompact(tvl), hint: `${poolCount} pools` },
    { label: "v2 TVL", value: formatUsdCompact(v2Tvl), hint: "Uniswap V2" },
    { label: "v3 TVL", value: formatUsdCompact(v3Tvl), hint: "Uniswap V3" },
  ];

  return (
    <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
      {items.map((item) => (
        <div
          key={item.label}
          className="rounded border border-border bg-card px-4 py-3"
        >
          <div className="terminal-title mb-1.5">{item.label}</div>
          <div className="num text-[22px] font-semibold leading-none sm:text-[24px]">
            {item.value}
          </div>
          <div className="mt-1 text-[11px] text-muted-foreground">
            {item.hint}
          </div>
        </div>
      ))}
    </div>
  );
}

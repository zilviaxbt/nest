"use client";

function formatUsd(n: number): string {
  if (!(n > 0) || !Number.isFinite(n)) return "—";
  if (n >= 1e9) return "$" + (n / 1e9).toFixed(2) + "B";
  if (n >= 1e6) return "$" + (n / 1e6).toFixed(2) + "M";
  if (n >= 1e3) return "$" + (n / 1e3).toFixed(1) + "K";
  return "$" + n.toFixed(0);
}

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
    { label: "1D volume", value: formatUsd(volume24h), hint: "Robinhood Chain" },
    { label: "Total Nest TVL", value: formatUsd(tvl), hint: `${poolCount} pools` },
    { label: "v2 TVL", value: formatUsd(v2Tvl), hint: "Uniswap V2" },
    { label: "v3 TVL", value: formatUsd(v3Tvl), hint: "Uniswap V3" },
  ];

  return (
    <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mb-6">
      {items.map((item) => (
        <div
          key={item.label}
          className="rounded-[22px] border border-border/40 bg-muted/20 px-4 py-3.5"
        >
          <div className="text-[22px] sm:text-[26px] font-semibold tracking-tight tabular-nums leading-none mb-1.5">
            {item.value}
          </div>
          <div className="text-[12px] font-medium text-foreground/80">
            {item.label}
          </div>
          <div className="text-[11px] text-muted-foreground mt-0.5">
            {item.hint}
          </div>
        </div>
      ))}
    </div>
  );
}

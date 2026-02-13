import Link from "next/link";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { formatNumber, tokenDisplayName, encodePoolNameForUrl } from "@/lib/utils";
import type { Pool } from "@/lib/types";

type PairCardProps = {
  pool: Pool;
};

function toNum(v: string | number | null | undefined): number | null {
  if (v == null) return null;
  const n = typeof v === "string" ? parseFloat(v) : v;
  return Number.isNaN(n) ? null : n;
}

export function PairCard({ pool }: PairCardProps) {
  const poolAddress = encodePoolNameForUrl(pool.pool_name);
  const liquidity = toNum(pool.liquidity);
  const token0Amount = toNum(pool.token0_amount);
  const token1Amount = toNum(pool.token1_amount);
  const feePct = (pool.fee / 10000).toFixed(2);
  const symbol0 = tokenDisplayName(pool.token0);
  const symbol1 = tokenDisplayName(pool.token1);
  const fullTitle = [pool.token0, pool.token1].filter(Boolean).join(" / ");

  return (
    <Link href={`/pair/${poolAddress}`} className="block h-full">
      <Card className="h-full transition-colors hover:bg-accent/50 hover:border-primary/30">
        <CardHeader className="pb-1.5">
          <h3
            className="text-base font-semibold leading-tight text-foreground truncate"
            title={fullTitle.length > (symbol0 + symbol1).length ? fullTitle : undefined}
          >
            {symbol0} <span className="text-muted-foreground">/</span> {symbol1}
          </h3>
          <p className="text-xs text-muted-foreground">{feePct}% fee</p>
        </CardHeader>
        <CardContent className="space-y-2 pt-0">
          <div className="flex justify-between text-xs">
            <span className="text-muted-foreground">Liquidity</span>
            <span className="font-medium tabular-nums">
              {formatNumber(liquidity)}
            </span>
          </div>
          <div className="flex justify-between text-xs">
            <span className="text-muted-foreground">Reserves</span>
            <span className="font-medium tabular-nums">
              {formatNumber(token0Amount)} <span className="text-muted-foreground">/</span> {formatNumber(token1Amount)}
            </span>
          </div>
        </CardContent>
      </Card>
    </Link>
  );
}

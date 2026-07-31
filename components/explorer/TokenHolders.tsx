import type { HoldersResponse } from "@/lib/explorer/types";
import { formatAmount } from "@/lib/explorer/format";
import { AddressChip } from "./ui/AddressChip";
import { EntityBadge } from "./ui/badges";
import { EmptyState } from "./ui/primitives";
import { cn } from "@/lib/utils";

const CATEGORY_COLOR: Record<string, string> = {
  BURN: "bg-red-500",
  LIQUIDITY_POOL: "bg-green-500",
  TREASURY: "bg-cyan-500",
  EXCHANGE: "bg-orange-500",
  DEPLOYER: "bg-indigo-500",
};

export function TokenHolders({ data }: { data: HoldersResponse }) {
  if (!data.holders.length) return <EmptyState title="No holders indexed" description="Holder balances are derived from indexed ERC-20 Transfer events." />;

  // `share` is a percentage (0..100) as returned by the backend.
  const top10Share = data.holders.slice(0, 10).reduce((s, h) => s + (h.share ?? 0), 0);

  return (
    <div className="space-y-5">
      <div>
        <div className="mb-2 flex items-center justify-between text-xs">
          <span className="font-medium text-foreground">Top 10 concentration</span>
          <span className="tabular-nums text-muted-foreground">{top10Share.toFixed(1)}%</span>
        </div>
        <div className="flex h-3 w-full overflow-hidden rounded-full bg-muted">
          {data.holders.slice(0, 10).map((h) => (
            <div
              key={h.address}
              className={cn(CATEGORY_COLOR[h.entity.entityType] ?? "bg-primary/70", "h-full border-r border-background/40")}
              style={{ width: `${Math.max(0.5, h.share ?? 0)}%` }}
              title={`${h.entity.displayName ?? h.address}: ${(h.share ?? 0).toFixed(2)}%`}
            />
          ))}
        </div>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-[11px] uppercase tracking-wide text-muted-foreground">
              <th className="pb-2 font-medium">#</th>
              <th className="pb-2 font-medium">Holder</th>
              <th className="pb-2 font-medium">Type</th>
              <th className="pb-2 text-right font-medium">Balance</th>
              <th className="pb-2 text-right font-medium">Share</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border/50">
            {data.holders.map((h, i) => (
              <tr key={h.address} className="transition-colors hover:bg-accent/30">
                <td className="py-2.5 tabular-nums text-muted-foreground">{i + 1}</td>
                <td className="py-2.5"><AddressChip address={h.address} name={h.entity.displayName} showCopy={false} /></td>
                <td className="py-2.5"><EntityBadge type={h.entity.entityType} /></td>
                <td className="py-2.5 text-right tabular-nums">{formatAmount(h.balance, data.decimals)}</td>
                <td className="py-2.5 text-right tabular-nums">{h.share != null ? `${h.share.toFixed(2)}%` : "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {/* holderCount is the true positive-balance count; the table is only the top page. */}
        {data.holderCount != null && data.holderCount > data.holders.length && (
          <p className="pt-3 text-[11px] text-muted-foreground/70">
            Top {data.holders.length.toLocaleString()} of {data.holderCount.toLocaleString()} holders
          </p>
        )}
      </div>
    </div>
  );
}

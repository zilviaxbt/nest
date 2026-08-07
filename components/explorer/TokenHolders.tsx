import type { HoldersResponse } from "@/lib/explorer/types";
import { formatAmount } from "@/lib/explorer/format";
import { AddressChip } from "./ui/AddressChip";
import { EntityBadge } from "./ui/badges";
import { EmptyState } from "./ui/primitives";
import { Th } from "./tables";
import { cn } from "@/lib/utils";

/**
 * Entity categories on the concentration bar ride the --chart-* series slots
 * (data-viz rules: categorical series colors, never semantic hues — the
 * EntityBadge text carries the meaning, the bar only separates segments).
 */
const CATEGORY_COLOR: Record<string, string> = {
  BURN: "bg-chart-6",
  LIQUIDITY_POOL: "bg-chart-3",
  TREASURY: "bg-chart-4",
  EXCHANGE: "bg-chart-5",
  DEPLOYER: "bg-chart-2",
};

export function TokenHolders({ data }: { data: HoldersResponse }) {
  if (!data.holders.length) return <EmptyState title="No holders indexed" description="Holder balances are derived from indexed ERC-20 Transfer events." />;

  // `share` is a percentage (0..100) as returned by the backend.
  const top10Share = data.holders.slice(0, 10).reduce((s, h) => s + (h.share ?? 0), 0);

  return (
    <div className="space-y-5">
      <div>
        <div className="mb-2 flex items-center justify-between">
          <span className="terminal-title">Top 10 concentration</span>
          <span className="num text-xs text-muted-foreground">{top10Share.toFixed(1)}%</span>
        </div>
        <div className="flex h-2 w-full overflow-hidden rounded bg-muted">
          {data.holders.slice(0, 10).map((h) => (
            <div
              key={h.address}
              className={cn(CATEGORY_COLOR[h.entity.entityType] ?? "bg-chart-1/70", "h-full border-r border-background/40")}
              style={{ width: `${Math.max(0.5, h.share ?? 0)}%` }}
              title={`${h.entity.displayName ?? h.address}: ${(h.share ?? 0).toFixed(2)}%`}
            />
          ))}
        </div>
      </div>

      <div className="overflow-x-auto">
        <table className="screener-table w-full text-[length:var(--table-fs)]">
          <thead>
            <tr className="border-b border-border">
              <Th align="right">#</Th>
              <Th>Holder</Th>
              <Th>Type</Th>
              <Th align="right">Balance</Th>
              <Th align="right">Share</Th>
            </tr>
          </thead>
          <tbody>
            {data.holders.map((h, i) => (
              <tr key={h.address} className="h-[var(--row-h)]">
                <td className="num px-2 py-0 text-right text-muted-foreground whitespace-nowrap">{i + 1}</td>
                <td className="px-2 py-0 whitespace-nowrap"><AddressChip address={h.address} name={h.entity.displayName} showCopy={false} /></td>
                <td className="px-2 py-0 whitespace-nowrap"><EntityBadge type={h.entity.entityType} /></td>
                <td className="num px-2 py-0 text-right whitespace-nowrap">{formatAmount(h.balance, data.decimals)}</td>
                <td className="num px-2 py-0 text-right whitespace-nowrap">{h.share != null ? `${h.share.toFixed(2)}%` : "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {/* holderCount is the true positive-balance count; the table is only the top page. */}
        {data.holderCount != null && data.holderCount > data.holders.length && (
          <p className="num pt-3 text-[11px] text-muted-foreground/70">
            Top {data.holders.length.toLocaleString()} of {data.holderCount.toLocaleString()} holders
          </p>
        )}
      </div>
    </div>
  );
}

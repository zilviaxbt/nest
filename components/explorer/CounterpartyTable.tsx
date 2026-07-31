import type { Counterparty } from "@/lib/explorer/types";
import { formatNative } from "@/lib/explorer/format";
import { AddressChip } from "./ui/AddressChip";
import { EntityBadge } from "./ui/badges";
import { BlockAge } from "./ui/BlockAge";
import { EmptyState } from "./ui/primitives";
import { TimeModeHeader } from "./ui/TimeModeHeader";
import { cn } from "@/lib/utils";

/** Strength bar — visualizes normalized interaction strength (0..1). */
function StrengthBar({ value }: { value: number }) {
  const pct = Math.round(Math.max(0, Math.min(1, value)) * 100);
  return (
    <div className="flex items-center gap-2">
      <div className="h-1.5 w-16 overflow-hidden rounded-full bg-muted">
        <div
          className={cn("h-full rounded-full", pct >= 66 ? "bg-primary" : pct >= 33 ? "bg-yellow-500" : "bg-muted-foreground")}
          style={{ width: `${pct}%` }}
        />
      </div>
      <span className="text-[10px] tabular-nums text-muted-foreground">{pct}</span>
    </div>
  );
}

export function CounterpartyTable({ items, nativeSymbol = "ETH" }: { items: Counterparty[]; nativeSymbol?: string }) {
  if (!items.length) return <EmptyState title="No counterparties" description="No directional relationships have been aggregated for this address yet." />;
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-[11px] uppercase tracking-wide text-muted-foreground">
            <th className="pb-2 font-medium">Counterparty</th>
            <th className="pb-2 font-medium">Type</th>
            <th className="pb-2 text-right font-medium">Interactions</th>
            <th className="pb-2 text-right font-medium">Value sent</th>
            <th className="pb-2 text-right font-medium">Value recv</th>
            <th className="pb-2 text-right font-medium">Tokens</th>
            <th className="pb-2 font-medium"><TimeModeHeader ageLabel="Last seen" absoluteLabel="Seen at" /></th>
            <th className="pb-2 font-medium">Strength</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border/50">
          {items.map((c) => (
            <tr key={c.address} className="transition-colors hover:bg-accent/30">
              <td className="py-2.5"><AddressChip address={c.address} name={c.entity.displayName} showCopy={false} /></td>
              <td className="py-2.5"><EntityBadge type={c.entity.entityType} /></td>
              <td className="py-2.5 text-right tabular-nums">{c.interactions.toLocaleString()}</td>
              <td className="py-2.5 text-right tabular-nums">{formatNative(c.valueSent, nativeSymbol, 3)}</td>
              <td className="py-2.5 text-right tabular-nums">{formatNative(c.valueReceived, nativeSymbol, 3)}</td>
              <td className="py-2.5 text-right tabular-nums text-muted-foreground">{c.tokenTransfers.toLocaleString()}</td>
              <td className="py-2.5 text-muted-foreground"><BlockAge ts={c.lastTs} /></td>
              <td className="py-2.5"><StrengthBar value={c.strength} /></td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="mt-3 text-[11px] text-muted-foreground">
        Strength reflects interaction frequency, recency, value and bidirectionality — it is an <span className="font-medium">interaction signal</span>, not proof of common ownership.
      </p>
    </div>
  );
}

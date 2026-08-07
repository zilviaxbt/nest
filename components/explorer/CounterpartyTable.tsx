import type { Counterparty } from "@/lib/explorer/types";
import { formatNative } from "@/lib/explorer/format";
import { AddressChip } from "./ui/AddressChip";
import { EntityBadge } from "./ui/badges";
import { BlockAge } from "./ui/BlockAge";
import { EmptyState } from "./ui/primitives";
import { TimeModeHeader } from "./ui/TimeModeHeader";
import { Th } from "./tables";

/**
 * Strength bar — normalized interaction strength (0..1) as a single-hue alpha
 * ramp (data-viz rules: intensity by alpha, never a hue rainbow).
 */
function StrengthBar({ value }: { value: number }) {
  const pct = Math.round(Math.max(0, Math.min(1, value)) * 100);
  const ramp = pct >= 66 ? "bg-primary" : pct >= 33 ? "bg-primary/60" : "bg-primary/30";
  return (
    <div className="flex items-center gap-2">
      <div className="h-1.5 w-16 overflow-hidden rounded bg-muted">
        <div className={`h-full ${ramp}`} style={{ width: `${pct}%` }} />
      </div>
      <span className="num text-[10px] text-muted-foreground">{pct}</span>
    </div>
  );
}

/** Counterparty listing — inherits the Wave-1 table organism. */
export function CounterpartyTable({ items, nativeSymbol = "ETH" }: { items: Counterparty[]; nativeSymbol?: string }) {
  if (!items.length) return <EmptyState title="No counterparties" description="No directional relationships have been aggregated for this address yet." />;
  return (
    <div className="overflow-x-auto">
      <table className="screener-table w-full text-[length:var(--table-fs)]">
        <thead>
          <tr className="border-b border-border">
            <Th>Counterparty</Th>
            <Th>Type</Th>
            <Th align="right">Interactions</Th>
            <Th align="right">Value sent</Th>
            <Th align="right">Value recv</Th>
            <Th align="right">Tokens</Th>
            <Th><TimeModeHeader ageLabel="Last seen" absoluteLabel="Seen at" /></Th>
            <Th>Strength</Th>
          </tr>
        </thead>
        <tbody>
          {items.map((c) => (
            <tr key={c.address} className="h-[var(--row-h)]">
              <td className="px-2 py-0 whitespace-nowrap"><AddressChip address={c.address} name={c.entity.displayName} showCopy={false} /></td>
              <td className="px-2 py-0 whitespace-nowrap"><EntityBadge type={c.entity.entityType} /></td>
              <td className="num px-2 py-0 text-right whitespace-nowrap">{c.interactions.toLocaleString()}</td>
              <td className="num px-2 py-0 text-right whitespace-nowrap">{formatNative(c.valueSent, nativeSymbol, 3)}</td>
              <td className="num px-2 py-0 text-right whitespace-nowrap">{formatNative(c.valueReceived, nativeSymbol, 3)}</td>
              <td className="num px-2 py-0 text-right text-muted-foreground whitespace-nowrap">{c.tokenTransfers.toLocaleString()}</td>
              <td className="num px-2 py-0 text-muted-foreground whitespace-nowrap"><BlockAge ts={c.lastTs} /></td>
              <td className="px-2 py-0 whitespace-nowrap"><StrengthBar value={c.strength} /></td>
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

import Link from "next/link";
import { Cuboid, ArrowRight } from "lucide-react";
import type { BlockSummary, TxSummary } from "@/lib/explorer/types";
import { formatNative, formatNumber } from "@/lib/explorer/format";
import { AddressChip } from "./ui/AddressChip";
import { BlockAge } from "./ui/BlockAge";
import { MethodBadge, StatusBadge } from "./ui/badges";
import { EmptyState } from "./ui/primitives";
import { TimeModeHeader } from "./ui/TimeModeHeader";

export function BlockTable({ blocks, nativeSymbol = "ETH" }: { blocks: BlockSummary[]; nativeSymbol?: string }) {
  if (!blocks.length) return <EmptyState title="No blocks indexed yet" />;
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-[11px] uppercase tracking-wide text-muted-foreground">
            <th className="pb-2 font-medium">Block</th>
            <th className="pb-2 font-medium"><TimeModeHeader /></th>
            <th className="pb-2 text-right font-medium">Txns</th>
            <th className="pb-2 text-right font-medium">Transfers</th>
            <th className="pb-2 text-right font-medium">Gas used</th>
            <th className="pb-2 text-right font-medium">Value</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border/50">
          {blocks.map((b) => (
            <tr key={b.hash} className="transition-colors hover:bg-accent/30">
              <td className="py-2.5">
                <Link href={`/explorer/block/${b.number}`} className="inline-flex items-center gap-1.5 font-medium text-primary hover:underline">
                  <Cuboid className="h-3.5 w-3.5" />
                  {b.number.toLocaleString()}
                </Link>
              </td>
              <td className="py-2.5 text-muted-foreground"><BlockAge ts={b.ts} /></td>
              <td className="py-2.5 text-right tabular-nums">{b.txCount}</td>
              <td className="py-2.5 text-right tabular-nums text-muted-foreground">{b.tokenTransferCount}</td>
              <td className="py-2.5 text-right tabular-nums text-muted-foreground">{formatNumber(Number(b.gasUsed), 0)}</td>
              <td className="py-2.5 text-right tabular-nums">{formatNative(b.nativeValue, nativeSymbol, 3)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function TransactionTable({
  transactions,
  nativeSymbol = "ETH",
  showBlock = false,
}: {
  transactions: TxSummary[];
  nativeSymbol?: string;
  showBlock?: boolean;
}) {
  if (!transactions.length) return <EmptyState title="No transactions indexed yet" />;
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-[11px] uppercase tracking-wide text-muted-foreground">
            <th className="pb-2 font-medium">Txn hash</th>
            <th className="pb-2 font-medium">Method</th>
            {showBlock && <th className="pb-2 font-medium">Block</th>}
            <th className="pb-2 font-medium"><TimeModeHeader /></th>
            <th className="pb-2 font-medium">From</th>
            <th className="pb-2 font-medium">To</th>
            <th className="pb-2 text-right font-medium">Value</th>
            <th className="pb-2 text-right font-medium">Status</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border/50">
          {transactions.map((t) => (
            <tr key={t.hash} className="transition-colors hover:bg-accent/30">
              <td className="py-2.5">
                <Link href={`/explorer/tx/${t.hash}`} className="font-mono text-primary hover:underline">
                  {t.hash.slice(0, 10)}…
                </Link>
              </td>
              <td className="py-2.5"><MethodBadge method={t.methodName} selector={t.methodSelector} /></td>
              {showBlock && (
                <td className="py-2.5">
                  <Link href={`/explorer/block/${t.blockNumber}`} className="text-primary hover:underline">{t.blockNumber.toLocaleString()}</Link>
                </td>
              )}
              <td className="py-2.5 text-muted-foreground"><BlockAge ts={t.ts} /></td>
              <td className="py-2.5"><AddressChip address={t.from} showCopy={false} /></td>
              <td className="py-2.5">
                <span className="inline-flex items-center gap-1">
                  <ArrowRight className="h-3 w-3 text-muted-foreground" />
                  {t.createdContract ? (
                    <AddressChip address={t.createdContract} kind="contract" name="Contract Creation" showCopy={false} />
                  ) : (
                    <AddressChip address={t.to} showCopy={false} />
                  )}
                </span>
              </td>
              <td className="py-2.5 text-right tabular-nums">{formatNative(t.value, nativeSymbol, 4)}</td>
              <td className="py-2.5 text-right"><StatusBadge status={t.status} /></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

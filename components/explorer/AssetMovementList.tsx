import { ArrowRight, Flame, Sparkles, Coins } from "lucide-react";
import type { NativeTransferDto, TransferDto } from "@/lib/explorer/types";
import { formatAmount, formatNative } from "@/lib/explorer/format";
import { AddressChip } from "./ui/AddressChip";
import { EmptyState } from "./ui/primitives";

/** Human-readable list of every real asset movement in a transaction. */
export function AssetMovementList({
  tokenTransfers,
  nativeTransfer,
  nativeValue,
  from,
  to,
  nativeSymbol = "ETH",
}: {
  tokenTransfers: TransferDto[];
  nativeTransfer?: NativeTransferDto | null;
  nativeValue?: string;
  from?: string;
  to?: string | null;
  nativeSymbol?: string;
}) {
  const hasNative = nativeValue != null && nativeValue !== "0";
  const hasAny = tokenTransfers.length > 0 || hasNative;

  if (!hasAny) return <EmptyState title="No asset movements" description="This transaction did not move native value or emit any ERC-20 Transfer events." />;

  return (
    <ul className="space-y-2">
      {hasNative && from && (
        <li className="flex items-center gap-2 rounded-lg border border-border/60 bg-background/40 px-3 py-2 text-sm">
          <Coins className="h-4 w-4 shrink-0 text-blue-400" />
          <AddressChip address={from} showCopy={false} />
          <ArrowRight className="h-3.5 w-3.5 text-muted-foreground" />
          <AddressChip address={to ?? nativeTransfer?.to ?? null} showCopy={false} />
          <span className="ml-auto font-medium tabular-nums text-blue-300">{formatNative(nativeValue!, nativeSymbol, 5)}</span>
        </li>
      )}
      {tokenTransfers.map((t) => {
        const Icon = t.isMint ? Sparkles : t.isBurn ? Flame : Coins;
        const iconColor = t.isMint ? "text-green-400" : t.isBurn ? "text-red-400" : "text-purple-400";
        return (
          <li key={`${t.txHash}-${t.logIndex}`} className="flex items-center gap-2 rounded-lg border border-border/60 bg-background/40 px-3 py-2 text-sm">
            <Icon className={`h-4 w-4 shrink-0 ${iconColor}`} />
            <AddressChip address={t.from} showCopy={false} />
            <ArrowRight className="h-3.5 w-3.5 text-muted-foreground" />
            <AddressChip address={t.to} showCopy={false} />
            <span className="ml-auto flex items-center gap-1.5 font-medium tabular-nums">
              {t.isMint && <span className="text-[10px] uppercase text-green-400">mint</span>}
              {t.isBurn && <span className="text-[10px] uppercase text-red-400">burn</span>}
              {formatAmount(t.amount, t.decimals)}
              <AddressChip address={t.token} name={t.symbol ?? "token"} kind="token" showCopy={false} className="text-muted-foreground" />
            </span>
          </li>
        );
      })}
    </ul>
  );
}

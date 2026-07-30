import Link from "next/link";
import { ArrowLeftRight, Coins, FileCode, Send, Flame, Sparkles } from "lucide-react";
import type { TransferDto, TxSummary } from "@/lib/explorer/types";
import { formatAmount, formatNative } from "@/lib/explorer/format";
import { AddressChip } from "./ui/AddressChip";
import { BlockAge } from "./ui/BlockAge";
import { EmptyState } from "./ui/primitives";

type TimelineItem =
  | { kind: "tx"; ts: number; tx: TxSummary }
  | { kind: "transfer"; ts: number; transfer: TransferDto };

export function ActivityTimeline({
  address,
  transactions,
  transfers,
  nativeSymbol = "ETH",
  limit = 30,
}: {
  address: string;
  transactions: TxSummary[];
  transfers: TransferDto[];
  nativeSymbol?: string;
  limit?: number;
}) {
  const items: TimelineItem[] = [
    ...transactions.map((tx) => ({ kind: "tx" as const, ts: tx.ts, tx })),
    ...transfers.map((transfer) => ({ kind: "transfer" as const, ts: transfer.ts, transfer })),
  ]
    .sort((a, b) => b.ts - a.ts)
    .slice(0, limit);

  if (!items.length) return <EmptyState title="No activity" description="No indexed transactions or transfers for this address." />;

  const self = address.toLowerCase();

  return (
    <ol className="relative space-y-1 before:absolute before:left-[15px] before:top-2 before:bottom-2 before:w-px before:bg-border">
      {items.map((item, i) => {
        if (item.kind === "tx") {
          const tx = item.tx;
          const outgoing = tx.from.toLowerCase() === self;
          const Icon = tx.createdContract ? FileCode : outgoing ? Send : Coins;
          return (
            <li key={`tx-${tx.hash}-${i}`} className="relative flex items-start gap-3 pl-9">
              <span className="absolute left-0 top-0.5 flex h-8 w-8 items-center justify-center rounded-full border border-border bg-card text-muted-foreground">
                <Icon className="h-3.5 w-3.5" />
              </span>
              <div className="flex-1 rounded-lg px-2 py-1.5 hover:bg-accent/30">
                <div className="flex items-center gap-2 text-sm">
                  <span className="font-medium text-foreground">{tx.createdContract ? "Deployed contract" : outgoing ? "Sent transaction" : "Received transaction"}</span>
                  {tx.methodName && <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">{tx.methodName}</span>}
                  <span className="ml-auto text-xs text-muted-foreground"><BlockAge ts={tx.ts} /></span>
                </div>
                <div className="mt-0.5 flex items-center gap-2 text-xs text-muted-foreground">
                  <Link href={`/explorer/tx/${tx.hash}`} className="font-mono text-primary hover:underline">{tx.hash.slice(0, 12)}…</Link>
                  {tx.value !== "0" && <span className="text-blue-300">{formatNative(tx.value, nativeSymbol, 4)}</span>}
                  {tx.to && (
                    <span className="flex items-center gap-1">→ <AddressChip address={outgoing ? tx.to : tx.from} showCopy={false} /></span>
                  )}
                </div>
              </div>
            </li>
          );
        }
        const t = item.transfer;
        const Icon = t.isMint ? Sparkles : t.isBurn ? Flame : ArrowLeftRight;
        const outgoing = t.from.toLowerCase() === self;
        return (
          <li key={`tr-${t.txHash}-${t.logIndex}-${i}`} className="relative flex items-start gap-3 pl-9">
            <span className="absolute left-0 top-0.5 flex h-8 w-8 items-center justify-center rounded-full border border-border bg-card text-purple-400">
              <Icon className="h-3.5 w-3.5" />
            </span>
            <div className="flex-1 rounded-lg px-2 py-1.5 hover:bg-accent/30">
              <div className="flex items-center gap-2 text-sm">
                <span className="font-medium text-foreground">
                  {t.isMint ? "Minted" : t.isBurn ? "Burned" : outgoing ? "Sent" : "Received"} {t.symbol ?? "tokens"}
                </span>
                <span className="ml-auto text-xs text-muted-foreground"><BlockAge ts={t.ts} /></span>
              </div>
              <div className="mt-0.5 flex items-center gap-2 text-xs text-muted-foreground">
                <span className="font-medium text-purple-200">{formatAmount(t.amount, t.decimals)}</span>
                <AddressChip address={t.token} name={t.symbol ?? undefined} kind="token" showCopy={false} />
                <Link href={`/explorer/tx/${t.txHash}`} className="font-mono text-primary hover:underline">{t.txHash.slice(0, 10)}…</Link>
              </div>
            </div>
          </li>
        );
      })}
    </ol>
  );
}

import { ArrowRight, Wallet, FileCode, Coins } from "lucide-react";
import type { TransferDto } from "@/lib/explorer/types";
import { formatAmount, formatNative, shortenAddress } from "@/lib/explorer/format";
import { cn } from "@/lib/utils";

interface FlowNodeProps {
  address: string | null;
  label: string;
  icon: "wallet" | "contract" | "token";
  accent?: boolean;
}

function FlowNode({ address, label, icon, accent }: FlowNodeProps) {
  const Icon = icon === "contract" ? FileCode : icon === "token" ? Coins : Wallet;
  return (
    <div
      className={cn(
        "flex min-w-[128px] flex-col items-center gap-1 rounded-xl border px-3 py-3 text-center",
        accent ? "border-primary/40 bg-primary/5" : "border-border bg-background/50",
      )}
    >
      <span className={cn("flex h-9 w-9 items-center justify-center rounded-full", accent ? "bg-primary/15 text-primary" : "bg-muted text-muted-foreground")}>
        <Icon className="h-4 w-4" />
      </span>
      <span className="text-[11px] font-medium text-foreground">{label}</span>
      {address && <span className="font-mono text-[10px] text-muted-foreground">{shortenAddress(address, 4)}</span>}
    </div>
  );
}

/**
 * Deterministic transaction flow. Renders only what indexed logs/receipts
 * support — no inferred hops. Swaps and multi-transfer txns list every real
 * ERC-20 movement as a labeled arc rather than guessing intermediate routing.
 */
export function TransactionFlow({
  from,
  to,
  createdContract,
  method,
  nativeValue,
  tokenTransfers,
  nativeSymbol = "ETH",
}: {
  from: string;
  to: string | null;
  createdContract: string | null;
  method?: string | null;
  nativeValue?: string;
  tokenTransfers: TransferDto[];
  nativeSymbol?: string;
}) {
  const isDeploy = Boolean(createdContract);
  const hasNative = nativeValue != null && nativeValue !== "0";

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-center gap-3">
        <FlowNode address={from} label="Sender" icon="wallet" accent />
        <div className="flex flex-col items-center">
          <span className="rounded-full bg-accent px-2 py-0.5 text-[10px] font-medium text-accent-foreground">
            {isDeploy ? "deploy" : method ?? "call"}
          </span>
          <ArrowRight className="mt-1 h-4 w-4 text-muted-foreground" />
        </div>
        {isDeploy ? (
          <FlowNode address={createdContract} label="New contract" icon="contract" accent />
        ) : (
          <FlowNode address={to} label={to ? "Recipient" : "—"} icon="contract" />
        )}
      </div>

      {(hasNative || tokenTransfers.length > 0) && (
        <div className="mx-auto max-w-xl space-y-1.5">
          {hasNative && (
            <div className="flex items-center gap-2 rounded-lg bg-blue-500/5 px-3 py-1.5 text-xs">
              <span className="font-mono text-muted-foreground">{shortenAddress(from, 4)}</span>
              <ArrowRight className="h-3 w-3 text-blue-400" />
              <span className="font-mono text-muted-foreground">{shortenAddress(to ?? "", 4)}</span>
              <span className="ml-auto font-medium text-blue-300">{formatNative(nativeValue!, nativeSymbol, 5)}</span>
            </div>
          )}
          {tokenTransfers.slice(0, 8).map((t) => (
            <div key={`${t.txHash}-${t.logIndex}`} className="flex items-center gap-2 rounded-lg bg-purple-500/5 px-3 py-1.5 text-xs">
              <span className="font-mono text-muted-foreground">{shortenAddress(t.from, 4)}</span>
              <ArrowRight className="h-3 w-3 text-purple-400" />
              <span className="font-mono text-muted-foreground">{shortenAddress(t.to, 4)}</span>
              <span className="ml-auto font-medium text-purple-200">
                {formatAmount(t.amount, t.decimals)} {t.symbol ?? "tokens"}
              </span>
            </div>
          ))}
          {tokenTransfers.length > 8 && (
            <p className="text-center text-[11px] text-muted-foreground">+{tokenTransfers.length - 8} more transfers</p>
          )}
        </div>
      )}
    </div>
  );
}

import Link from "next/link";
import Image from "next/image";
import type { AddressTokensResponse } from "@/lib/explorer/types";
import { formatAmount, formatUsd } from "@/lib/explorer/format";
import { formatUsdPrice } from "@/lib/format";
import { holdingValueUsd, holdingsTotalUsd, sortHoldings } from "@/lib/explorer/holdings";
import { CopyButton } from "./ui/CopyButton";
import { EmptyState } from "./ui/primitives";

/**
 * ERC-20 holdings table for address/contract explorer pages. Server-rendered;
 * token cells link to the explorer token page. The USD columns only render
 * when the DEX prices at least one held token, so wallets full of unpriced
 * tokens don't get a dead column of dashes.
 */
export function AddressHoldings({ data }: { data: AddressTokensResponse }) {
  if (!data.tokens.length) {
    return (
      <EmptyState
        title="No token holdings"
        description="No positive ERC-20 balances indexed for this address. Balances are derived from indexed Transfer events."
      />
    );
  }

  const tokens = sortHoldings(data.tokens);
  const totalUsd = holdingsTotalUsd(tokens);
  const anyPriced = totalUsd != null;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>
          {tokens.length.toLocaleString()} token{tokens.length === 1 ? "" : "s"}
        </span>
        {anyPriced && (
          <span>
            Est. value{" "}
            <span className="font-medium tabular-nums text-foreground">{formatUsd(totalUsd)}</span>{" "}
            <span className="text-muted-foreground/70">(priced holdings only)</span>
          </span>
        )}
      </div>

      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-[11px] uppercase tracking-wide text-muted-foreground">
              <th className="pb-2 font-medium">#</th>
              <th className="pb-2 font-medium">Token</th>
              <th className="pb-2 text-right font-medium">Amount</th>
              {anyPriced && <th className="pb-2 text-right font-medium">Price</th>}
              {anyPriced && <th className="pb-2 text-right font-medium">Value</th>}
            </tr>
          </thead>
          <tbody className="divide-y divide-border/50">
            {tokens.map((t, i) => {
              const value = holdingValueUsd(t);
              return (
                <tr key={t.tokenAddress} className="transition-colors hover:bg-accent/30">
                  <td className="py-2.5 tabular-nums text-muted-foreground">{i + 1}</td>
                  <td className="py-2.5">
                    <span className="inline-flex items-center gap-2">
                      {t.image ? (
                        <Image src={t.image} alt="" width={20} height={20} className="h-5 w-5 rounded-full" unoptimized />
                      ) : (
                        <span className="flex h-5 w-5 items-center justify-center rounded-full bg-purple-500/10 text-[10px] font-semibold text-purple-400">
                          {t.symbol.slice(0, 1).toUpperCase()}
                        </span>
                      )}
                      <Link href={`/explorer/token/${t.tokenAddress}`} className="font-medium text-foreground hover:text-primary">
                        {t.symbol}
                      </Link>
                      <span className="max-w-[14rem] truncate text-xs text-muted-foreground">{t.name}</span>
                      <CopyButton value={t.tokenAddress} label="Copy token address" />
                    </span>
                  </td>
                  <td className="py-2.5 text-right tabular-nums">{formatAmount(t.balance, t.decimals)}</td>
                  {anyPriced && (
                    <td className="py-2.5 text-right tabular-nums text-muted-foreground">{formatUsdPrice(t.priceUsd)}</td>
                  )}
                  {anyPriced && (
                    <td className="py-2.5 text-right tabular-nums">{value != null ? formatUsd(value) : "—"}</td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {/* token_balances are double-precision approximations until the NUMERIC migration — never promise exactness. */}
      <p className="text-[11px] text-muted-foreground/70">
        Balances are derived from indexed transfer events and are approximate.
      </p>
    </div>
  );
}

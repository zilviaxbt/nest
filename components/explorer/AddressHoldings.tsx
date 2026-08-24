import Link from "next/link";
import Image from "next/image";
import type { AddressTokensResponse } from "@/lib/explorer/types";
import { formatAmount, formatUsd } from "@/lib/explorer/format";
import { formatUsdPrice } from "@/lib/format";
import { holdingValueUsd, holdingsTotalUsd, sortHoldings } from "@/lib/explorer/holdings";
import { CopyAckButton } from "@/components/intel/CopyAckButton";
import { EmptyState } from "./ui/primitives";
import { Th } from "./tables";

/**
 * ERC-20 holdings table for address/contract explorer pages — inherits the
 * Wave-1 table organism. Server-rendered; token cells link to the explorer
 * token page. The USD columns only render when the DEX prices at least one
 * held token, so wallets full of unpriced tokens don't get a dead column of
 * dashes.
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
        <span className="num">
          {tokens.length.toLocaleString()} token{tokens.length === 1 ? "" : "s"}
        </span>
        {anyPriced && (
          <span>
            Est. value{" "}
            <span className="num font-medium text-foreground">{formatUsd(totalUsd)}</span>{" "}
            <span className="text-muted-foreground/70">(priced holdings only)</span>
          </span>
        )}
      </div>

      <div className="overflow-x-auto">
        <table className="screener-table w-full text-[length:var(--table-fs)]">
          <thead>
            <tr className="border-b border-border">
              <Th align="right">#</Th>
              <Th>Token</Th>
              <Th align="right">Amount</Th>
              {anyPriced && <Th align="right">Price</Th>}
              {anyPriced && <Th align="right">Value</Th>}
            </tr>
          </thead>
          <tbody>
            {tokens.map((t, i) => {
              const value = holdingValueUsd(t);
              return (
                <tr key={t.tokenAddress} className="h-[var(--row-h)]">
                  <td className="num px-2 py-0 text-right text-muted-foreground whitespace-nowrap">{i + 1}</td>
                  <td className="px-2 py-0 whitespace-nowrap">
                    <span className="inline-flex items-center gap-2">
                      {t.image ? (
                        <Image src={t.image} alt="" width={20} height={20} className="h-5 w-5 rounded-full" unoptimized />
                      ) : (
                        <span className="flex h-5 w-5 items-center justify-center rounded-full bg-muted text-[10px] font-semibold text-muted-foreground">
                          {t.symbol.slice(0, 1).toUpperCase()}
                        </span>
                      )}
                      <Link
                        href={`/explorer/token/${t.tokenAddress}`}
                        className="font-medium text-foreground transition-colors hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                      >
                        {t.symbol}
                      </Link>
                      <span className="max-w-[14rem] truncate text-muted-foreground">{t.name}</span>
                      <CopyAckButton variant="quiet" value={t.tokenAddress} label="Copy token address" />
                    </span>
                  </td>
                  {/* Full 8-decimal precision: a holdings row is a statement of
                      record, and truncating it below what other explorers show
                      made our own number look wrong (owner-reported). */}
                  <td className="num px-2 py-0 text-right whitespace-nowrap" title={formatAmount(t.balance, t.decimals, 18)}>
                    {formatAmount(t.balance, t.decimals, 8)}
                  </td>
                  {anyPriced && (
                    <td className="num px-2 py-0 text-right text-muted-foreground whitespace-nowrap">{formatUsdPrice(t.priceUsd)}</td>
                  )}
                  {anyPriced && (
                    <td className="num px-2 py-0 text-right whitespace-nowrap">{value != null ? formatUsd(value) : "—"}</td>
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

import Link from "next/link";
import { Cuboid, ArrowRight } from "lucide-react";
import type { BlockSummary, NftTransferDto, TransferDto, TxSummary } from "@/lib/explorer/types";
import { formatAmount, formatNative, formatNumber, shortenHash } from "@/lib/explorer/format";
import { formatTokenId } from "@/lib/explorer/nft-display";
import { AddressChip } from "./ui/AddressChip";
import { BlockAge } from "./ui/BlockAge";
import { MethodBadge, StatusBadge } from "./ui/badges";
import { EmptyState } from "./ui/primitives";
import { TimeModeHeader } from "./ui/TimeModeHeader";

/**
 * Explorer listing tables — Aurora Wave 4. They inherit the Wave-1 table
 * organism (components/pairs/PairTable is the reference; the CSS lives on
 * .screener-table in app/globals.css): rows at var(--row-h) so all three
 * densities re-skin with zero forks, sticky solid-card thead with
 * .terminal-title headers, numerics right-aligned .num, hashes mono with
 * middle-ellipsis, row hover = the machined inset heat edge, and data
 * updates SNAP — rows never animate.
 */

/** .terminal-title header cell — same voice as the reference organism. */
export function Th({
  children,
  align = "left",
  className = "",
}: {
  children?: React.ReactNode;
  align?: "left" | "right";
  className?: string;
}) {
  return (
    <th
      className={`terminal-title h-8 px-2 align-middle font-medium whitespace-nowrap ${
        align === "right" ? "text-right" : "text-left"
      } ${className}`}
    >
      {children}
    </th>
  );
}

export function BlockTable({ blocks, nativeSymbol = "ETH" }: { blocks: BlockSummary[]; nativeSymbol?: string }) {
  if (!blocks.length) return <EmptyState title="No blocks indexed yet" />;
  return (
    <div className="overflow-x-auto">
      <table className="screener-table w-full text-[length:var(--table-fs)]">
        <thead>
          <tr className="border-b border-border">
            <Th>Block</Th>
            <Th><TimeModeHeader /></Th>
            <Th align="right">Txns</Th>
            <Th align="right">Transfers</Th>
            <Th align="right">Gas used</Th>
            <Th align="right">Value</Th>
          </tr>
        </thead>
        <tbody>
          {blocks.map((b) => (
            <tr key={b.hash} className="h-[var(--row-h)]">
              <td className="px-2 py-0 whitespace-nowrap">
                <Link
                  href={`/explorer/block/${b.number}`}
                  className="num inline-flex items-center gap-1.5 text-primary transition-colors hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                >
                  <Cuboid className="h-3.5 w-3.5" />
                  {b.number.toLocaleString()}
                </Link>
              </td>
              <td className="num px-2 py-0 text-muted-foreground whitespace-nowrap"><BlockAge ts={b.ts} /></td>
              <td className="num px-2 py-0 text-right whitespace-nowrap">{b.txCount}</td>
              <td className="num px-2 py-0 text-right text-muted-foreground whitespace-nowrap">{b.tokenTransferCount}</td>
              <td className="num px-2 py-0 text-right text-muted-foreground whitespace-nowrap">{formatNumber(Number(b.gasUsed), 0)}</td>
              <td className="num px-2 py-0 text-right whitespace-nowrap">{formatNative(b.nativeValue, nativeSymbol, 3)}</td>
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
      <table className="screener-table w-full text-[length:var(--table-fs)]">
        <thead>
          <tr className="border-b border-border">
            <Th>Txn hash</Th>
            <Th>Method</Th>
            {showBlock && <Th>Block</Th>}
            <Th><TimeModeHeader /></Th>
            <Th>From</Th>
            <Th>To</Th>
            <Th align="right">Value</Th>
            <Th align="right">Status</Th>
          </tr>
        </thead>
        <tbody>
          {transactions.map((t) => (
            <tr key={t.hash} className="h-[var(--row-h)]">
              <td className="px-2 py-0 whitespace-nowrap">
                <Link
                  href={`/explorer/tx/${t.hash}`}
                  title={t.hash}
                  className="font-mono text-primary transition-colors hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                >
                  {shortenHash(t.hash, 4)}
                </Link>
              </td>
              <td className="px-2 py-0 whitespace-nowrap"><MethodBadge method={t.methodName} selector={t.methodSelector} /></td>
              {showBlock && (
                <td className="px-2 py-0 whitespace-nowrap">
                  <Link
                    href={`/explorer/block/${t.blockNumber}`}
                    className="num text-primary transition-colors hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                  >
                    {t.blockNumber.toLocaleString()}
                  </Link>
                </td>
              )}
              <td className="num px-2 py-0 text-muted-foreground whitespace-nowrap"><BlockAge ts={t.ts} /></td>
              <td className="px-2 py-0 whitespace-nowrap"><AddressChip address={t.from} showCopy={false} /></td>
              <td className="px-2 py-0 whitespace-nowrap">
                <span className="inline-flex items-center gap-1">
                  <ArrowRight className="h-3 w-3 text-muted-foreground" />
                  {t.createdContract ? (
                    <AddressChip address={t.createdContract} kind="contract" name="Contract Creation" showCopy={false} />
                  ) : (
                    <AddressChip address={t.to} showCopy={false} />
                  )}
                </span>
              </td>
              <td className="num px-2 py-0 text-right whitespace-nowrap">{formatNative(t.value, nativeSymbol, 4)}</td>
              <td className="px-2 py-0 text-right whitespace-nowrap"><StatusBadge status={t.status} /></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * ERC-20 transfer listing shared by the address page (lead = the token) and
 * the token page (lead = the transaction). Same organism, one code path — the
 * lead column is the only fork the two contexts need.
 */
export function TransferTable({
  transfers,
  lead,
  fallbackDecimals,
}: {
  transfers: TransferDto[];
  /** First column: "token" (address page) or "tx" (token page). */
  lead: "token" | "tx";
  /** Decimals when a row omits them (token pages know the token's). */
  fallbackDecimals?: number | null;
}) {
  if (!transfers.length) return <EmptyState title="No token transfers" description="No ERC-20 transfers indexed for this view yet." />;
  return (
    <div className="overflow-x-auto">
      <table className="screener-table w-full text-[length:var(--table-fs)]">
        <thead>
          <tr className="border-b border-border">
            <Th>{lead === "token" ? "Token" : "Txn hash"}</Th>
            <Th>From</Th>
            <Th>To</Th>
            <Th align="right">Amount</Th>
            <Th><TimeModeHeader /></Th>
          </tr>
        </thead>
        <tbody>
          {transfers.map((t) => (
            <tr key={`${t.txHash}-${t.logIndex}`} className="h-[var(--row-h)]">
              <td className="px-2 py-0 whitespace-nowrap">
                {lead === "token" ? (
                  <AddressChip address={t.token} name={t.symbol ?? undefined} kind="token" showCopy={false} />
                ) : (
                  <Link
                    href={`/explorer/tx/${t.txHash}`}
                    title={t.txHash}
                    className="font-mono text-primary transition-colors hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                  >
                    {shortenHash(t.txHash, 4)}
                  </Link>
                )}
              </td>
              <td className="px-2 py-0 whitespace-nowrap"><AddressChip address={t.from} showCopy={false} /></td>
              <td className="px-2 py-0 whitespace-nowrap"><AddressChip address={t.to} showCopy={false} /></td>
              <td className="num px-2 py-0 text-right whitespace-nowrap">{formatAmount(t.amount, t.decimals ?? fallbackDecimals)}</td>
              <td className="num px-2 py-0 text-muted-foreground whitespace-nowrap"><BlockAge ts={t.ts} /></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Mint / burn / transfer voice for NFT rows — UI-state chip tier, static dots. */
function NftTransferKind({ isMint, isBurn }: { isMint: boolean; isBurn: boolean }) {
  if (isMint) {
    return <span className="inline-flex h-6 items-center rounded border border-success/30 bg-success/10 px-2 font-mono text-[11px] text-success">Mint</span>;
  }
  if (isBurn) {
    return <span className="inline-flex h-6 items-center rounded border border-destructive/30 bg-destructive/10 px-2 font-mono text-[11px] text-destructive">Burn</span>;
  }
  return <span className="font-mono text-[11px] text-muted-foreground">Transfer</span>;
}

/** ERC-721 transfer listing for NFT collection pages — same organism grammar. */
export function NftTransferTable({ transfers }: { transfers: NftTransferDto[] }) {
  if (!transfers.length) return <EmptyState title="No NFT transfers" description="No ERC-721 transfers indexed for this collection yet." />;
  return (
    <div className="overflow-x-auto">
      <table className="screener-table w-full text-[length:var(--table-fs)]">
        <thead>
          <tr className="border-b border-border">
            <Th>Txn hash</Th>
            <Th>Token ID</Th>
            <Th>From</Th>
            <Th>To</Th>
            <Th>Type</Th>
            <Th><TimeModeHeader /></Th>
          </tr>
        </thead>
        <tbody>
          {transfers.map((t) => (
            <tr key={`${t.txHash}-${t.logIndex}`} className="h-[var(--row-h)]">
              <td className="px-2 py-0 whitespace-nowrap">
                <Link
                  href={`/explorer/tx/${t.txHash}`}
                  title={t.txHash}
                  className="font-mono text-primary transition-colors hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                >
                  {shortenHash(t.txHash, 4)}
                </Link>
              </td>
              <td className="num px-2 py-0 whitespace-nowrap" title={`Token ID ${t.tokenId}`}>#{formatTokenId(t.tokenId, 12)}</td>
              <td className="px-2 py-0 whitespace-nowrap"><AddressChip address={t.from} showCopy={false} /></td>
              <td className="px-2 py-0 whitespace-nowrap"><AddressChip address={t.to} showCopy={false} /></td>
              <td className="px-2 py-0 whitespace-nowrap"><NftTransferKind isMint={t.isMint} isBurn={t.isBurn} /></td>
              <td className="num px-2 py-0 text-muted-foreground whitespace-nowrap"><BlockAge ts={t.ts} /></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

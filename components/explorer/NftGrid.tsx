"use client";

import { useState } from "react";
import Link from "next/link";
import Image from "next/image";
import { Loader2 } from "lucide-react";
import { cn } from "@/lib/utils";
import type { AddressNftsResponse, NftItem } from "@/lib/explorer/types";
import {
  formatTokenId,
  isNextImageAllowed,
  nftDisplayName,
  nftMonogram,
  placeholderGradient,
} from "@/lib/explorer/nft-display";
import { EmptyState } from "./ui/primitives";

/** Server-fetched page size; "Load more" pulls the same amount via the BFF. */
export const NFT_PAGE_SIZE = 24;

/**
 * NFT gallery for address/contract explorer pages. The first page is
 * server-fetched (SSR — the grid paints with the page); "Load more" appends
 * further pages through the /api/explorer BFF proxy. Tiles with no resolved
 * image render a deterministic gradient monogram placeholder instead of a
 * broken image — every owned token is shown, resolved or not.
 */
export function NftGrid({ address, initial }: { address: string; initial: AddressNftsResponse }) {
  const [items, setItems] = useState<NftItem[]>(initial.items);
  const [total, setTotal] = useState(initial.total);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (items.length === 0) {
    return (
      <EmptyState
        title="No NFTs"
        description="No NFTs indexed for this address. ERC-721 and ERC-1155 tokens appear as transfer events are indexed."
      />
    );
  }

  const loadMore = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/explorer/addresses/${encodeURIComponent(address)}/nfts?limit=${NFT_PAGE_SIZE}&offset=${items.length}`,
      );
      if (!res.ok) throw new Error("Request failed");
      const data = (await res.json()) as AddressNftsResponse;
      // Dedupe on (standard, contract, tokenId): ownership can shift between
      // pages, and a dual-standard contract may list the same id under both.
      const key = (i: NftItem) => `${i.standard ?? "erc721"}|${i.contract}|${i.tokenId}`;
      const seen = new Set(items.map(key));
      setItems([...items, ...data.items.filter((i) => !seen.has(key(i)))]);
      setTotal(data.total);
    } catch {
      setError("Could not load more NFTs. The indexer may be busy — try again.");
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-6">
        {items.map((item) => (
          <NftTile key={`${item.standard ?? "erc721"}-${item.contract}-${item.tokenId}`} item={item} />
        ))}
      </div>

      {items.length < total && (
        <div className="flex flex-col items-center gap-2">
          <button
            type="button"
            onClick={loadMore}
            disabled={loading}
            className="inline-flex h-8 items-center gap-2 rounded border border-border bg-secondary/50 px-3 text-[12px] font-medium text-foreground transition-colors duration-150 hover:bg-secondary disabled:pointer-events-none disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            {loading && <Loader2 className="h-3.5 w-3.5 motion-safe:animate-spin" />}
            Load more
            <span className="num text-[11px] text-muted-foreground">
              {items.length.toLocaleString("en-US")} / {total.toLocaleString("en-US")}
            </span>
          </button>
          {error && <p className="font-mono text-[11px] text-destructive">{error}</p>}
        </div>
      )}
    </div>
  );
}

/** Compact "×N" quantity for 1155 tiles; huge uint256 amounts are truncated. */
function formatAmountChip(amount: string): string {
  return amount.length > 9 ? `${amount.slice(0, 7)}…` : amount;
}

/** One square tile: image (or gradient monogram) + name/symbol and #tokenId. */
function NftTile({ item }: { item: NftItem }) {
  const [broken, setBroken] = useState(false);
  const url = broken ? null : item.imageUrl;
  const label = item.name?.trim() || item.symbol?.trim() || "Unknown collection";
  // ERC-1155 holdings are fungible quantities — surface the amount as a chip.
  const amountChip = item.standard === "erc1155" && item.amount != null ? item.amount : null;

  return (
    <Link
      href={`/explorer/token/${item.contract}`}
      title={nftDisplayName(item)}
      // Interaction law: borders sharpen on hover, nothing zooms or glows.
      className="overflow-hidden rounded border border-border bg-card transition-colors duration-150 hover:border-foreground/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
    >
      <div className="relative aspect-square w-full overflow-hidden bg-background/40">
        {url ? (
          isNextImageAllowed(url) ? (
            <Image
              src={url}
              alt={nftDisplayName(item)}
              fill
              sizes="(max-width: 640px) 50vw, (max-width: 768px) 33vw, (max-width: 1280px) 25vw, 200px"
              className="object-cover"
              onError={() => setBroken(true)}
            />
          ) : (
            // Arbitrary tokenURI hosts are outside next.config remotePatterns —
            // the optimizer would throw, so these load as a plain lazy <img>.
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={url}
              alt={nftDisplayName(item)}
              loading="lazy"
              onError={() => setBroken(true)}
              className="absolute inset-0 h-full w-full object-cover"
            />
          )
        ) : (
          <div
            className={cn(
              "flex h-full w-full flex-col items-center justify-center gap-1.5 bg-gradient-to-br",
              placeholderGradient(item.contract, item.tokenId),
            )}
          >
            <span className="text-2xl font-bold tracking-wider text-foreground/60">{nftMonogram(item)}</span>
            <span className="font-mono text-[10px] text-muted-foreground">#{formatTokenId(item.tokenId)}</span>
          </div>
        )}
        {amountChip && (
          <span
            title={`Quantity: ${amountChip}`}
            className="num absolute right-1.5 top-1.5 rounded border border-border bg-background/90 px-1.5 py-0.5 text-[10px] font-semibold text-foreground"
          >
            ×{formatAmountChip(amountChip)}
          </span>
        )}
      </div>
      <div className="flex items-baseline justify-between gap-1.5 px-2.5 py-2">
        <span className="truncate text-xs font-medium text-foreground">{label}</span>
        <span className="num shrink-0 text-[10px] text-muted-foreground" title={`Token ID ${item.tokenId}`}>
          #{formatTokenId(item.tokenId, 8)}
        </span>
      </div>
    </Link>
  );
}

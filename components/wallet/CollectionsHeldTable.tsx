"use client";

import { useState } from "react";
import Link from "next/link";
import { EM_DASH, formatUsdCompactMicro } from "@/lib/format";
import { floorSourceMeta, formatNativeAmount } from "@/lib/nft/leaderboard";
import type { NftHoldingInput } from "@/lib/portfolio/dashboard";

const nativeSymbol = process.env.NEXT_PUBLIC_NATIVE_CURRENCY_SYMBOL || "ETH";

/** Cover thumb that degrades to the letter badge on a broken URL — never
 * the browser's torn-image glyph (owner feedback 2026-08-29). */
function CoverThumb({ cover, label }: { cover: string | null; label: string }) {
  const [broken, setBroken] = useState(false);
  if (cover && !broken) {
    return (
      // eslint-disable-next-line @next/next/no-img-element
      <img
        src={cover}
        alt=""
        width={24}
        height={24}
        className="rounded shrink-0 object-cover"
        loading="lazy"
        onError={() => setBroken(true)}
      />
    );
  }
  return (
    <span className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded bg-muted/50 text-[9px] font-bold text-muted-foreground/70">
      {label.slice(0, 2).toUpperCase()}
    </span>
  );
}

/** Floor value + its provenance glyph — the pair is inseparable by design. */
function FloorValue({ value, source }: { value: number; source: "listing" | "last_sale" }) {
  const meta = floorSourceMeta(source);
  return (
    <span className="inline-flex items-center gap-1" title={meta.title}>
      <span
        aria-hidden
        className={
          meta.glyph === "solid"
            ? "h-1.5 w-1.5 shrink-0 rounded-full bg-muted-foreground/80"
            : "h-1.5 w-1.5 shrink-0 rounded-full border border-muted-foreground/80"
        }
      />
      <span className="sr-only">{meta.title}:</span>
      <span className="text-foreground">{formatNativeAmount(value)}</span>
    </span>
  );
}

/**
 * NFT collections this wallet holds — counts from the ownership index,
 * 24h floors with their provenance glyph (the same voice as the /nft
 * leaderboard), and est. value = floor × held, labeled est. and never
 * rendered without a floor. Solid card, like every table (AURORA D1).
 */
export function CollectionsHeldTable({
  nfts,
  ethUsd,
}: {
  nfts: NftHoldingInput[];
  ethUsd: number | null;
}) {
  if (nfts.length === 0) return null;
  return (
    <div className="rounded-lg border border-border bg-card overflow-hidden">
      <div className="px-4 py-3 border-b border-border/60 flex items-center justify-between">
        <div className="flex items-center gap-2.5">
          <h2 className="terminal-title">Collections held</h2>
          <span className="num text-[10px] text-muted-foreground/60">{nfts.length}</span>
        </div>
        <span className="text-[10px] text-muted-foreground/45">
          est. value = 24h floor × held
        </span>
      </div>
      <div className="overflow-x-auto">
        <table className="screener-table w-full text-[length:var(--table-fs)]">
          <thead>
            <tr>
              <th className="terminal-title h-8 px-4 text-left align-middle font-medium whitespace-nowrap">
                Collection
              </th>
              <th className="terminal-title h-8 px-4 text-right align-middle font-medium whitespace-nowrap">
                Held
              </th>
              <th className="terminal-title h-8 px-4 text-right align-middle font-medium whitespace-nowrap">
                Floor ({nativeSymbol})
              </th>
              <th className="terminal-title h-8 px-4 text-right align-middle font-medium whitespace-nowrap">
                Est. value
              </th>
            </tr>
          </thead>
          <tbody>
            {nfts.map((n) => (
              <tr key={n.contract} className="h-[var(--row-h)]">
                <td className="px-4 py-1">
                  <Link
                    href={`/nft/${n.contract}`}
                    className="flex items-center gap-2 min-w-0 group focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 rounded"
                  >
                    <CoverThumb cover={n.coverImage} label={n.name ?? n.contract.slice(2, 4)} />
                    <span className="pair-label truncate text-[11px] font-semibold text-foreground group-hover:text-primary transition-colors">
                      {n.name ?? `${n.contract.slice(0, 8)}…`}
                    </span>
                  </Link>
                </td>
                <td className="num px-4 py-1 text-right text-foreground/85">{n.heldCount}</td>
                <td className="num px-4 py-1 text-right">
                  {n.floorNative != null && n.floorSource != null ? (
                    <FloorValue value={n.floorNative} source={n.floorSource} />
                  ) : (
                    <span className="text-muted-foreground/40">{EM_DASH}</span>
                  )}
                </td>
                <td className="num px-4 py-1 text-right font-medium">
                  {n.estValueNative != null ? (
                    <span className="text-foreground">
                      {formatNativeAmount(n.estValueNative)} {nativeSymbol}
                      {ethUsd != null ? (
                        <span className="text-muted-foreground/55">
                          {" "}
                          ≈ {formatUsdCompactMicro(n.estValueNative * ethUsd)}
                        </span>
                      ) : null}
                    </span>
                  ) : (
                    <span className="text-muted-foreground/40">{EM_DASH}</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

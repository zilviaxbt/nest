"use client";

/**
 * NftLiveSalesWidget — the ten newest sales across EVERY collection, riding
 * beside the /nft page's Top Collections fan (owner ruling 2026-08-26).
 *
 * The Live Feed's manners: polls on a steady cadence, pauses while the tab
 * is hidden, and keeps the last good list through blips — an empty or failed
 * poll never blanks rows already showing. Each row links its collection;
 * numbers land as em dashes, never skeletons, once the first page is up.
 */

import { useEffect, useRef, useState } from "react";
import Image from "next/image";
import Link from "next/link";
import { EM_DASH, formatTimeAgo, tokenAccentTriple, tokenAvatarLetter } from "@/lib/format";
import { NATIVE_SYMBOL } from "@/lib/explorer/format";
import { formatNativeAmount } from "@/lib/nft/leaderboard";
import { displayImageUrl, shortAddr } from "@/lib/nft/collection";
import type { CSSProperties } from "react";

type RecentSale = {
  txHash: string;
  ts: number;
  contract: string;
  collectionName: string | null;
  tokenId: string;
  priceNative: number | null;
  buyer: string;
  image: string | null;
};

const POLL_MS = 12_000;
const ROWS = 10;

function RowArt({ image, name }: { image: string | null; name: string }) {
  const [err, setErr] = useState(false);
  const url = displayImageUrl(image);
  if (url && !err) {
    return (
      <Image
        src={url}
        alt=""
        width={28}
        height={28}
        unoptimized
        className="h-7 w-7 shrink-0 rounded object-cover"
        onError={() => setErr(true)}
      />
    );
  }
  return (
    <span
      className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded bg-token-accent/20 text-[10px] font-bold text-token-accent"
      style={{ "--token-accent": tokenAccentTriple(name) } as CSSProperties}
    >
      {tokenAvatarLetter(name)}
    </span>
  );
}

export function NftLiveSalesWidget() {
  const [rows, setRows] = useState<RecentSale[] | null>(null);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    // One read at a time: a tick that lands while the last one is still out
    // is skipped rather than stacked on a slow backend.
    let inFlight = false;
    const fetchOnce = () => {
      if (inFlight) return;
      inFlight = true;
      fetch(`/api/nft/recent-sales?limit=${ROWS}`)
        .then((r) => (r.ok ? r.json() : null))
        .then((data: { items?: RecentSale[] } | null) => {
          if (!alive.current || data == null) return; // blip — keep last good
          const items = Array.isArray(data.items) ? data.items : [];
          setRows((prev) => (items.length === 0 && prev && prev.length > 0 ? prev : items));
        })
        .catch(() => {
          /* keep the last good list */
        })
        .finally(() => {
          inFlight = false;
        });
    };
    fetchOnce();
    const id = window.setInterval(() => {
      if (document.hidden) return;
      fetchOnce();
    }, POLL_MS);
    return () => {
      alive.current = false;
      window.clearInterval(id);
    };
  }, []);

  // Endpoint absent (backend lagging the web deploy) or nothing indexed —
  // the widget stays out of the way rather than rendering an empty shell.
  if (rows != null && rows.length === 0) return null;

  return (
    <section className="min-w-0 rounded border border-border bg-card">
      <div className="flex items-baseline justify-between border-b border-border px-3 py-2">
        <h2 className="terminal-title text-foreground">Live Sales</h2>
        <span className="num text-[9px] text-muted-foreground/50">all collections</span>
      </div>
      {rows == null ? (
        <div className="space-y-1 p-2">
          {Array.from({ length: ROWS }).map((_, i) => (
            <div key={i} className="skeleton h-9 rounded" />
          ))}
        </div>
      ) : (
        <ul className="divide-y divide-border/60">
          {rows.map((s) => {
            const name = s.collectionName || shortAddr(s.contract) || s.contract;
            return (
              <li key={`${s.txHash}-${s.tokenId}`}>
                <Link
                  href={`/nft/${s.contract}`}
                  className="flex items-center gap-2 px-3 py-1.5 transition-colors hover:bg-primary/[0.04] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
                >
                  <RowArt image={s.image} name={name} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[11px] font-semibold text-foreground">
                      {name}
                    </span>
                    <span className="num block truncate text-[9px] text-muted-foreground/60">
                      #{s.tokenId.length > 8 ? `${s.tokenId.slice(0, 6)}…` : s.tokenId}
                      {" · "}
                      {shortAddr(s.buyer) ?? EM_DASH}
                    </span>
                  </span>
                  <span className="shrink-0 text-right">
                    <span className="num block text-[11px] font-semibold text-foreground">
                      {formatNativeAmount(s.priceNative) ?? EM_DASH} {NATIVE_SYMBOL}
                    </span>
                    <span className="num block text-[9px] text-muted-foreground/50">
                      {formatTimeAgo(s.ts * 1000, { minUnit: "m", nowLabel: "now", invalid: EM_DASH })}
                    </span>
                  </span>
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

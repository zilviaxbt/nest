"use client";

/**
 * The collection page's two art surfaces (owner ruling 2026-08-26): the hero
 * fan over the collection's standout tokens, and the paged mini-card gallery
 * of every token image. Both speak FanPair through the shared organisms
 * (HotPairsFan / MiniCardGrid) — no lookalike cards.
 *
 * HONESTY NOTE — the fan ranks by TOP SALE, not rarity. The owner asked for
 * "top 15 rarity", but nft_tokens.metadata is empty chain-wide (verified
 * 2026-08-26): no traits are ingested, so trait-frequency rarity cannot be
 * computed. Highest-sale-ever is the closest per-token distinction the index
 * can rank by today, and the section label says exactly that. When a rarity
 * engine lands, this deck re-keys and the label changes with it.
 *
 * The gallery pages by measured width: columns = whole cards that fit (same
 * clientWidth technique as LaunchCardStrip — immune to the phone-zoom trap),
 * page size = columns x 3 rows, so three full rows always fill the page and
 * Next/Prev walk the collection in honest page units.
 *
 * Both surfaces hide themselves quietly if their endpoint is unavailable
 * (the backend may lag the web deploy by minutes) — the tape below is
 * unaffected either way.
 */

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { FAN_CARD_COUNT, HotPairsFan, type FanPair } from "@/components/home/HotPairsFan";
import { MiniCardGrid } from "@/components/cards/MiniCardGrid";
import { EM_DASH, formatTimeAgo } from "@/lib/format";
import { NATIVE_SYMBOL } from "@/lib/explorer/format";
import { formatNativeAmount } from "@/lib/nft/leaderboard";
import { displayImageUrl, shortAddr } from "@/lib/nft/collection";

type TopSaleToken = {
  tokenId: string;
  topPriceNative: number;
  saleCount: number;
  lastTs: number;
  image: string | null;
};

type GalleryToken = {
  tokenId: string;
  imageUrl: string | null;
  owner: string;
  lastPriceNative: number | null;
};

/** `#1234`, ids longer than 10 chars middle-elided — uint256 ids can be huge. */
function tokenLabel(tokenId: string): string {
  return tokenId.length > 10 ? `#${tokenId.slice(0, 4)}…${tokenId.slice(-4)}` : `#${tokenId}`;
}

function topSaleToFanPair(t: TopSaleToken): FanPair {
  return {
    key: `top-${t.tokenId}`,
    href: "#sales-tape",
    symbol: tokenLabel(t.tokenId).slice(1), // the card renders its own $/# marker
    quote: "",
    image: displayImageUrl(t.image),
    volume24h: 0,
    change24h: null,
    priceUsd: null,
    foot: [
      [`Top ${NATIVE_SYMBOL}`, formatNativeAmount(t.topPriceNative) ?? EM_DASH],
      ["Sales", String(t.saleCount)],
      ["Last", formatTimeAgo(t.lastTs * 1000, { minUnit: "m", invalid: EM_DASH })],
      ["ID", tokenLabel(t.tokenId)],
    ],
  };
}

function galleryToFanPair(t: GalleryToken): FanPair {
  return {
    key: `tok-${t.tokenId}`,
    href: "#sales-tape",
    symbol: tokenLabel(t.tokenId).slice(1),
    quote: "",
    image: displayImageUrl(t.imageUrl),
    volume24h: 0,
    change24h: null,
    priceUsd: null,
    foot: [
      [`Last ${NATIVE_SYMBOL}`, formatNativeAmount(t.lastPriceNative) ?? EM_DASH],
      ["Owner", shortAddr(t.owner) ?? EM_DASH],
    ],
  };
}

export function TopSalesFan({ contract }: { contract: string }) {
  const [items, setItems] = useState<TopSaleToken[] | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch(`/api/nft/collection/${contract}/top-sales?limit=${FAN_CARD_COUNT}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((data: { items?: TopSaleToken[] } | null) => {
        if (!cancelled) setItems(Array.isArray(data?.items) ? data.items : []);
      })
      .catch(() => {
        if (!cancelled) setItems([]);
      });
    return () => {
      cancelled = true;
    };
  }, [contract]);

  if (items == null || items.length === 0) return null;

  return (
    <section className="min-w-0 overflow-hidden">
      <div className="flex items-center gap-2">
        <p className="font-mono text-[9px] font-semibold uppercase tracking-[0.1em] text-muted-foreground/60">
          Top sales · the collection&apos;s biggest receipts
        </p>
      </div>
      <HotPairsFan
        pairs={items.map(topSaleToFanPair)}
        ariaLabel="Top sales fan — arrow keys browse"
      />
    </section>
  );
}

const GALLERY_ROWS = 3;

export function TokenGallery({ contract }: { contract: string }) {
  const [pageItems, setPageItems] = useState<GalleryToken[] | null>(null);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(0);
  const [busy, setBusy] = useState(false);

  // Whole mini cards per row, measured from the section's own width — the
  // element-space read that stays true under the phone zoom.
  const boxRef = useRef<HTMLDivElement | null>(null);
  const [cols, setCols] = useState<number | null>(null);
  useLayoutEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const sync = () => {
      const cardW = window.matchMedia("(min-width: 640px)").matches ? 110 : 100;
      const gap = 8;
      const next = Math.max(2, Math.floor((el.clientWidth + gap) / (cardW + gap)));
      setCols((prev) => {
        if (prev !== null && prev !== next) setPage(0); // page size changed — restart
        return next;
      });
    };
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const pageSize = (cols ?? 0) * GALLERY_ROWS;

  useEffect(() => {
    if (pageSize === 0) return;
    let cancelled = false;
    setBusy(true);
    fetch(`/api/nft/collection/${contract}/tokens?limit=${pageSize}&offset=${page * pageSize}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((data: { items?: GalleryToken[]; total?: number } | null) => {
        if (cancelled) return;
        setPageItems(Array.isArray(data?.items) ? data.items : []);
        setTotal(typeof data?.total === "number" ? data.total : 0);
      })
      .catch(() => {
        if (!cancelled) setPageItems([]);
      })
      .finally(() => {
        if (!cancelled) setBusy(false);
      });
    return () => {
      cancelled = true;
    };
  }, [contract, page, pageSize]);

  const pageCount = pageSize > 0 ? Math.max(1, Math.ceil(total / pageSize)) : 1;
  const empty = pageItems != null && total === 0;

  return (
    <section ref={boxRef} className="min-w-0 space-y-1.5 overflow-hidden">
      {empty ? null : (
        <>
          <div className="flex items-baseline justify-between">
            <p className="font-mono text-[9px] font-semibold uppercase tracking-[0.1em] text-muted-foreground/60">
              Gallery{total > 0 ? ` · ${total.toLocaleString()} tokens` : ""}
            </p>
            {pageCount > 1 && (
              <div className="flex items-center gap-1.5">
                <span className="num text-[9px] text-muted-foreground/50">
                  page {page + 1} of {pageCount}
                </span>
                <button
                  type="button"
                  onClick={() => setPage((p) => Math.max(0, p - 1))}
                  disabled={page === 0 || busy}
                  className="rounded border border-border bg-secondary/50 px-2 py-0.5 text-[10px] font-medium text-foreground transition-colors hover:bg-secondary disabled:pointer-events-none disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                >
                  ← Prev
                </button>
                <button
                  type="button"
                  onClick={() => setPage((p) => Math.min(pageCount - 1, p + 1))}
                  disabled={page >= pageCount - 1 || busy}
                  className="rounded border border-border bg-secondary/50 px-2 py-0.5 text-[10px] font-medium text-foreground transition-colors hover:bg-secondary disabled:pointer-events-none disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                >
                  Next →
                </button>
              </div>
            )}
          </div>
          {pageItems == null || busy ? (
            <div
              className="grid grid-flow-col gap-2 overflow-hidden"
              style={{ gridTemplateRows: `repeat(${GALLERY_ROWS}, auto)` }}
            >
              {Array.from({ length: Math.min(pageSize || 12, 24) }).map((_, i) => (
                <div key={i} className="skeleton h-[170px] w-[100px] rounded-lg sm:w-[110px]" />
              ))}
            </div>
          ) : (
            <MiniCardGrid
              pairs={pageItems.map(galleryToFanPair)}
              rows={GALLERY_ROWS}
              ariaLabel="Token gallery — mini cards"
            />
          )}
        </>
      )}
    </section>
  );
}

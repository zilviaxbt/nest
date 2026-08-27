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
import Image from "next/image";
import Link from "next/link";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { FAN_CARD_COUNT, HotPairsFan, type FanPair } from "@/components/home/HotPairsFan";
import { MiniCardGrid } from "@/components/cards/MiniCardGrid";
import { EM_DASH, formatTimeAgo, tokenAccentTriple, tokenAvatarLetter } from "@/lib/format";
import { NATIVE_SYMBOL } from "@/lib/explorer/format";
import { formatNativeAmount } from "@/lib/nft/leaderboard";
import { displayImageUrl, shortAddr } from "@/lib/nft/collection";
import { explorerAddressUrl, explorerTxUrl } from "@/lib/explorer/links";
import type { CSSProperties } from "react";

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

/* ── Token popup (owner ruling 2026-08-27): click a card, meet the token —
   big art, owner, last sale, and its whole sale history with receipts.
   Listings and offers are STATED as un-indexed rather than faked: the
   nft_listings table is empty chain-wide and offers are not ingested, so a
   "not listed" claim would be one we cannot make. ── */

type TokenDetail = {
  tokenId: string;
  imageUrl: string | null;
  /** Null when the token predates the ownership backfill floor — see backend. */
  owner: string | null;
  sales: Array<{
    txHash: string;
    ts: number;
    priceNative: number | null;
    buyer: string;
    seller: string;
    venue: string;
  }>;
};

/** Parse the token id back out of a gallery/fan card key ("tok-7" / "top-7"). */
export function tokenIdFromCardKey(key: string): string | null {
  const m = /^(?:tok|top)-([0-9]{1,78})$/.exec(key);
  return m ? m[1] : null;
}

export function TokenDetailDialog({
  contract,
  tokenId,
  onClose,
}: {
  contract: string;
  /** Null = closed. */
  tokenId: string | null;
  onClose: () => void;
}) {
  const [detail, setDetail] = useState<TokenDetail | null>(null);
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");
  const [imgErr, setImgErr] = useState(false);

  useEffect(() => {
    if (tokenId === null) return;
    let cancelled = false;
    setState("loading");
    setDetail(null);
    setImgErr(false);
    fetch(`/api/nft/collection/${contract}/token/${tokenId}`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((data: TokenDetail) => {
        if (cancelled) return;
        setDetail(data);
        setState("ready");
      })
      .catch(() => {
        if (!cancelled) setState("error");
      });
    return () => {
      cancelled = true;
    };
  }, [contract, tokenId]);

  const img = detail ? displayImageUrl(detail.imageUrl) : null;
  const lastSale = detail?.sales[0] ?? null;

  return (
    <Dialog
      open={tokenId !== null}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:w-[560px]">
        <DialogTitle className="terminal-title text-[12px] font-semibold">
          Token #{tokenId ?? ""}
        </DialogTitle>
        {state === "error" ? (
          <p className="py-6 text-center text-[12px] text-muted-foreground">
            Token detail unavailable — close and try again.
          </p>
        ) : (
          <div className="space-y-3">
            {/* Big art — the whole point of the popup. */}
            <div className="relative mx-auto aspect-square w-full max-w-[420px] overflow-hidden rounded-lg border border-border bg-background/40">
              {state === "loading" ? (
                <div className="skeleton absolute inset-0" />
              ) : img && !imgErr ? (
                <Image
                  src={img}
                  alt={`Token #${tokenId ?? ""}`}
                  fill
                  unoptimized
                  className="object-contain"
                  onError={() => setImgErr(true)}
                />
              ) : (
                <div
                  className="absolute inset-0 flex items-center justify-center bg-token-accent/15"
                  style={{ "--token-accent": tokenAccentTriple(`#${tokenId ?? ""}`) } as CSSProperties}
                >
                  <span className="text-4xl font-bold text-token-accent">
                    {tokenAvatarLetter(`#${tokenId ?? "?"}`)}
                  </span>
                </div>
              )}
            </div>

            {/* Owner + last sale — the numbers we actually hold. */}
            <div className="grid grid-cols-2 gap-1.5">
              <div className="rounded border border-border bg-card/60 px-2.5 py-1.5">
                <p className="font-mono text-[8px] uppercase tracking-[0.1em] text-muted-foreground/60">
                  Owner
                </p>
                {detail?.owner ? (
                  <Link
                    href={explorerAddressUrl(detail.owner)}
                    className="num text-[12px] font-semibold text-foreground hover:text-primary"
                  >
                    {shortAddr(detail.owner) ?? EM_DASH}
                  </Link>
                ) : (
                  // Null owner = the token predates the ownership backfill —
                  // an em dash, never the last buyer (later transfers may
                  // have moved it; that would be a guess).
                  <span className="text-muted-foreground/50">{EM_DASH}</span>
                )}
              </div>
              <div className="rounded border border-border bg-card/60 px-2.5 py-1.5 text-right">
                <p className="font-mono text-[8px] uppercase tracking-[0.1em] text-muted-foreground/60">
                  Last sale
                </p>
                <p className="num text-[12px] font-semibold text-foreground">
                  {lastSale
                    ? `${formatNativeAmount(lastSale.priceNative) ?? EM_DASH} ${NATIVE_SYMBOL}`
                    : state === "ready"
                      ? "never sold"
                      : EM_DASH}
                </p>
              </div>
            </div>

            {/* Honesty line, not a fake zero: we do not index the order book. */}
            <p className="text-[10px] leading-snug text-muted-foreground/60">
              Live listings &amp; offers aren&apos;t indexed yet — the sales below are
              chain receipts.
            </p>

            {/* Sale history — every row links its transaction. */}
            <div>
              <p className="terminal-title mb-1 text-[10px]">
                Sales{detail && detail.sales.length > 0 ? ` · ${detail.sales.length}` : ""}
              </p>
              {state === "loading" ? (
                <div className="space-y-1">
                  <div className="skeleton h-7 rounded" />
                  <div className="skeleton h-7 rounded" />
                </div>
              ) : detail && detail.sales.length > 0 ? (
                <ul className="divide-y divide-border/60 rounded border border-border">
                  {detail.sales.map((s) => (
                    <li key={`${s.txHash}-${s.ts}`} className="flex items-center gap-2 px-2.5 py-1.5">
                      <span className="num w-16 shrink-0 text-[10px] text-muted-foreground/60">
                        {formatTimeAgo(s.ts * 1000, { minUnit: "m", maxUnit: "mo", invalid: EM_DASH })}
                      </span>
                      <span className="num shrink-0 text-[11px] font-semibold text-foreground">
                        {formatNativeAmount(s.priceNative) ?? EM_DASH} {NATIVE_SYMBOL}
                      </span>
                      <span className="num min-w-0 flex-1 truncate text-[10px] text-muted-foreground/60">
                        {shortAddr(s.seller) ?? EM_DASH} → {shortAddr(s.buyer) ?? EM_DASH}
                      </span>
                      <Link
                        href={explorerTxUrl(s.txHash)}
                        className="num shrink-0 text-[10px] text-muted-foreground underline underline-offset-2 hover:text-foreground"
                      >
                        tx ↗
                      </Link>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="rounded border border-border bg-card/60 px-3 py-3 text-[11px] text-muted-foreground">
                  No indexed sales for this token.
                </p>
              )}
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

export function TopSalesFan({ contract }: { contract: string }) {
  const [items, setItems] = useState<TopSaleToken[] | null>(null);
  const [openTokenId, setOpenTokenId] = useState<string | null>(null);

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
        ariaLabel="Top sales fan — arrow keys browse, Enter opens the token"
        onOpen={(pair) => setOpenTokenId(tokenIdFromCardKey(pair.key))}
      />
      <TokenDetailDialog
        contract={contract}
        tokenId={openTokenId}
        onClose={() => setOpenTokenId(null)}
      />
    </section>
  );
}

const GALLERY_ROWS = 3;

export function TokenGallery({ contract }: { contract: string }) {
  const [pageItems, setPageItems] = useState<GalleryToken[] | null>(null);
  const [openTokenId, setOpenTokenId] = useState<string | null>(null);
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
              onOpen={(pair) => setOpenTokenId(tokenIdFromCardKey(pair.key))}
            />
          )}
          <TokenDetailDialog
            contract={contract}
            tokenId={openTokenId}
            onClose={() => setOpenTokenId(null)}
          />
        </>
      )}
    </section>
  );
}

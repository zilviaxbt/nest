"use client";

/**
 * /nft — NFT Stage A leaderboard, a MARKETS-zone data surface on the
 * screener-table organism (var(--row-h) rows, sticky solid-card thead, .num
 * data voice, em-dash placeholders, hover heat edge from the shared CSS).
 * Mobile pinning rides the .nft-table contract in globals.css (# +
 * Collection pin left, numeric columns scroll behind — the .launch-table
 * pattern with this table's own column set).
 *
 * Honesty rules carried from lib/nft/leaderboard:
 *   - default sort is UNIQUE BUYERS (distinct buyers are the hardest number
 *     to fake) and the description row says so;
 *   - a floor never renders without its source glyph (solid dot = live
 *     listings, hollow dot = lowest recent sale);
 *   - the wash flag appears only at score >= 0.5 and opens an explanation
 *     popover (which detectors fired and what each one saw), not a verdict;
 *   - numbers never skeleton — they land as em dashes.
 */

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { CSSProperties, MouseEvent as ReactMouseEvent } from "react";
import Image from "next/image";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { EmptyState, ErrorState } from "@/components/explorer/ui/primitives";
import { NATIVE_SYMBOL } from "@/lib/explorer/format";
import { EM_DASH, tokenAccentTriple, tokenAvatarLetter } from "@/lib/format";
import { displayImageUrl } from "@/lib/nft/collection";
import {
  ammChip,
  buildLeaderboardQuery,
  collectionLabel,
  DEFAULT_NFT_SORT,
  DEFAULT_NFT_WINDOW,
  floorCell,
  floorSourceMeta,
  formatCount,
  formatNativeAmount,
  formatShare,
  NFT_WINDOWS,
  standardChip,
  parseCoverage,
  washChip,
  type NftCoverage,
  type NftCollectionRow,
  type NftSortDir,
  type NftSortKey,
  type NftWindow,
  type WashChip,
} from "@/lib/nft/leaderboard";

import { FAN_CARD_COUNT, HotPairsFan } from "@/components/home/HotPairsFan";
import { MiniCardGrid } from "@/components/cards/MiniCardGrid";
import { heroFanRows, nftRowToFanPair } from "@/lib/nft/fan";
import { NftLiveSalesWidget } from "@/components/nft/NftLiveSalesWidget";

const PAGE_LIMIT = 100;

/** How many collections the mini-card gallery browses (two rows of ~12). */
const GALLERY_COUNT = 24;

const WINDOW_LABELS: Record<NftWindow, string> = {
  "1h": "1H",
  "24h": "24H",
  "7d": "7D",
  "30d": "30D",
};

const SORT_LABELS: Record<NftSortKey, string> = {
  unique_buyers: "Buyers",
  sale_count: "Sales",
  volume_native: "Volume",
  floor_native: "Floor",
  median_native: "Median",
  holders: "Holders",
};

/* ── Small organs ─────────────────────────────────────────────────────── */

/** Numbers never skeleton — a muted em dash holds the cell. */
function Dash() {
  return <span className="text-muted-foreground/50">{EM_DASH}</span>;
}

/** Collection image with the letter-avatar fallback. Square-ish (rounded 4px):
 *  collections are contracts, not tokens — the circle stays the token voice. */
function CollectionImg({ name, url, size = 20 }: { name: string; url?: string | null; size?: number }) {
  const [err, setErr] = useState(false);
  if (url && !err) {
    return (
      <Image
        src={url}
        alt={name}
        width={size}
        height={size}
        unoptimized
        className="shrink-0 rounded object-cover"
        style={{ width: size, height: size }}
        onError={() => setErr(true)}
      />
    );
  }
  return (
    <span
      className="inline-flex shrink-0 items-center justify-center rounded bg-token-accent/20 font-bold text-token-accent"
      style={
        {
          width: size,
          height: size,
          fontSize: size * 0.45,
          "--token-accent": tokenAccentTriple(name),
        } as CSSProperties
      }
    >
      {tokenAvatarLetter(name)}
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
 * The wash flag + its explanation popover. Rendered through a PORTAL into
 * document.body: `position: fixed` alone is not enough here, because an
 * ancestor with a transform (the page-enter animation) becomes the containing
 * block and the "fixed" card ends up positioned — and clipped — inside the
 * table's overflow scroller (owner-reported: the card cut off mid-sentence).
 * The portal escapes every ancestor; the card also flips above the button
 * when the viewport below is too short. Closes on outside click, Escape,
 * scroll, and resize.
 */
function WashFlag({ chip, label }: { chip: WashChip; label: string }) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);

  const toggle = () => {
    if (!open && btnRef.current) {
      const r = btnRef.current.getBoundingClientRect();
      const width = 300;
      // Estimated card height for the flip decision; the card is content-sized
      // but this only decides above-vs-below, not exact placement.
      const estHeight = 200 + chip.reasons.length * 44;
      const left = Math.max(8, Math.min(r.right - width, window.innerWidth - width - 8));
      const below = r.bottom + 6;
      const top =
        below + estHeight > window.innerHeight - 8 && r.top - estHeight - 6 > 8
          ? r.top - estHeight - 6
          : below;
      setPos({ top, left });
    }
    setOpen((o) => !o);
  };

  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    const onPointer = (e: MouseEvent) => {
      const t = e.target as Node;
      if (btnRef.current?.contains(t) || cardRef.current?.contains(t)) return;
      close();
    };
    window.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onPointer);
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("keydown", onKey);
      document.removeEventListener("mousedown", onPointer);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
    };
  }, [open]);

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        onClick={toggle}
        aria-expanded={open}
        title="Wash-trade detectors fired — click for what they saw"
        className="inline-flex items-center gap-1 rounded-full border border-heat/40 bg-heat/[0.12] px-1.5 py-px font-mono text-[9px] font-semibold uppercase tracking-[0.08em] text-heat transition-colors duration-150 hover:border-heat/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
      >
        wash?
      </button>
      {open && pos && createPortal(
        <div
          ref={cardRef}
          role="dialog"
          aria-label={`Why ${label} carries a wash flag`}
          className="l2-cast fixed z-50 w-[300px] rounded border border-border bg-card p-3 text-left"
          style={{ top: pos.top, left: pos.left }}
        >
          <p className="terminal-title">Why this flag?</p>
          <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">
            Detectors scored this collection&apos;s tape at{" "}
            <span className="num text-foreground">{Math.round(chip.score * 100)}/100</span>. That is
            a reading of the prints, not a verdict on the collection.
          </p>
          {chip.reasons.length > 0 ? (
            <ul className="mt-2 space-y-1.5">
              {chip.reasons.map((r) => (
                <li key={r.name} className="text-[11px] leading-relaxed">
                  <span className="font-mono text-[10px] uppercase tracking-[0.08em] text-heat">
                    {r.name}
                  </span>
                  <span className="block text-muted-foreground">{r.explanation}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-2 text-[11px] text-muted-foreground">
              The feed did not name the fired detectors for this row.
            </p>
          )}
        </div>,
        document.body,
      )}
    </>
  );
}

/** Sortable header cell — terminal-title voice, 8px ▼/▲ in primary when active. */
function SortHeader({
  label,
  sortKey,
  current,
  dir,
  onSort,
  title,
}: {
  label: string;
  sortKey: NftSortKey;
  current: NftSortKey;
  dir: NftSortDir;
  onSort: (k: NftSortKey) => void;
  title?: string;
}) {
  const active = current === sortKey;
  return (
    <th
      className="terminal-title h-8 px-2 text-right align-middle font-medium whitespace-nowrap"
      aria-sort={active ? (dir === "desc" ? "descending" : "ascending") : undefined}
      title={title}
    >
      <button
        type="button"
        onClick={() => onSort(sortKey)}
        data-active={active || undefined}
        className={`inline-flex items-center gap-0.5 align-middle transition-colors duration-150 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
          active ? "text-foreground" : ""
        }`}
      >
        {label}
        {active && (
          <span aria-hidden className="text-[8px] leading-none text-primary">
            {dir === "desc" ? "▼" : "▲"}
          </span>
        )}
      </button>
    </th>
  );
}

const thLeft = "terminal-title h-8 px-2 text-left align-middle font-medium whitespace-nowrap";

/* ── The page ─────────────────────────────────────────────────────────── */

export default function NftLeaderboardClient() {
  const router = useRouter();
  const [windowKey, setWindowKey] = useState<NftWindow>(DEFAULT_NFT_WINDOW);
  const [sort, setSort] = useState<NftSortKey>(DEFAULT_NFT_SORT);
  const [dir, setDir] = useState<NftSortDir>("desc");
  const [longTail, setLongTail] = useState(false);
  const [rows, setRows] = useState<NftCollectionRow[] | null>(null);
  const [coverage, setCoverage] = useState<NftCoverage | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(false);
    const qs = buildLeaderboardQuery({
      window: windowKey,
      sort,
      dir,
      limit: PAGE_LIMIT,
      offset: 0,
      all: longTail,
    });
    fetch(`/api/nft/leaderboard?${qs}`)
      .then(async (r) => {
        if (!r.ok) throw new Error(String(r.status));
        return r.json();
      })
      .then((data: { rows?: unknown; coverage?: unknown }) => {
        setCoverage(parseCoverage(data));
        if (cancelled) return;
        setRows(Array.isArray(data?.rows) ? (data.rows as NftCollectionRow[]) : []);
      })
      .catch(() => {
        if (!cancelled) setError(true);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [windowKey, sort, dir, longTail, retryNonce]);

  const handleSort = (k: NftSortKey) => {
    if (k === sort) {
      setDir((d) => (d === "desc" ? "asc" : "desc"));
    } else {
      setSort(k);
      setDir("desc");
    }
  };

  const haveRows = rows != null && rows.length > 0;

  return (
    <div className="space-y-4">
      {/* ── Header + the anti-wash explainer in the description row ───── */}
      <section className="space-y-1">
        <h1 className="terminal-title text-foreground">NFT Collections</h1>
        <p className="text-[11px] text-muted-foreground">
          {sort === "unique_buyers"
            ? "Ranked by distinct buyers — the hardest number to fake."
            : `Ranked by ${SORT_LABELS[sort].toLowerCase()} — Buyers is the wash-resistant default.`}
        </p>
        {coverage && (
          /* Coverage counter — a live database fact, stated with its honest
             attributed/total split (4 of 5 venues remain unattributed). */
          <p
            className="num text-[10px] text-muted-foreground/60"
            title="Counted from our own genesis-complete sales index. Attributed = sales our decoders tie to a named venue contract; the rest are counted, never hidden."
          >
            {coverage.salesIndexed.toLocaleString()} sales indexed since genesis
            {" · "}
            {coverage.venueAttributed.toLocaleString()} venue-attributed
          </p>
        )}
      </section>

      {/* ── Window tabs + long-tail toggle ────────────────────────────── */}
      <div className="border-b border-border">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center" role="tablist" aria-label="Leaderboard window">
            {NFT_WINDOWS.map((w) => (
              <button
                key={w}
                type="button"
                role="tab"
                aria-selected={windowKey === w}
                onClick={() => setWindowKey(w)}
                className={`relative h-9 px-3 text-[13px] font-semibold transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
                  windowKey === w ? "text-foreground" : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {WINDOW_LABELS[w]}
                {windowKey === w && (
                  <span aria-hidden className="absolute inset-x-0 bottom-0 h-0.5 bg-primary" />
                )}
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={() => setLongTail((v) => !v)}
            aria-pressed={longTail}
            title="Include collections under the 25-sale floor"
            className={`mb-1 inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 font-mono text-[9px] font-semibold uppercase tracking-[0.08em] transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
              longTail
                ? "border-primary/60 bg-primary/[0.10] text-foreground"
                : "border-border bg-secondary/50 text-muted-foreground hover:bg-secondary hover:text-foreground"
            }`}
          >
            Long tail
          </button>
        </div>
      </div>

      {/* ── Board ─────────────────────────────────────────────────────── */}
      {loading ? (
        // Geometry-matched skeletons: header bar + rows at var(--row-h).
        // Numbers never skeleton — they land as em dashes.
        <div className="space-y-1">
          <div className="skeleton h-8 rounded" />
          {Array.from({ length: 12 }).map((_, i) => (
            <div key={i} className="skeleton h-[var(--row-h)] rounded" />
          ))}
        </div>
      ) : error ? (
        <div className="space-y-3">
          <ErrorState
            title="NFT feed unavailable"
            description="The collections endpoint did not answer. It retries when you switch a control, or retry now."
          />
          <div className="flex justify-center">
            <button
              type="button"
              onClick={() => setRetryNonce((n) => n + 1)}
              className="inline-flex h-8 items-center rounded border border-border bg-secondary/50 px-3 text-[12px] font-medium text-foreground transition-colors duration-150 hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
            >
              Retry
            </button>
          </div>
        </div>
      ) : !haveRows ? (
        <EmptyState
          title="No indexed NFT sales yet"
          description={
            longTail
              ? "Even with the long tail included, nothing is indexed for this window — the normalizer may still be backfilling."
              : "The normalizer may still be backfilling. Collections appear here as soon as indexed sales land — the long-tail toggle also shows collections under the 25-sale floor."
          }
        />
      ) : (
        <>
          {/* ── Top Collections fan + the live-sales rail beside it (owner
              ruling 2026-08-26). Fan: artwork leading — rows follow the
              active sort but collections WITH covers deal first, because only
              a few percent of the long tail carry one and a hand of letter
              avatars would defeat the point. Wash flags ride the badge. ── */}
          <div className="flex flex-col gap-4 xl:flex-row xl:items-start">
            <section className="min-w-0 flex-1 overflow-hidden">
              <div className="mb-2 flex items-center gap-2">
                <h2 className="terminal-title text-foreground">Top Collections</h2>
                <span className="num text-[10px] text-muted-foreground/40">
                  by {SORT_LABELS[sort].toLowerCase()} · art first
                </span>
              </div>
              <HotPairsFan
                pairs={heroFanRows(rows, FAN_CARD_COUNT).map(nftRowToFanPair)}
                ariaLabel="Top collections fan — arrow keys browse, Enter opens the focused collection"
              />
            </section>
            <div className="w-full xl:w-[340px] xl:shrink-0">
              <NftLiveSalesWidget />
            </div>
          </div>

          {/* ── Gallery — the browse surface, same ranking as the table ── */}
          <section className="min-w-0 overflow-hidden">
            <div className="mb-2 flex items-center gap-2">
              <h2 className="terminal-title text-foreground">Gallery</h2>
              <span className="num text-[10px] text-muted-foreground/40">
                top {Math.min(GALLERY_COUNT, rows.length)} · {WINDOW_LABELS[windowKey].toLowerCase()} window
              </span>
            </div>
            <MiniCardGrid
              pairs={rows.slice(0, GALLERY_COUNT).map(nftRowToFanPair)}
              rows={2}
              ariaLabel="Collection gallery — mini cards"
            />
          </section>

        <section className="space-y-2">
          <div className="flex items-center justify-between">
            <h2 className="terminal-title text-foreground">All Collections</h2>
            <span className="num text-[10px] text-muted-foreground/40">
              {rows.length} collections · {WINDOW_LABELS[windowKey].toLowerCase()} window
              {longTail ? " · long tail" : ""}
            </span>
          </div>
          <div className="overflow-x-auto rounded border border-border bg-card">
            <table className="nft-table screener-table w-full text-[length:var(--table-fs)]">
              <thead>
                <tr className="border-b border-border">
                  <th className={`${thLeft} w-9`}>#</th>
                  <th className={thLeft}>Collection</th>
                  <SortHeader
                    label={`Floor ${NATIVE_SYMBOL}`}
                    sortKey="floor_native"
                    current={sort}
                    dir={dir}
                    onSort={handleSort}
                    title="Solid dot = from live listings · hollow dot = lowest recent sale"
                  />
                  <SortHeader
                    label="Sales"
                    sortKey="sale_count"
                    current={sort}
                    dir={dir}
                    onSort={handleSort}
                  />
                  <SortHeader
                    label="Buyers"
                    sortKey="unique_buyers"
                    current={sort}
                    dir={dir}
                    onSort={handleSort}
                    title="Distinct buying wallets — the hardest number to fake"
                  />
                  <SortHeader
                    label="Median"
                    sortKey="median_native"
                    current={sort}
                    dir={dir}
                    onSort={handleSort}
                    title={`Median sale price (${NATIVE_SYMBOL})`}
                  />
                  <SortHeader
                    label={`Volume ${NATIVE_SYMBOL}`}
                    sortKey="volume_native"
                    current={sort}
                    dir={dir}
                    onSort={handleSort}
                  />
                  <SortHeader
                    label="Holders / Top-10"
                    sortKey="holders"
                    current={sort}
                    dir={dir}
                    onSort={handleSort}
                    title="Holder count · share of supply in the top 10 wallets"
                  />
                  <th className="terminal-title h-8 w-14 px-2 text-right align-middle font-medium whitespace-nowrap">
                    <span className="sr-only">Wash flag</span>
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {rows.map((row, idx) => {
                  const label = collectionLabel(row);
                  const std = standardChip(row.standard);
                  const floor = floorCell(row);
                  const wash = washChip(row);
                  const amm = ammChip(row);
                  const sales = formatCount(row.sale_count);
                  const buyers = formatCount(row.unique_buyers);
                  const sellers = formatCount(row.unique_sellers);
                  const median = formatNativeAmount(row.median_native);
                  const volume = formatNativeAmount(row.volume_native);
                  const holders = formatCount(row.holders);
                  const share = formatShare(row.top10_share);
                  const href = `/nft/${row.contract}`;
                  const handleRowClick = (e: ReactMouseEvent<HTMLTableRowElement>) => {
                    if (e.defaultPrevented) return;
                    if ((e.target as HTMLElement).closest("a,button")) return;
                    router.push(href);
                  };
                  return (
                    <tr
                      key={row.contract}
                      className="group h-[var(--row-h)] cursor-pointer"
                      onClick={handleRowClick}
                    >
                      <td className="num px-2 py-0 whitespace-nowrap text-muted-foreground/50">
                        {idx + 1}
                      </td>
                      <td className="px-2 py-0 whitespace-nowrap">
                        <Link
                          href={href}
                          className="flex items-center gap-1.5 rounded text-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                        >
                          <CollectionImg name={label} url={displayImageUrl(row.imageUrl)} size={20} />
                          <span className="pair-label max-w-[180px] truncate font-semibold transition-colors">
                            {label}
                          </span>
                          {std && (
                            <span className="shrink-0 rounded-full bg-muted/40 px-1 py-px font-mono text-[8px] font-semibold uppercase tracking-[0.06em] text-muted-foreground">
                              {std}
                            </span>
                          )}
                        </Link>
                      </td>
                      <td className="num px-2 py-0 text-right whitespace-nowrap">
                        {floor ? <FloorValue value={floor.value} source={floor.source} /> : <Dash />}
                      </td>
                      <td className="num px-2 py-0 text-right whitespace-nowrap">
                        {sales != null ? <span className="text-foreground">{sales}</span> : <Dash />}
                      </td>
                      <td
                        className="num px-2 py-0 text-right whitespace-nowrap"
                        title={sellers != null ? `${sellers} distinct sellers in the same window` : undefined}
                      >
                        {buyers != null ? (
                          <span className="font-semibold text-foreground">{buyers}</span>
                        ) : (
                          <Dash />
                        )}
                      </td>
                      <td className="num px-2 py-0 text-right whitespace-nowrap">
                        {median != null ? <span className="text-foreground">{median}</span> : <Dash />}
                      </td>
                      <td className="num px-2 py-0 text-right whitespace-nowrap">
                        {volume != null ? (
                          <span className="inline-flex items-center gap-1">
                            <span className="text-foreground">{volume}</span>
                            {amm && (
                              <span
                                className="rounded-full bg-muted/40 px-1 py-px font-mono text-[8px] font-semibold uppercase tracking-[0.06em] text-muted-foreground"
                                title={`${formatNativeAmount(amm.volume)} ${NATIVE_SYMBOL} through AMM pools${
                                  amm.swaps != null ? ` · ${formatCount(amm.swaps)} swaps` : ""
                                }`}
                              >
                                amm
                              </span>
                            )}
                          </span>
                        ) : (
                          <Dash />
                        )}
                      </td>
                      <td className="num px-2 py-0 text-right whitespace-nowrap">
                        {holders != null || share != null ? (
                          <span>
                            {holders != null ? (
                              <span className="text-foreground">{holders}</span>
                            ) : (
                              <Dash />
                            )}
                            {share != null && (
                              <span className="text-muted-foreground/60"> · {share}</span>
                            )}
                          </span>
                        ) : (
                          <Dash />
                        )}
                      </td>
                      <td className="px-2 py-0 text-right whitespace-nowrap">
                        {wash && <WashFlag chip={wash} label={label} />}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
        </>
      )}
    </div>
  );
}

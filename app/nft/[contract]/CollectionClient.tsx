"use client";

/**
 * NFT collection detail (Stage B) — the client half. Window switcher over the
 * backend's precomputed stats, wash panel with plain-English detector lines,
 * venue split with the unattributed slice stated, and the cursor-paged sales
 * tape where EVERY row links its transaction — the receipts are the feature.
 *
 * Honesty rules carried from /nft (lib/nft/leaderboard) and the tape module
 * (lib/nft/collection): floors carry their source glyph or don't render; the
 * wash panel describes what detectors saw, never a verdict; numbers land as
 * em dashes, not skeletons; dropped tape rows are counted out loud.
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { EM_DASH, formatTimeAgo } from "@/lib/format";
import { NATIVE_SYMBOL } from "@/lib/explorer/format";
import {
  floorCell,
  floorSourceMeta,
  formatCount,
  formatNativeAmount,
  formatShare,
  washReasonExplanation,
  WASH_SCORE_THRESHOLD,
} from "@/lib/nft/leaderboard";
import { TokenGallery, TopSalesFan } from "@/app/nft/[contract]/CollectionGallery";
import { CreateAlertDialog } from "@/components/alerts/CreateAlertDialog";
import {
  displayImageUrl,
  parseTapePage,
  shortAddr,
  UNATTRIBUTED_EXPLAINER,
  venueSlices,
  windowByLabel,
  windowWash,
  type CollectionDetail,
  type SaleRow,
} from "@/lib/nft/collection";

const WINDOWS = ["1h", "24h", "7d", "30d"] as const;
type WindowLabel = (typeof WINDOWS)[number];
const TAPE_PAGE = 50;

export function CollectionClient({
  initialDetail,
  contract,
}: {
  initialDetail: CollectionDetail;
  contract: string;
}) {
  const [detail] = useState(initialDetail);
  const [win, setWin] = useState<WindowLabel>("24h");

  const w = useMemo(() => windowByLabel(detail, win), [detail, win]);
  const wash = useMemo(() => windowWash(w), [w]);
  const venues = useMemo(() => venueSlices(detail.venues), [detail.venues]);
  const floor = w
    ? floorCell({ floor_native: w.floorNative ?? null, floor_source: w.floorSource ?? null })
    : null;

  /* ── Sales tape (cursor-paged) ── */
  const [rows, setRows] = useState<SaleRow[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [dropped, setDropped] = useState(0);
  const [tapeState, setTapeState] = useState<"loading" | "ready" | "error">("loading");
  const [loadingMore, setLoadingMore] = useState(false);

  const fetchPage = useCallback(
    async (after: string | null) => {
      const qs = new URLSearchParams({ limit: String(TAPE_PAGE) });
      if (after) qs.set("cursor", after);
      const res = await fetch(`/api/nft/collection/${contract}/tape?${qs}`);
      if (!res.ok) throw new Error(`tape ${res.status}`);
      return parseTapePage(await res.json());
    },
    [contract],
  );

  useEffect(() => {
    let alive = true;
    fetchPage(null)
      .then((page) => {
        if (!alive) return;
        setRows(page.items);
        setCursor(page.nextCursor);
        setDropped(page.dropped);
        setTapeState("ready");
      })
      .catch(() => {
        if (alive) setTapeState("error");
      });
    return () => {
      alive = false;
    };
  }, [fetchPage]);

  const loadMore = useCallback(() => {
    if (!cursor || loadingMore) return;
    setLoadingMore(true);
    fetchPage(cursor)
      .then((page) => {
        setRows((prev) => [...prev, ...page.items]);
        setCursor(page.nextCursor);
        setDropped((d) => d + page.dropped);
      })
      .catch(() => {
        /* keep what we have; the button stays for a retry */
      })
      .finally(() => setLoadingMore(false));
  }, [cursor, loadingMore, fetchPage]);

  const name = detail.name || shortAddr(detail.contract) || detail.contract;

  /** The header's "Create alert" dialog, prefilled with this collection. */
  const [alertOpen, setAlertOpen] = useState(false);

  return (
    <div data-surface="solid" className="page-enter space-y-4">
      {/* ── Header ── */}
      <section className="space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <CoverThumb url={displayImageUrl(detail.coverImage)} name={name} />
          <h1 className="terminal-title text-foreground">{name}</h1>
          {detail.symbol && <span className="num text-[11px] text-muted-foreground/70">{detail.symbol}</span>}
          {detail.standard && (
            <span className="rounded border border-border/80 bg-muted/40 px-1 py-px font-mono text-[8px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
              {detail.standard}
            </span>
          )}
          {/* NFT alerts (owner mandate 2026-08-27) — same entry-point grammar
              as /launchpads' header: the dialog opens prefilled with THIS
              collection, on the floor kind. */}
          <button
            type="button"
            onClick={() => setAlertOpen(true)}
            className="ml-auto inline-flex items-center gap-1.5 rounded border border-border bg-secondary/50 px-2.5 py-1 text-[10px] font-medium text-foreground transition-colors hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            <svg
              viewBox="0 0 24 24"
              className="h-3 w-3"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden
            >
              <path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9" />
              <path d="M13.73 21a2 2 0 0 1-3.46 0" />
            </svg>
            Create alert
          </button>
        </div>
        <p className="break-all font-mono text-[10px] text-muted-foreground/70">
          <Link href={`/explorer/address/${detail.contract}`} className="hover:text-foreground">
            {detail.contract}
          </Link>
        </p>
        <p className="num text-[10px] text-muted-foreground/60">
          {formatCount(detail.lifetimeSales) ?? EM_DASH} lifetime sales
          {" · "}
          {formatCount(detail.holderCount) ?? EM_DASH} holders
          {detail.firstSaleTs ? ` · first sale ${formatTimeAgo(detail.firstSaleTs * 1000, { maxUnit: "mo", invalid: EM_DASH })}` : ""}
        </p>
      </section>

      {/* ── Window switcher + stats ── */}
      <section className="space-y-2">
        <div className="flex items-center gap-1">
          {WINDOWS.map((label) => (
            <button
              key={label}
              type="button"
              onClick={() => setWin(label)}
              aria-pressed={win === label}
              className={`rounded border px-2 py-0.5 font-mono text-[9px] font-semibold uppercase tracking-[0.08em] transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
                win === label
                  ? "border-primary/60 bg-primary/[0.10] text-foreground"
                  : "border-border bg-secondary/50 text-muted-foreground hover:bg-secondary hover:text-foreground"
              }`}
            >
              {label.toUpperCase()}
            </button>
          ))}
          {w?.computedTs ? (
            <span className="num ml-2 text-[9px] text-muted-foreground/50">
              computed {formatTimeAgo(w.computedTs * 1000, { minUnit: "m", invalid: "" })}
            </span>
          ) : null}
        </div>

        {w ? (
          <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3 lg:grid-cols-6">
            <Stat label="Sales" value={formatCount(w.saleCount) ?? EM_DASH} />
            <Stat
              label="Volume"
              value={
                formatNativeAmount(w.volumeNative) != null
                  ? `${formatNativeAmount(w.volumeNative)} ${NATIVE_SYMBOL}`
                  : EM_DASH
              }
            />
            <Stat
              label="Buyers"
              value={formatCount(w.uniqueBuyers) ?? EM_DASH}
              sub="distinct wallets — the hardest number to fake"
            />
            <Stat label="Sellers" value={formatCount(w.uniqueSellers) ?? EM_DASH} />
            <Stat
              label="Median"
              value={
                formatNativeAmount(w.medianNative) != null
                  ? `${formatNativeAmount(w.medianNative)} ${NATIVE_SYMBOL}`
                  : EM_DASH
              }
            />
            {floor ? (
              <Stat
                label="Floor"
                value={`${formatNativeAmount(floor.value) ?? EM_DASH} ${NATIVE_SYMBOL}`}
                sub={floorSourceMeta(floor.source).title}
                hollow={floorSourceMeta(floor.source).glyph === "hollow"}
              />
            ) : (
              <Stat label="Floor" value={EM_DASH} sub="no floor without a source" />
            )}
          </div>
        ) : (
          <p className="text-[11px] text-muted-foreground">No stats computed for this window yet.</p>
        )}

        {w && (w.top10Share != null || w.holders != null) ? (
          <p className="num text-[10px] text-muted-foreground/60">
            {w.holders != null ? `${formatCount(w.holders)} holders in window` : ""}
            {w.holders != null && w.top10Share != null ? " · " : ""}
            {w.top10Share != null ? `top 10 wallets hold ${formatShare(w.top10Share) ?? EM_DASH}` : ""}
          </p>
        ) : null}
      </section>

      {/* ── Wash context — descriptions, never verdicts ── */}
      {wash && wash.score >= WASH_SCORE_THRESHOLD && (
        <section className="space-y-1 rounded border border-heat/40 bg-heat/[0.05] p-3">
          <p className="font-mono text-[9px] font-semibold uppercase tracking-[0.1em] text-heat">
            Wash signals · score {wash.score.toFixed(2)}
          </p>
          <ul className="space-y-0.5">
            {(wash.reasons.length > 0 ? wash.reasons : ["flagged"]).map((r) => (
              <li key={r} className="text-[11px] leading-relaxed text-foreground/85">
                {washReasonExplanation(r)}
              </li>
            ))}
          </ul>
          <p className="text-[10px] leading-relaxed text-muted-foreground">
            A description of trading patterns our detectors saw in this window — not a verdict about
            the collection or anyone trading it.
          </p>
        </section>
      )}

      {/* ── Venue split — the unattributed slice is the honesty story ── */}
      {venues.length > 0 && (
        <section className="space-y-1">
          <p className="font-mono text-[9px] font-semibold uppercase tracking-[0.1em] text-muted-foreground/60">
            Venues · lifetime
          </p>
          <div className="flex flex-wrap gap-1.5">
            {venues.map((v) => (
              <span
                key={v.label}
                title={v.unattributed ? UNATTRIBUTED_EXPLAINER : `${v.count.toLocaleString()} sales via ${v.label}`}
                className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 font-mono text-[9px] font-semibold uppercase tracking-[0.06em] ${
                  v.unattributed
                    ? "border-border/50 bg-muted/20 text-muted-foreground/60"
                    : "border-border/80 bg-muted/40 text-muted-foreground"
                }`}
              >
                {v.label}
                <span className="num font-medium text-muted-foreground/70">
                  {v.count.toLocaleString()} · {formatShare(v.share) ?? EM_DASH}
                </span>
              </span>
            ))}
          </div>
        </section>
      )}

      {/* ── The art surfaces (owner ruling 2026-08-26): top-sales fan +
          paged token gallery. Both self-hide if their endpoint is absent. ── */}
      <TopSalesFan contract={contract} />
      <TokenGallery contract={contract} />

      {/* ── Sales tape — every row has a receipt ── */}
      <section id="sales-tape" className="space-y-1.5">
        <div className="flex items-baseline justify-between">
          <p className="font-mono text-[9px] font-semibold uppercase tracking-[0.1em] text-muted-foreground/60">
            Sales tape · newest first
          </p>
          <p className="num text-[9px] text-muted-foreground/50">every row links its transaction</p>
        </div>

        {tapeState === "loading" && <p className="text-[11px] text-muted-foreground">Loading sales…</p>}
        {tapeState === "error" && (
          <p className="text-[11px] text-muted-foreground">
            The tape could not be loaded right now — the sales are indexed; try again shortly.
          </p>
        )}
        {tapeState === "ready" && rows.length === 0 && (
          <p className="text-[11px] text-muted-foreground">No sales on the tape for this collection.</p>
        )}

        {rows.length > 0 && (
          <div className="overflow-x-auto rounded border border-border bg-card">
            <table className="screener-table w-full text-[length:var(--table-fs)]">
              <thead>
                <tr className="border-b border-border">
                  <Th>When</Th>
                  <Th>Token</Th>
                  <Th right>Price</Th>
                  <Th>Buyer</Th>
                  <Th>Seller</Th>
                  <Th>Venue</Th>
                  <Th right>Receipt</Th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {rows.map((s) => (
                  <tr key={`${s.txHash}:${s.logIndex}:${s.fillIndex ?? 0}`} className="h-[var(--row-h)]">
                    <td className="num whitespace-nowrap px-2 text-muted-foreground">
                      {formatTimeAgo(s.ts * 1000, { minUnit: "s", invalid: EM_DASH })}
                    </td>
                    <td className="num whitespace-nowrap px-2 text-foreground/90">
                      <span className="inline-flex items-center gap-1.5">
                        <TapeThumb url={displayImageUrl(s.image)} />
                        <span>
                          {s.tokenId ? `#${s.tokenId.length > 12 ? s.tokenId.slice(0, 10) + "…" : s.tokenId}` : EM_DASH}
                          {s.amount != null && Number(s.amount) > 1 ? (
                            <span className="text-muted-foreground/60"> ×{s.amount}</span>
                          ) : null}
                        </span>
                      </span>
                    </td>
                    <td className="num whitespace-nowrap px-2 text-right text-foreground">
                      {formatNativeAmount(s.priceNative) != null
                        ? `${formatNativeAmount(s.priceNative)} ${NATIVE_SYMBOL}`
                        : EM_DASH}
                    </td>
                    <td className="num whitespace-nowrap px-2">
                      <AddrLink a={s.buyer} />
                    </td>
                    <td className="num whitespace-nowrap px-2">
                      <AddrLink a={s.seller} />
                    </td>
                    <td className="whitespace-nowrap px-2 font-mono text-[9px] uppercase tracking-[0.06em] text-muted-foreground">
                      {s.venue && s.venue !== "unknown" ? s.venue : <span className="text-muted-foreground/50">unattributed</span>}
                    </td>
                    <td className="num whitespace-nowrap px-2 text-right">
                      <Link
                        href={`/explorer/tx/${s.txHash}`}
                        className="text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                        title="The transaction behind this sale"
                      >
                        tx ↗
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {dropped > 0 && (
          <p className="num text-[9px] text-muted-foreground/50">
            {dropped} malformed row{dropped === 1 ? "" : "s"} dropped by the defensive parse — counted, not hidden.
          </p>
        )}

        {cursor && tapeState === "ready" && (
          <button
            type="button"
            onClick={loadMore}
            disabled={loadingMore}
            className="inline-flex h-8 items-center rounded border border-border bg-secondary/50 px-3 text-[12px] font-medium text-foreground transition-colors duration-150 hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-60"
          >
            {loadingMore ? "Loading…" : "Load older sales"}
          </button>
        )}
      </section>

      {/* NFT alerts — the shared dialog, prefilled with this collection.
          poolName stays null: these kinds never touch the pair picker. */}
      <CreateAlertDialog
        open={alertOpen}
        onClose={() => setAlertOpen(false)}
        poolName={null}
        initialKind="nft-floor"
        initialNftContract={detail.contract}
        initialNftName={detail.name ?? undefined}
      />
    </div>
  );
}

/** Header cover — image or nothing; a missing cover claims no space. */
function CoverThumb({ url, name }: { url: string | null; name: string }) {
  const [err, setErr] = useState(false);
  if (!url || err) return null;
  // Plain <img>: external gateway hosts, lazy, no referrer leaked. The
  // disable must sit on the ELEMENT line, not above `return (` — one line
  // off and it suppresses nothing while reporting itself unused.
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={url}
      alt={name}
      width={28}
      height={28}
      loading="lazy"
      referrerPolicy="no-referrer"
      className="h-7 w-7 shrink-0 rounded object-cover"
      onError={() => setErr(true)}
    />
  );
}

/** Tape row thumbnail — image or nothing; the numbers never wait on it. */
function TapeThumb({ url }: { url: string | null }) {
  const [err, setErr] = useState(false);
  if (!url || err) return null;
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={url}
      alt=""
      width={20}
      height={20}
      loading="lazy"
      referrerPolicy="no-referrer"
      className="h-5 w-5 shrink-0 rounded object-cover"
      onError={() => setErr(true)}
    />
  );
}

function Stat({ label, value, sub, hollow }: { label: string; value: string; sub?: string; hollow?: boolean }) {
  return (
    <div className="rounded border border-border bg-card px-2.5 py-1.5" title={sub}>
      <div className="truncate font-mono text-[7px] font-medium uppercase leading-none tracking-[0.1em] text-muted-foreground/60">
        {label}
        {hollow ? " ◦" : ""}
      </div>
      <div className="num mt-0.5 truncate text-sm font-bold leading-tight text-foreground">{value}</div>
    </div>
  );
}

function Th({ children, right }: { children: React.ReactNode; right?: boolean }) {
  return (
    <th
      className={`terminal-title h-8 whitespace-nowrap px-2 align-middle font-medium ${right ? "text-right" : "text-left"}`}
    >
      {children}
    </th>
  );
}

function AddrLink({ a }: { a: string | null | undefined }) {
  const short = shortAddr(a);
  if (!a || !short) return <span className="text-muted-foreground/50">{EM_DASH}</span>;
  return (
    <Link href={`/explorer/address/${a}`} className="text-muted-foreground hover:text-foreground" title={a}>
      {short}
    </Link>
  );
}

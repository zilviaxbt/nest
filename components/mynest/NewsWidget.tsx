"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronLeft, ChevronRight, ExternalLink, Newspaper, X } from "lucide-react";
import { formatTimeAgo } from "@/lib/format";
import { cn } from "@/lib/utils";
import { WidgetDataAge } from "./WidgetDataAge";
import { WidgetGrip } from "./WidgetFrame";

interface NewsItem {
  id: string;
  title: string;
  url: string;
  source: string;
  category: string;
  type: "news" | "tweet";
  publishedAt: string | null;
  /** Optional preview-card fields — older cached payloads omit them. */
  summary?: string | null;
  image?: string | null;
}

const ROTATE_MS = 6000;
const REFRESH_MS = 5 * 60_000;
/** Two missed 5m refreshes (plus slack) read as stale. */
const NEWS_FRESH_BUDGET_MS = 12 * 60_000;

/** Epoch ms of the last successful /api/news payload (module stamp — the
 * widget's data-age tick reads it via getter; docs/AURORA.md → trust chrome). */
let newsLastFetchMs: number | null = null;

export function getNewsLastFetch(): number | null {
  return newsLastFetchMs;
}

/** Per-category chip tint on the non-semantic chart ramp (tokens-only law —
 * categories are identity, not direction, so the series palette is the
 * sanctioned source; themes re-tint them automatically). */
function categoryClass(category: string): string {
  switch (category) {
    case "Crypto":
      return "bg-primary/10 text-primary border-primary/25";
    case "Web3":
      return "bg-chart-4/10 text-chart-4 border-chart-4/25";
    case "DeFi":
      return "bg-chart-2/10 text-chart-2 border-chart-2/25";
    case "Bitcoin":
      return "bg-chart-5/10 text-chart-5 border-chart-5/25";
    case "X":
      return "bg-chart-3/10 text-chart-3 border-chart-3/25";
    default:
      return "bg-muted/50 text-muted-foreground border-border/60";
  }
}

export function NewsWidget() {
  const [items, setItems] = useState<NewsItem[]>([]);
  const [idx, setIdx] = useState(0);
  const [paused, setPaused] = useState(false);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  /** Preview card (owner rulings 2026-08-26): hovering the headline floats
   * the story's preview under the strip; a click PINS it (the touch path);
   * the external tab is always its own deliberate click. Portaled to body —
   * the grid cell's transform would trap a fixed card (the wash-popover
   * lesson). */
  const [preview, setPreview] = useState<NewsItem | null>(null);
  const [pinned, setPinned] = useState(false);
  const [previewImgOk, setPreviewImgOk] = useState(true);
  const [cardPos, setCardPos] = useState<{ top: number; left: number; width: number } | null>(null);
  const stripRef = useRef<HTMLElement | null>(null);
  const showTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  /**
   * Phones lay the app out under `html { zoom: 1.15 }` (globals.css, mobile
   * legibility). window.innerWidth reports UNZOOMED pixels while a fixed card
   * paints in the zoomed space, so a JS-computed width lands ~15% wider than it
   * measured and runs off the right edge — owner bug report 2026-08-26. Below
   * md the card is pinned to both edges in CSS instead and the browser does the
   * clamping in whatever coordinate space it is actually using.
   */
  const [isPhone, setIsPhone] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia("(max-width: 767px)");
    const sync = () => setIsPhone(mq.matches);
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);

  const placeCard = useCallback(() => {
    const rect = stripRef.current?.getBoundingClientRect();
    if (!rect) return;
    const width = Math.min(480, window.innerWidth - 24);
    const left = Math.min(Math.max(rect.left, 12), window.innerWidth - width - 12);
    setCardPos({ top: rect.bottom + 6, left, width });
  }, []);

  const openPreview = useCallback(
    (item: NewsItem, pin: boolean) => {
      if (hideTimer.current) clearTimeout(hideTimer.current);
      setPreviewImgOk(true);
      placeCard();
      setPreview(item);
      setPinned((p) => pin || p);
    },
    [placeCard],
  );

  const scheduleShow = (item: NewsItem) => {
    if (hideTimer.current) clearTimeout(hideTimer.current);
    if (showTimer.current) clearTimeout(showTimer.current);
    // Hover intent: a pointer crossing the strip must not flash the card.
    showTimer.current = setTimeout(() => openPreview(item, false), 150);
  };

  const scheduleHide = () => {
    if (showTimer.current) clearTimeout(showTimer.current);
    if (pinned) return;
    if (hideTimer.current) clearTimeout(hideTimer.current);
    // Grace window long enough to travel from headline into the card.
    hideTimer.current = setTimeout(() => setPreview(null), 250);
  };

  const closePreview = useCallback(() => {
    if (showTimer.current) clearTimeout(showTimer.current);
    if (hideTimer.current) clearTimeout(hideTimer.current);
    setPreview(null);
    setPinned(false);
  }, []);

  // A pinned card behaves like a popover: Escape closes, scroll closes (the
  // anchor moved), and so does any click outside it.
  useEffect(() => {
    if (!preview) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closePreview();
    };
    const onScroll = () => closePreview();
    window.addEventListener("keydown", onKey);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onScroll);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onScroll);
    };
  }, [preview, closePreview]);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/news?limit=40");
      if (!res.ok) {
        setFailed(true);
        return;
      }
      const data = (await res.json()) as unknown;
      if (Array.isArray(data)) {
        newsLastFetchMs = Date.now();
        setItems(data as NewsItem[]);
        setFailed(data.length === 0);
      }
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    // One read at a time: a tick that lands while the last one is still out
    // is skipped rather than stacked on a slow backend.
    let inFlight = false;
    const tick = () => {
      if (inFlight) return;
      inFlight = true;
      void load().finally(() => {
        inFlight = false;
      });
    };
    tick();
    const id = setInterval(tick, REFRESH_MS);
    return () => clearInterval(id);
  }, [load]);

  useEffect(() => {
    if (paused || preview != null || items.length <= 1) return;
    const id = setInterval(() => setIdx((i) => (i + 1) % items.length), ROTATE_MS);
    return () => clearInterval(id);
  }, [paused, preview, items.length]);

  const go = useCallback(
    (dir: number) =>
      setIdx((i) => {
        const n = items.length;
        return n ? (i + dir + n) % n : 0;
      }),
    [items.length]
  );

  const current = items.length ? items[idx % items.length] : null;

  return (
    <section
      ref={stripRef}
      className="flex h-full w-full items-center gap-3 overflow-hidden rounded-lg border border-border bg-card/75 px-3 sm:px-4"
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
    >
      {/* Widget chrome: grip (arrange mode only) + mono title + data-age tick.
          The strip IS this widget's title bar — it keeps its one-row frame. */}
      <div className="flex shrink-0 items-center gap-2 pr-3">
        <WidgetGrip />
        <Newspaper className="h-4 w-4 text-primary" />
        <span className="terminal-title hidden sm:inline">News</span>
        <WidgetDataAge
          getLastUpdated={getNewsLastFetch}
          budgetMs={NEWS_FRESH_BUDGET_MS}
          label="news feed"
        />
      </div>

      <div className="h-6 w-px shrink-0 bg-border/60" />

      {/* Flipping headline */}
      <div className="min-w-0 flex-1">
        {loading ? (
          <div className="flex items-center gap-2">
            <span className="skeleton h-4 w-16 rounded" />
            <span className="skeleton h-4 w-2/3 rounded" />
          </div>
        ) : current ? (
          <button
            key={current.id + idx}
            type="button"
            onClick={() => openPreview(current, true)}
            onMouseEnter={() => scheduleShow(current)}
            onMouseLeave={scheduleHide}
            onFocus={() => openPreview(current, false)}
            className="rgl-no-drag animate-news-in group flex w-full min-w-0 items-center gap-2.5 rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
            title={current.title}
          >
            <span
              className={cn(
                "shrink-0 rounded-full border px-2 py-0.5 text-[9px] font-bold uppercase tracking-wide",
                categoryClass(current.category)
              )}
            >
              {current.type === "tweet" ? "𝕏" : current.category}
            </span>
            <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-foreground/90 transition-colors group-hover:text-primary">
              {current.title}
            </span>
            <span className="hidden shrink-0 items-center gap-1.5 text-[10px] text-muted-foreground/60 tabular-nums md:flex">
              <span className="max-w-[110px] truncate">{current.source}</span>
              {current.publishedAt && (
                <>
                  <span className="text-muted-foreground/30">·</span>
                  <span>
                    {formatTimeAgo(current.publishedAt, {
                      minUnit: "m",
                      nowLabel: "now",
                      invalid: "",
                    })}
                  </span>
                </>
              )}
              <ExternalLink className="h-3 w-3 opacity-0 transition-opacity group-hover:opacity-100" />
            </span>
          </button>
        ) : (
          <span className="text-[12px] text-muted-foreground/60">
            {failed ? "News feed unavailable right now." : "No headlines yet."}
          </span>
        )}
      </div>

      {/* Controls */}
      <div className="flex shrink-0 items-center gap-0.5">
        {items.length > 1 && (
          <span className="mr-1 hidden text-[10px] tabular-nums text-muted-foreground/50 sm:inline">
            {(idx % items.length) + 1}/{items.length}
          </span>
        )}
        <button
          type="button"
          onClick={() => go(-1)}
          disabled={items.length <= 1}
          className="rgl-no-drag rounded-md p-1.5 text-muted-foreground/70 transition-colors hover:bg-muted hover:text-foreground disabled:opacity-30"
          aria-label="Previous headline"
        >
          <ChevronLeft className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          onClick={() => go(1)}
          disabled={items.length <= 1}
          className="rgl-no-drag rounded-md p-1.5 text-muted-foreground/70 transition-colors hover:bg-muted hover:text-foreground disabled:opacity-30"
          aria-label="Next headline"
        >
          <ChevronRight className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* Preview card — floats under the strip on hover, pins on click/tap;
          the external tab is always its own deliberate click. Portaled to
          body: the grid cell's transform would trap a fixed element. */}
      {preview && cardPos
        ? createPortal(
            <>
              {pinned ? (
                <div aria-hidden className="fixed inset-0 z-[75]" onClick={closePreview} />
              ) : null}
              <div
                role="dialog"
                aria-label={`Preview: ${preview.title}`}
                className="l2-cast fixed z-[80] flex max-md:left-3 max-md:right-3 flex-col gap-2.5 rounded-lg border border-border bg-popover p-3.5"
                // Phones take their left/right from the classes above; only the
                // vertical placement needs measuring. Desktop keeps the measured
                // box so the card lines up with the strip it belongs to.
                style={
                  isPhone
                    ? { top: cardPos.top }
                    : { top: cardPos.top, left: cardPos.left, width: cardPos.width }
                }
                onMouseEnter={() => {
                  if (hideTimer.current) clearTimeout(hideTimer.current);
                }}
                onMouseLeave={scheduleHide}
              >
                <div className="flex flex-wrap items-center gap-2 pr-6 text-[10px] text-muted-foreground">
                  <span
                    className={cn(
                      "shrink-0 rounded-full border px-2 py-0.5 text-[9px] font-bold uppercase tracking-wide",
                      categoryClass(preview.category)
                    )}
                  >
                    {preview.type === "tweet" ? "𝕏 Post" : `News · ${preview.category}`}
                  </span>
                  <span className="truncate">{preview.source}</span>
                  {preview.publishedAt ? (
                    <>
                      <span aria-hidden className="text-muted-foreground/30">·</span>
                      <span className="tabular-nums">
                        {formatTimeAgo(preview.publishedAt, { minUnit: "m", nowLabel: "now", invalid: "" })}
                      </span>
                    </>
                  ) : null}
                  <button
                    type="button"
                    onClick={closePreview}
                    aria-label="Close preview"
                    className="absolute right-2.5 top-2.5 rounded p-0.5 text-muted-foreground/70 transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
                <p className="text-[15px] font-semibold leading-snug text-foreground">
                  {preview.title}
                </p>
                {preview.image && previewImgOk ? (
                  // Plain <img>: feed hosts are arbitrary, next/image's
                  // allowlist is not for them; a dead link collapses away.
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    src={preview.image}
                    alt=""
                    className="max-h-48 w-full rounded border border-border/60 object-cover"
                    onError={() => setPreviewImgOk(false)}
                  />
                ) : null}
                {preview.summary ? (
                  <p className="text-[12.5px] leading-relaxed text-muted-foreground">
                    {preview.summary}
                  </p>
                ) : (
                  <p className="text-[12px] italic text-muted-foreground/60">
                    No preview text from this source — the full{" "}
                    {preview.type === "tweet" ? "post" : "article"} is one click away.
                  </p>
                )}
                <div className="flex items-center justify-end pt-0.5">
                  <a
                    href={preview.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex h-8 items-center gap-1.5 rounded border border-btn/50 bg-transparent px-3 text-[12px] font-semibold text-btn-ink transition-colors duration-150 hover:border-primary hover:bg-primary/10 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                  >
                    {preview.type === "tweet" ? "Open on X" : "Open full article"}
                    <ExternalLink className="h-3 w-3" />
                  </a>
                </div>
              </div>
            </>,
            document.body,
          )
        : null}
    </section>
  );
}

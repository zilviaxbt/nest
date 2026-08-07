"use client";

import { useCallback, useEffect, useState } from "react";
import { ChevronLeft, ChevronRight, ExternalLink, Newspaper } from "lucide-react";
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
    load();
    const id = setInterval(load, REFRESH_MS);
    return () => clearInterval(id);
  }, [load]);

  useEffect(() => {
    if (paused || items.length <= 1) return;
    const id = setInterval(() => setIdx((i) => (i + 1) % items.length), ROTATE_MS);
    return () => clearInterval(id);
  }, [paused, items.length]);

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
      className="flex h-full w-full items-center gap-3 overflow-hidden rounded-lg border border-border bg-card/72 px-3 sm:px-4"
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
          <a
            key={current.id + idx}
            href={current.url}
            target="_blank"
            rel="noopener noreferrer"
            className="rgl-no-drag animate-news-in group flex min-w-0 items-center gap-2.5"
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
          </a>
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
    </section>
  );
}

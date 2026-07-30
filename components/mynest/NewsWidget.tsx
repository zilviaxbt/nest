"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, ExternalLink, Newspaper } from "lucide-react";
import { cn } from "@/lib/utils";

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

/** Per-category chip tint. Falls back to a neutral style for unknowns. */
function categoryClass(category: string): string {
  switch (category) {
    case "Crypto":
      return "bg-primary/10 text-primary border-primary/25";
    case "Web3":
      return "bg-purple-500/10 text-purple-300 border-purple-500/25";
    case "DeFi":
      return "bg-emerald-500/10 text-emerald-300 border-emerald-500/25";
    case "Bitcoin":
      return "bg-orange-500/10 text-orange-300 border-orange-500/25";
    case "X":
      return "bg-sky-500/10 text-sky-300 border-sky-500/25";
    default:
      return "bg-muted/50 text-muted-foreground border-border/60";
  }
}

function timeAgo(iso: string | null): string {
  if (!iso) return "";
  const diff = Date.now() - new Date(iso).getTime();
  if (diff < 0) return "now";
  const m = Math.floor(diff / 60_000);
  if (m < 1) return "now";
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  return `${d}d ago`;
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
      className="flex h-full w-full items-center gap-3 overflow-hidden rounded-[26px] border border-border/70 bg-card px-3 shadow-xl sm:px-4"
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
    >
      {/* Live label */}
      <div className="flex shrink-0 items-center gap-2 pr-3">
        <span className="relative flex h-2 w-2">
          <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-primary/70" />
          <span className="relative inline-flex h-2 w-2 rounded-full bg-primary" />
        </span>
        <Newspaper className="h-4 w-4 text-primary" />
        <span className="hidden text-[11px] font-bold uppercase tracking-wider text-foreground sm:inline">
          News
        </span>
      </div>

      <div className="h-6 w-px shrink-0 bg-border/60" />

      {/* Flipping headline */}
      <div className="min-w-0 flex-1">
        {loading ? (
          <div className="flex items-center gap-2">
            <span className="h-4 w-16 animate-pulse rounded bg-muted/60" />
            <span className="h-4 w-2/3 animate-pulse rounded bg-muted/40" />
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
                  <span>{timeAgo(current.publishedAt)}</span>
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

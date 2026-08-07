"use client";

import { useEffect, useRef, useState } from "react";
import type { FeedRow } from "@/components/landing/deck-data";

/** Server and initial client render agree on this count (hydration-safe);
 * after mount the panel measures itself and fills its real height. */
const MIN_VISIBLE = 6;
const MAX_VISIBLE = 12;
const TICK_MS = 2500;

/**
 * Slot position encodes recency once rows start cycling, so ages belong to
 * the slot, not the row. The first six match the server-rendered initial
 * ages exactly; the rest exist for taller viewports.
 */
const SLOT_AGES = [
  "2s", "5s", "9s", "12s", "15s", "21s",
  "24s", "28s", "33s", "37s", "42s", "48s",
] as const;

type Keyed = { row: FeedRow; key: number };

/**
 * The one client island on the landing page. Server and client both render
 * rows 0–5, so hydration never mismatches; after mount a ResizeObserver
 * grows the slot count to fill the panel's height (older rows appended at
 * the bottom), and the timer cycles new rows in at the top. Cycling pauses
 * while the parent panel link is hovered/focused and stops whenever the
 * user prefers reduced motion (tracked live, not mount-only).
 */
export function LiveFeedPanel({ rows }: { rows: FeedRow[] }) {
  const [visible, setVisible] = useState<Keyed[]>(() =>
    rows.slice(0, MIN_VISIBLE).map((row, i) => ({ row, key: i })),
  );
  const [reduced, setReduced] = useState(false);
  const [paused, setPaused] = useState(false);
  const nextRef = useRef(MIN_VISIBLE);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const mql = window.matchMedia("(prefers-reduced-motion: reduce)");
    const onChange = () => setReduced(mql.matches);
    onChange();
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, []);

  // Fill the available height. Growth appends OLDER rows at the bottom so
  // the newest-first story and the slot ages stay coherent; shrink drops
  // the tail. Capacity math, learned the hard way:
  //  - rows are fractionally tall — use rect height, not offsetHeight
  //    (which rounds up and undercounts tall panels);
  //  - the last row has no border-b, so N rows span N·rowH − 1, and a row
  //    may give up a few px of its own bottom padding at the clip edge
  //    (rows carry 7px under their text) — the 6px tolerance turns
  //    "misses by 0.2px" into a filled panel without ever clipping text;
  //  - rows may run into the bottom padding before the clip, so only the
  //    top padding is reserved;
  //  - a late webfont swap changes row height without resizing the
  //    container, so re-fit on fonts.ready too (no ResizeObserver event).
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const fit = () => {
      const rowEl = el.querySelector<HTMLElement>(":scope > div");
      const rowH = rowEl?.getBoundingClientRect().height || 30;
      const padTop = parseFloat(getComputedStyle(el).paddingTop) || 0;
      const usable = el.clientHeight - padTop;
      const count = Math.min(
        MAX_VISIBLE,
        Math.max(MIN_VISIBLE, Math.floor((usable + 6) / rowH)),
      );
      setVisible((prev) => {
        if (prev.length === count) return prev;
        if (prev.length > count) return prev.slice(0, count);
        const grown = [...prev];
        while (grown.length < count) {
          const key = nextRef.current++;
          grown.push({ row: rows[key % rows.length]!, key });
        }
        return grown;
      });
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    document.fonts?.ready.then(fit).catch(() => {});
    return () => ro.disconnect();
  }, [rows]);

  useEffect(() => {
    const anchor = rootRef.current?.closest("a");
    if (!anchor) return;
    const pause = () => setPaused(true);
    const resume = () => setPaused(false);
    anchor.addEventListener("mouseenter", pause);
    anchor.addEventListener("mouseleave", resume);
    anchor.addEventListener("focusin", pause);
    anchor.addEventListener("focusout", resume);
    return () => {
      anchor.removeEventListener("mouseenter", pause);
      anchor.removeEventListener("mouseleave", resume);
      anchor.removeEventListener("focusin", pause);
      anchor.removeEventListener("focusout", resume);
    };
  }, []);

  useEffect(() => {
    if (reduced || paused) return;
    const id = window.setInterval(() => {
      if (document.hidden) return;
      const key = nextRef.current++;
      const row = rows[key % rows.length]!;
      setVisible((prev) => [{ row, key }, ...prev].slice(0, prev.length));
    }, TICK_MS);
    return () => window.clearInterval(id);
  }, [reduced, paused, rows]);

  return (
    <>
      <p className="sr-only">
        Live feed of swaps, listings and whale moves — open Social to watch.
      </p>
      <div ref={rootRef} aria-hidden className="flex-1 overflow-hidden px-1.5 py-1">
        {visible.map(({ row, key }, slot) => (
          <div
            key={key}
            className="flex items-baseline gap-2 border-b border-border/50 px-1 py-[7px] font-mono text-[11px] last:border-0 motion-safe:animate-[landing-fade-up_0.4s_ease-out]"
          >
            <span className={`w-11 shrink-0 uppercase ${row.tagClass}`}>
              {row.tag}
            </span>
            <span className="min-w-0 flex-1 truncate text-foreground/75">
              {row.body}
            </span>
            <span className="shrink-0 text-muted-foreground">
              {SLOT_AGES[slot]}
            </span>
          </div>
        ))}
      </div>
    </>
  );
}

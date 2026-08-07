"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronDown } from "lucide-react";
import { tokenDisplayName } from "@/lib/utils";
import { useTokenImages } from "@/lib/token-image-cache";
import type { Pool } from "@/lib/types";

export interface WidgetTokenOption {
  assetId: string;
  symbol: string;
  name: string;
  image?: string | null;
}

/** Derive a unique, pool-ranked token list from the shared pools data. */
export function tokensFromPools(pools: Pool[]): WidgetTokenOption[] {
  const map = new Map<string, WidgetTokenOption>();
  for (const p of pools) {
    const sides = [
      { id: p.token0_asset_id, sym: tokenDisplayName(p.token0), img: p.token0_image },
      { id: p.token1_asset_id, sym: tokenDisplayName(p.token1), img: p.token1_image },
    ];
    for (const s of sides) {
      if (!s.id) continue;
      const key = s.id.toLowerCase();
      if (map.has(key)) continue;
      map.set(key, { assetId: s.id, symbol: s.sym, name: s.sym, image: s.img ?? null });
    }
  }
  return [...map.values()];
}

const MENU_WIDTH = 288; // w-72
const MENU_MAX_HEIGHT = 320;
const VIEWPORT_PAD = 8;

type MenuPos = { top: number; left: number; maxHeight: number };

/**
 * Compact token selector for chart widgets. Dropdown is portaled to `document.body`
 * so it isn't clipped by multi-chart cells (`overflow: hidden`).
 */
export function WidgetTokenPicker({
  pools,
  value,
  currentSymbol,
  currentImage,
  onSelect,
  compact = false,
}: {
  pools: Pool[];
  value: string;
  currentSymbol: string;
  currentImage?: string | null;
  onSelect: (token: WidgetTokenOption) => void;
  /** Slim trigger that fits the h-7 WidgetFrame title bar. */
  compact?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [pos, setPos] = useState<MenuPos | null>(null);
  const [mounted, setMounted] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => setMounted(true), []);

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    // Prefer aligning to the trigger's right edge; flip if it would overflow left.
    let left = rect.right - MENU_WIDTH;
    if (left < VIEWPORT_PAD) left = Math.min(rect.left, vw - MENU_WIDTH - VIEWPORT_PAD);
    left = Math.max(VIEWPORT_PAD, Math.min(left, vw - MENU_WIDTH - VIEWPORT_PAD));

    const spaceBelow = vh - rect.bottom - VIEWPORT_PAD;
    const spaceAbove = rect.top - VIEWPORT_PAD;
    const placeBelow = spaceBelow >= Math.min(MENU_MAX_HEIGHT, 200) || spaceBelow >= spaceAbove;
    const maxHeight = Math.min(MENU_MAX_HEIGHT, placeBelow ? spaceBelow : spaceAbove);
    const top = placeBelow
      ? rect.bottom + 8
      : Math.max(VIEWPORT_PAD, rect.top - 8 - maxHeight);

    setPos({ top, left, maxHeight: Math.max(160, maxHeight) });
  }, []);

  useLayoutEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    updatePosition();
    const onReposition = () => updatePosition();
    window.addEventListener("resize", onReposition);
    // Capture scroll from any nested overflow container.
    window.addEventListener("scroll", onReposition, true);
    return () => {
      window.removeEventListener("resize", onReposition);
      window.removeEventListener("scroll", onReposition, true);
    };
  }, [open, updatePosition]);

  useEffect(() => {
    if (!open) return;
    const handler = (e: MouseEvent) => {
      const t = e.target as Node;
      if (triggerRef.current?.contains(t) || menuRef.current?.contains(t)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", handler);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", handler);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const tokens = useMemo(() => tokensFromPools(pools), [pools]);
  const missingImageIds = useMemo(
    () => tokens.filter((t) => !t.image).map((t) => t.assetId),
    [tokens]
  );
  const images = useTokenImages(missingImageIds);

  const filtered = useMemo(() => {
    const s = search.trim().toLowerCase();
    if (!s) return tokens;
    return tokens.filter(
      (t) => t.symbol.toLowerCase().includes(s) || t.assetId.toLowerCase().includes(s)
    );
  }, [tokens, search]);

  const imageFor = (t: WidgetTokenOption): string | null =>
    t.image ?? images[t.assetId]?.image ?? null;

  const menu =
    open && mounted && pos
      ? createPortal(
          // L2 popover grammar: SOLID bg-popover, 1px hairline; dark themes
          // get no shadow (light comes from lightness — l2-cast resolves to
          // none), light themes cast their sanctioned --shadow-color. Enter
          // per the motion table (120ms nest-out, opacity-only under reduce).
          <div
            ref={menuRef}
            role="listbox"
            className="l2-cast animate-dropdown-in fixed z-[200] w-72 overflow-hidden rounded border border-border bg-popover"
            style={{ top: pos.top, left: pos.left, maxHeight: pos.maxHeight }}
          >
            <div className="border-b border-border/40 p-2.5">
              <input
                type="text"
                placeholder="Search name or paste address"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className="w-full rounded border border-border bg-input px-3 py-2 text-xs placeholder:text-muted-foreground focus:border-primary/60 focus:outline-none focus:ring-1 focus:ring-primary/30"
                autoFocus
              />
            </div>
            <div
              className="overflow-y-auto py-1"
              style={{ maxHeight: Math.max(120, pos.maxHeight - 56) }}
            >
              {filtered.length === 0 ? (
                <p className="px-4 py-4 text-center text-xs text-muted-foreground">No tokens found</p>
              ) : (
                filtered.slice(0, 60).map((t) => {
                  const img = imageFor(t);
                  const selected = t.assetId.toLowerCase() === value.toLowerCase();
                  return (
                    <button
                      key={t.assetId}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      onClick={() => {
                        onSelect(t);
                        setOpen(false);
                        setSearch("");
                      }}
                      className={`flex w-full items-center gap-2.5 px-3 py-2 text-left transition-colors duration-150 hover:bg-primary/[0.06] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50 ${
                        selected ? "bg-primary/[0.10]" : ""
                      }`}
                    >
                      {img ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img src={img} alt={t.symbol} width={26} height={26} className="rounded-full" />
                      ) : (
                        <span className="flex h-[26px] w-[26px] items-center justify-center rounded-full bg-muted text-[9px] font-bold text-muted-foreground">
                          {t.symbol.slice(0, 2)}
                        </span>
                      )}
                      <span className="truncate text-sm font-semibold text-foreground">{t.symbol}</span>
                    </button>
                  );
                })
              )}
            </div>
          </div>,
          document.body
        )
      : null;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen((o) => !o)}
        className={`rgl-no-drag flex items-center font-semibold text-foreground transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
          compact
            ? "gap-1.5 rounded-full border border-border bg-muted/40 py-0.5 pl-0.5 pr-2 text-[11px] hover:border-foreground/25 hover:bg-muted"
            : "gap-2 rounded-full border border-border bg-muted/40 py-1 pl-1 pr-2.5 text-sm hover:border-foreground/25 hover:bg-muted"
        }`}
        aria-haspopup="listbox"
        aria-expanded={open}
      >
        {currentImage ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={currentImage}
            alt={currentSymbol}
            width={compact ? 16 : 24}
            height={compact ? 16 : 24}
            className="rounded-full"
          />
        ) : (
          <span
            className={`flex items-center justify-center rounded-full bg-muted font-bold text-muted-foreground ${
              compact ? "h-4 w-4 text-[8px]" : "h-6 w-6 text-[9px]"
            }`}
          >
            {currentSymbol.slice(0, 2)}
          </span>
        )}
        <span className="max-w-[120px] truncate">{currentSymbol}</span>
        <ChevronDown className={compact ? "h-3 w-3 text-muted-foreground" : "h-4 w-4 text-muted-foreground"} />
      </button>
      {menu}
    </>
  );
}

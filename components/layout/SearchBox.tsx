"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { encodePoolNameForUrl, formatNumber, tokenDisplayName } from "@/lib/utils";
import { tokenAvatarHue, tokenAvatarLetter } from "@/lib/format";
import type { Pool, Token } from "@/lib/types";

type SearchToken = Token & {
  price_usd?: number | string | null;
  market_cap_usd?: number | string | null;
};

type SearchResponse = {
  tokens?: SearchToken[];
  pools?: Pool[];
};

function shortAddr(addr: string | null | undefined, head = 6, tail = 4): string {
  if (!addr) return "";
  if (addr.length <= head + tail + 3) return addr;
  return `${addr.slice(0, head)}…${addr.slice(-tail)}`;
}

function resolveName(token: SearchToken): { name: string; symbol: string } {
  const symbol =
    (token.asset_type && token.asset_type.length <= 20 ? token.asset_type : null) ||
    tokenDisplayName(token.asset_id);
  const name =
    (token.asset_collection &&
    !["token", "asset", "none", "null", ""].includes(token.asset_collection.toLowerCase())
      ? token.asset_collection
      : null) || symbol;
  return { name, symbol };
}

function tokenHref(token: SearchToken, pools: Pool[]): string {
  const id = (token.asset_id || token.asset_address || "").toLowerCase();
  if (id) {
    const match = pools.find(
      (p) =>
        (p.token0_asset_id ?? "").toLowerCase() === id ||
        (p.token1_asset_id ?? "").toLowerCase() === id
    );
    if (match?.pool_name) {
      return `/pair/${encodePoolNameForUrl(match.pool_name)}`;
    }
    return `/token/${encodeURIComponent(token.asset_id || token.asset_address || "")}`;
  }
  return "/search";
}

function TokenThumb({ name, image }: { name: string; image?: string | null }) {
  const [err, setErr] = useState(false);
  const letter = tokenAvatarLetter(name);
  const hue = tokenAvatarHue(name);

  if (image && !err) {
    return (
      // eslint-disable-next-line @next/next/no-img-element
      <img
        src={image}
        alt=""
        width={28}
        height={28}
        className="h-7 w-7 shrink-0 rounded-full object-cover bg-muted"
        onError={() => setErr(true)}
      />
    );
  }

  return (
    <span
      className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[11px] font-bold"
      style={{
        backgroundColor: `hsl(${hue} 25% 15%)`,
        color: `hsl(${hue} 50% 65%)`,
      }}
    >
      {letter}
    </span>
  );
}

/**
 * Header search with live token/pair suggestions. Matches name, symbol, or
 * contract address via `/api/search`. Enter with no selection opens the full
 * results page; clicking / keyboard-selecting a row navigates directly.
 */
export function SearchBox() {
  const router = useRouter();
  const listId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  const [q, setQ] = useState("");
  const [expanded, setExpanded] = useState(false);
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [tokens, setTokens] = useState<SearchToken[]>([]);
  const [pools, setPools] = useState<Pool[]>([]);
  const [activeIdx, setActiveIdx] = useState(-1);

  useEffect(() => {
    if (expanded) inputRef.current?.focus();
  }, [expanded]);

  useEffect(() => {
    const onPointerDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) {
        setOpen(false);
        setActiveIdx(-1);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, []);

  useEffect(() => {
    const trimmed = q.trim();
    abortRef.current?.abort();

    if (trimmed.length < 1) {
      setTokens([]);
      setPools([]);
      setLoading(false);
      setOpen(false);
      setActiveIdx(-1);
      return;
    }

    setLoading(true);
    setOpen(true);
    const controller = new AbortController();
    abortRef.current = controller;
    const timer = window.setTimeout(async () => {
      try {
        const res = await fetch(`/api/search?q=${encodeURIComponent(trimmed)}`, {
          signal: controller.signal,
        });
        if (!res.ok) throw new Error("search failed");
        const data = (await res.json()) as SearchResponse;
        if (controller.signal.aborted) return;
        setTokens(data.tokens ?? []);
        setPools(data.pools ?? []);
        setActiveIdx(-1);
      } catch (err) {
        if ((err as Error)?.name === "AbortError") return;
        setTokens([]);
        setPools([]);
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }, 220);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [q]);

  const goFullSearch = useCallback(() => {
    const trimmed = q.trim();
    if (!trimmed) return;
    setOpen(false);
    router.push(`/search?q=${encodeURIComponent(trimmed)}`);
  }, [q, router]);

  const flatItems = [
    ...tokens.map((t) => ({ kind: "token" as const, token: t })),
    ...pools.slice(0, 5).map((p) => ({ kind: "pool" as const, pool: p })),
  ];

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (!open && (e.key === "ArrowDown" || e.key === "ArrowUp") && q.trim()) {
      setOpen(true);
      return;
    }
    if (e.key === "Escape") {
      setOpen(false);
      setActiveIdx(-1);
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (!flatItems.length) return;
      setActiveIdx((i) => (i + 1) % flatItems.length);
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      if (!flatItems.length) return;
      setActiveIdx((i) => (i <= 0 ? flatItems.length - 1 : i - 1));
      return;
    }
    if (e.key === "Enter") {
      if (activeIdx >= 0 && activeIdx < flatItems.length) {
        e.preventDefault();
        const item = flatItems[activeIdx];
        setOpen(false);
        if (item.kind === "token") {
          router.push(tokenHref(item.token, pools));
        } else {
          router.push(`/pair/${encodePoolNameForUrl(item.pool.pool_name)}`);
        }
      }
    }
  };

  const showDropdown = open && q.trim().length > 0;
  const noResults = !loading && tokens.length === 0 && pools.length === 0;

  return (
    <div ref={rootRef} className="relative flex w-full items-center gap-1">
      <button
        type="button"
        className="md:hidden rounded p-1.5 text-muted-foreground hover:text-foreground"
        onClick={() => setExpanded((v) => !v)}
        aria-label="Search"
      >
        <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
          <circle cx="11" cy="11" r="8" />
          <path d="M21 21l-4.3-4.3" />
        </svg>
      </button>

      <form
        className={`${expanded ? "flex" : "hidden"} md:flex relative flex-1 items-center`}
        role="search"
        onSubmit={(e) => {
          e.preventDefault();
          if (activeIdx < 0) goFullSearch();
        }}
      >
        <svg
          className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-muted-foreground/50"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          aria-hidden
        >
          <circle cx="11" cy="11" r="8" />
          <path d="M21 21l-4.3-4.3" />
        </svg>
        <input
          ref={inputRef}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onFocus={() => {
            if (q.trim()) setOpen(true);
          }}
          onKeyDown={onKeyDown}
          placeholder="Search tokens or address…"
          spellCheck={false}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          role="combobox"
          aria-expanded={showDropdown}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={
            activeIdx >= 0 ? `${listId}-opt-${activeIdx}` : undefined
          }
          className="w-full rounded-md border border-border bg-muted/40 py-1.5 pl-8 pr-2.5 text-xs text-foreground placeholder:text-muted-foreground/60 focus:outline-none focus:ring-1 focus:ring-primary/40"
        />
      </form>

      {showDropdown ? (
        <div
          id={listId}
          role="listbox"
          className="absolute left-0 right-0 top-[calc(100%+6px)] z-50 max-h-[min(70vh,420px)] overflow-y-auto rounded-xl border border-border bg-card shadow-2xl"
        >
          {loading && tokens.length === 0 && pools.length === 0 ? (
            <div className="space-y-2 p-3">
              {Array.from({ length: 4 }).map((_, i) => (
                <div key={i} className="h-9 motion-safe:animate-pulse rounded-lg bg-muted/40" />
              ))}
            </div>
          ) : noResults ? (
            <div className="px-4 py-6 text-center">
              <p className="text-xs text-muted-foreground">
                No tokens match &ldquo;
                <span className="text-foreground/80">{q.trim()}</span>&rdquo;
              </p>
              <button
                type="button"
                onClick={goFullSearch}
                className="mt-2 text-[11px] text-primary hover:underline"
              >
                Search all results
              </button>
            </div>
          ) : (
            <>
              {tokens.length > 0 ? (
                <div className="border-b border-border/60 py-1.5">
                  <p className="px-3 pb-1 pt-0.5 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground/50">
                    Tokens
                  </p>
                  {tokens.map((token, i) => {
                    const { name, symbol } = resolveName(token);
                    const href = tokenHref(token, pools);
                    const idx = i;
                    const active = activeIdx === idx;
                    return (
                      <Link
                        key={token.asset_id}
                        id={`${listId}-opt-${idx}`}
                        role="option"
                        aria-selected={active}
                        href={href}
                        onClick={() => setOpen(false)}
                        onMouseEnter={() => setActiveIdx(idx)}
                        className={`flex items-center gap-2.5 px-3 py-2 transition-colors ${
                          active ? "bg-primary/10" : "hover:bg-muted/50"
                        }`}
                      >
                        <TokenThumb
                          name={symbol || name}
                          image={token.asset_image}
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate text-sm font-semibold text-foreground">
                              {symbol}
                            </span>
                            {name && name.toLowerCase() !== symbol.toLowerCase() ? (
                              <span className="truncate text-[11px] text-muted-foreground/70">
                                {name}
                              </span>
                            ) : null}
                          </div>
                          {(token.asset_address || token.asset_id) && (
                            <p className="font-mono text-[10px] text-muted-foreground/40">
                              {shortAddr(token.asset_address || token.asset_id, 8, 6)}
                            </p>
                          )}
                        </div>
                        {(() => {
                          const mcap = Number(token.market_cap_usd);
                          if (Number.isFinite(mcap) && mcap > 0) {
                            return (
                              <div className="shrink-0 text-right">
                                <p className="text-[9px] uppercase tracking-wider text-muted-foreground/40">
                                  Mcap
                                </p>
                                <p className="text-[11px] font-medium tabular-nums text-foreground/80">
                                  ${formatNumber(mcap)}
                                </p>
                              </div>
                            );
                          }
                          return loading ? (
                            <span className="h-2 w-2 shrink-0 motion-safe:animate-pulse rounded-full bg-primary/40" />
                          ) : null;
                        })()}
                      </Link>
                    );
                  })}
                </div>
              ) : null}

              {pools.length > 0 ? (
                <div className="py-1.5">
                  <p className="px-3 pb-1 pt-0.5 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground/50">
                    Pools
                  </p>
                  {pools.slice(0, 5).map((pool, i) => {
                    const idx = tokens.length + i;
                    const active = activeIdx === idx;
                    const s0 = tokenDisplayName(pool.token0);
                    const s1 = tokenDisplayName(pool.token1);
                    return (
                      <Link
                        key={pool.pool_name}
                        id={`${listId}-opt-${idx}`}
                        role="option"
                        aria-selected={active}
                        href={`/pair/${encodePoolNameForUrl(pool.pool_name)}`}
                        onClick={() => setOpen(false)}
                        onMouseEnter={() => setActiveIdx(idx)}
                        className={`flex items-center gap-2.5 px-3 py-2 transition-colors ${
                          active ? "bg-primary/10" : "hover:bg-muted/50"
                        }`}
                      >
                        <div className="flex -space-x-1.5 shrink-0">
                          <TokenThumb name={s0} image={pool.token0_image} />
                          <TokenThumb name={s1} image={pool.token1_image} />
                        </div>
                        <div className="min-w-0 flex-1">
                          <span className="text-sm font-semibold text-foreground">
                            {s0}/{s1}
                          </span>
                          <p className="font-mono text-[10px] text-muted-foreground/40">
                            {shortAddr(pool.pool_hash ?? pool.pool_name, 8, 6)}
                          </p>
                        </div>
                      </Link>
                    );
                  })}
                </div>
              ) : null}

              <button
                type="button"
                onClick={goFullSearch}
                className="sticky bottom-0 flex w-full items-center justify-between border-t border-border/60 bg-card px-3 py-2.5 text-[11px] text-muted-foreground transition-colors hover:bg-muted/40 hover:text-foreground"
              >
                <span>
                  View all results for &ldquo;
                  <span className="text-foreground/80">{q.trim()}</span>&rdquo;
                </span>
                <span className="text-primary">Enter ↵</span>
              </button>
            </>
          )}
        </div>
      ) : null}
    </div>
  );
}

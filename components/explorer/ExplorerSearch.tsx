"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Search, Loader2, Clock } from "lucide-react";
import { cn } from "@/lib/utils";
import type { SearchResult } from "@/lib/explorer/types";
import { shortenAddress } from "@/lib/explorer/format";

const RECENT_KEY = "nest-explorer-recent";
const ADDRESS_RE = /^0x[a-fA-F0-9]{40}$/;
const HASH_RE = /^0x[a-fA-F0-9]{64}$/;

function routeFor(r: SearchResult): string {
  switch (r.type) {
    case "transaction":
      return `/explorer/tx/${r.hash}`;
    case "block":
      return `/explorer/block/${r.number ?? r.hash}`;
    case "token":
      return `/explorer/token/${r.address}`;
    case "contract":
      return `/explorer/contract/${r.address}`;
    case "pool":
      return `/explorer/pool/${r.address}`;
    default:
      return `/explorer/address/${r.address}`;
  }
}

function labelFor(r: SearchResult): string {
  if (r.type === "block") return r.number != null ? `Block #${r.number}` : `Block ${shortenAddress(r.hash, 8)}`;
  if (r.type === "transaction") return shortenAddress(r.hash, 8);
  return r.displayName || r.symbol || r.name || shortenAddress(r.address, 6);
}

export function ExplorerSearch({ size = "md", autoFocus = false }: { size?: "md" | "lg"; autoFocus?: boolean }) {
  const router = useRouter();
  const [q, setQ] = useState("");
  const [results, setResults] = useState<SearchResult[]>([]);
  const [loading, setLoading] = useState(false);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [recent, setRecent] = useState<string[]>([]);
  const boxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    try {
      const raw = localStorage.getItem(RECENT_KEY);
      if (raw) setRecent(JSON.parse(raw));
    } catch {
      /* ignore */
    }
  }, []);

  const pushRecent = useCallback((term: string) => {
    setRecent((prev) => {
      const next = [term, ...prev.filter((t) => t !== term)].slice(0, 6);
      try {
        localStorage.setItem(RECENT_KEY, JSON.stringify(next));
      } catch {
        /* ignore */
      }
      return next;
    });
  }, []);

  useEffect(() => {
    const term = q.trim();
    if (term.length < 2) {
      setResults([]);
      return;
    }
    const ctrl = new AbortController();
    const timer = setTimeout(async () => {
      setLoading(true);
      try {
        const res = await fetch(`/api/explorer/search?q=${encodeURIComponent(term)}`, { signal: ctrl.signal });
        const data = res.ok ? await res.json() : { results: [] };
        setResults(data.results ?? []);
        setActive(0);
      } catch {
        /* aborted or failed */
      } finally {
        setLoading(false);
      }
    }, 180);
    return () => {
      clearTimeout(timer);
      ctrl.abort();
    };
  }, [q]);

  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as globalThis.Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onClick);
    return () => document.removeEventListener("mousedown", onClick);
  }, []);

  const go = useCallback(
    (href: string, term: string) => {
      pushRecent(term);
      setOpen(false);
      setQ("");
      router.push(href);
    },
    [pushRecent, router],
  );

  const directRoute = useMemo(() => {
    const term = q.trim();
    if (HASH_RE.test(term)) return `/explorer/tx/${term}`;
    if (ADDRESS_RE.test(term)) return `/explorer/address/${term}`;
    if (/^\d+$/.test(term)) return `/explorer/block/${term}`;
    return null;
  }, [q]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((a) => Math.min(a + 1, results.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((a) => Math.max(a - 1, 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (results[active]) go(routeFor(results[active]), q.trim());
      else if (directRoute) go(directRoute, q.trim());
    } else if (e.key === "Escape") {
      setOpen(false);
    }
  };

  return (
    <div ref={boxRef} className="relative w-full">
      <div className="relative">
        <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
        <input
          value={q}
          autoFocus={autoFocus}
          onChange={(e) => {
            setQ(e.target.value);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          onKeyDown={onKeyDown}
          placeholder="Search by address, transaction hash, block, token, contract, or label"
          className={cn(
            "w-full rounded-xl border border-border bg-card/70 pl-10 pr-10 text-foreground placeholder:text-muted-foreground/70 outline-none transition-colors focus:border-primary/60 focus:ring-1 focus:ring-primary/40",
            size === "lg" ? "h-14 text-base" : "h-11 text-sm",
          )}
        />
        {loading && <Loader2 className="absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 motion-safe:animate-spin text-muted-foreground" />}
      </div>

      {open && (q.trim().length >= 2 || recent.length > 0) && (
        <div className="absolute z-50 mt-2 max-h-96 w-full overflow-y-auto rounded-xl border border-border bg-card shadow-xl">
          {results.length > 0 ? (
            results.map((r, i) => (
              <button
                key={`${r.type}-${r.hash ?? r.address ?? r.number}-${i}`}
                type="button"
                onMouseEnter={() => setActive(i)}
                onClick={() => go(routeFor(r), q.trim())}
                className={cn(
                  "flex w-full items-center justify-between gap-3 px-4 py-2.5 text-left transition-colors",
                  i === active ? "bg-accent" : "hover:bg-accent/50",
                )}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-semibold uppercase text-muted-foreground">{r.type}</span>
                  <span className="truncate text-sm text-foreground">{labelFor(r)}</span>
                </span>
                {(r.address || r.hash) && (
                  <span className="shrink-0 font-mono text-xs text-muted-foreground">{shortenAddress(r.address ?? r.hash, 4)}</span>
                )}
              </button>
            ))
          ) : q.trim().length >= 2 ? (
            <div className="px-4 py-6 text-center text-sm text-muted-foreground">
              {directRoute ? (
                <button type="button" onClick={() => go(directRoute, q.trim())} className="text-primary hover:underline">
                  Go to {directRoute.split("/").slice(-2, -1)[0]} →
                </button>
              ) : loading ? "Searching…" : "No indexed results"}
            </div>
          ) : (
            <div className="p-2">
              <p className="px-2 py-1 text-[10px] font-semibold uppercase text-muted-foreground">Recent</p>
              {recent.map((t) => (
                <button
                  key={t}
                  type="button"
                  onClick={() => setQ(t)}
                  className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm text-foreground hover:bg-accent/50"
                >
                  <Clock className="h-3.5 w-3.5 text-muted-foreground" />
                  <span className="truncate font-mono text-xs">{t}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

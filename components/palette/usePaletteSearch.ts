"use client";

import { useEffect, useRef, useState } from "react";
import type { Pool } from "@/lib/types";
import type { SearchToken } from "./palette-data";

type SearchResponse = {
  tokens?: SearchToken[];
  pools?: Pool[];
};

/** SearchBox parity: same debounce against the same endpoint. */
const DEBOUNCE_MS = 220;

/**
 * The palette's plain-text data source — the exact `/api/search` contract the
 * header SearchBox used (name / symbol / contract-address matching, token +
 * pool payloads), debounced and abortable. `fetchedAt` stamps when the
 * currently displayed payload landed, feeding the footer freshness chip
 * (docs/AURORA.md → palette FRESHNESS CONTRACT).
 */
export function usePaletteSearch(query: string): {
  tokens: SearchToken[];
  pools: Pool[];
  loading: boolean;
  fetchedAt: number | null;
} {
  const [tokens, setTokens] = useState<SearchToken[]>([]);
  const [pools, setPools] = useState<Pool[]>([]);
  const [loading, setLoading] = useState(false);
  const [fetchedAt, setFetchedAt] = useState<number | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    const trimmed = query.trim();
    abortRef.current?.abort();

    if (!trimmed) {
      setTokens([]);
      setPools([]);
      setLoading(false);
      setFetchedAt(null);
      return;
    }

    setLoading(true);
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
        setFetchedAt(Date.now());
      } catch (err) {
        if ((err as Error)?.name === "AbortError") return;
        if (!controller.signal.aborted) {
          setTokens([]);
          setPools([]);
        }
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }, DEBOUNCE_MS);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [query]);

  return { tokens, pools, loading, fetchedAt };
}

/**
 * Shared client-side profile cache — the module-cache half of the useProfiles
 * hook, extracted React-free so the batch/dedupe/TTL logic is unit-testable
 * (profile-cache.test.ts). Same subscriber idiom as lib/token-image-cache.ts
 * and lib/price-change-cache.ts; the fetcher/clock are injectable for tests.
 *
 * Safe for client + server import (pure TS, no Node/React imports).
 */

import type { ProfileBatchResponse, PublicProfile } from "@/lib/profile/types";

/**
 * Three-state lookup result: a profile (claimed), null (confirmed unclaimed)
 * or undefined (not fetched yet). The null state is a real cache entry —
 * most wallets in chat have no profile, and without negative caching every
 * poll tick would re-ask the server about the same unclaimed senders.
 */
export type CachedProfile = PublicProfile | null | undefined;

/**
 * Profiles change rarely (a rename, an avatar swap), so a minute of staleness
 * is invisible — and it caps a busy chat panel at one batch request per minute.
 */
export const PROFILE_CACHE_TTL_MS = 60_000;

/** Coalesces rapid ensure calls from many mounting rows into one batch. */
const DEFAULT_DEBOUNCE_MS = 150;

/** Mirrors MAX_BATCH_ADDRESSES on GET /api/profile/batch. */
const DEFAULT_CHUNK_SIZE = 50;

/** Only well-formed 0x addresses are worth a network hop; the API skips the rest anyway. */
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

export interface ProfileCacheOptions {
  /** Batch fetcher (production: fetchProfilesBatch). Keys in the response are lowercased. */
  fetchBatch: (addresses: string[]) => Promise<ProfileBatchResponse>;
  ttlMs?: number;
  debounceMs?: number;
  chunkSize?: number;
  /** Injectable clock so TTL behavior is deterministic under test. */
  now?: () => number;
}

export interface ProfileCache {
  /** Sync lookup; never triggers a fetch. Stale entries are served while a refetch runs. */
  profileFor(address: string | null | undefined): CachedProfile;
  /** Request profiles for addresses that are unknown or past TTL. Debounced + deduped. */
  ensureProfiles(addresses: Array<string | null | undefined>): void;
  /** Notifies whenever new data lands. Returns the unsubscribe function. */
  subscribe(listener: () => void): () => void;
  /** Test helper: drop all cached state and pending work. */
  clear(): void;
}

export function createProfileCache(options: ProfileCacheOptions): ProfileCache {
  const { fetchBatch } = options;
  const ttlMs = options.ttlMs ?? PROFILE_CACHE_TTL_MS;
  const debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const chunkSize = options.chunkSize ?? DEFAULT_CHUNK_SIZE;
  const now = options.now ?? Date.now;

  // All keys are lowercased addresses (the batch API keys its response the same way).
  const cache = new Map<string, PublicProfile | null>();
  // Stamped only on a SUCCESSFUL fetch — a failed batch leaves its addresses
  // unstamped so the next ensure (next render or poll tick) retries them.
  const fetchedAt = new Map<string, number>();
  const inflight = new Map<string, Promise<void>>();
  const listeners = new Set<() => void>();

  let pending = new Set<string>();
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;

  function notify(): void {
    for (const fn of listeners) fn();
  }

  async function fetchAndCache(keys: string[]): Promise<void> {
    const chunks: string[][] = [];
    for (let i = 0; i < keys.length; i += chunkSize) {
      chunks.push(keys.slice(i, i + chunkSize));
    }
    await Promise.all(
      chunks.map(async (chunk) => {
        try {
          const data = await fetchBatch(chunk);
          const at = now();
          for (const key of chunk) {
            fetchedAt.set(key, at);
            // Absent from the response = confirmed unclaimed → negative entry.
            cache.set(key, data.profiles[key] ?? null);
          }
          notify();
        } catch {
          /* not stamped — retried by a later ensure */
        }
      }),
    );
  }

  function flushPending(): void {
    debounceTimer = null;
    if (pending.size === 0) return;
    const keys = Array.from(pending).filter((k) => !inflight.has(k));
    pending = new Set();
    if (keys.length === 0) return;

    const promise = fetchAndCache(keys).finally(() => {
      for (const key of keys) inflight.delete(key);
    });
    for (const key of keys) inflight.set(key, promise);
  }

  function ensureProfiles(addresses: Array<string | null | undefined>): void {
    const at = now();
    let added = false;
    for (const raw of addresses) {
      if (!raw || !ADDRESS_RE.test(raw)) continue;
      const key = raw.toLowerCase();
      const stamped = fetchedAt.get(key);
      if (stamped !== undefined && at - stamped < ttlMs) continue;
      if (inflight.has(key) || pending.has(key)) continue;
      pending.add(key);
      added = true;
    }
    if (!added) return;

    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(flushPending, debounceMs);
  }

  function profileFor(address: string | null | undefined): CachedProfile {
    if (!address) return undefined;
    return cache.get(address.toLowerCase());
  }

  function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function clear(): void {
    cache.clear();
    fetchedAt.clear();
    inflight.clear();
    pending = new Set();
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
  }

  return { profileFor, ensureProfiles, subscribe, clear };
}

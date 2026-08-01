import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createProfileCache, PROFILE_CACHE_TTL_MS } from "@/lib/profile/profile-cache";
import type { ProfileBatchResponse, PublicProfile } from "@/lib/profile/types";

const ADDR_A = `0x${"a".repeat(40)}`;
const ADDR_B = `0x${"b".repeat(40)}`;

function profileOf(address: string): PublicProfile {
  return {
    address,
    displayName: `Wallet ${address.slice(2, 6)}`,
    bio: "",
    avatar: null,
    claimedAt: 1_000,
    updatedAt: 1_000,
  };
}

/** Fetcher whose response claims exactly the given (lowercased) addresses. */
function makeFetcher(claimed: string[] = []) {
  const calls: string[][] = [];
  const fetchBatch = vi.fn(async (addresses: string[]): Promise<ProfileBatchResponse> => {
    calls.push([...addresses]);
    const profiles: ProfileBatchResponse["profiles"] = {};
    for (const addr of addresses) {
      const key = addr.toLowerCase();
      if (claimed.includes(key)) profiles[key] = profileOf(key);
    }
    return { profiles };
  });
  return { fetchBatch, calls };
}

const DEBOUNCE_MS = 150;

describe("createProfileCache", () => {
  let clock: number;

  const cacheWith = (
    fetchBatch: (addresses: string[]) => Promise<ProfileBatchResponse>,
    overrides: { chunkSize?: number; ttlMs?: number } = {},
  ) =>
    createProfileCache({
      fetchBatch,
      now: () => clock,
      debounceMs: DEBOUNCE_MS,
      ...overrides,
    });

  beforeEach(() => {
    clock = 0;
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("coalesces rapid ensure calls into one batch and lowercases keys", async () => {
    const { fetchBatch, calls } = makeFetcher([ADDR_A]);
    const cache = cacheWith(fetchBatch);

    cache.ensureProfiles([ADDR_A.toUpperCase().replace("0X", "0x")]);
    cache.ensureProfiles([ADDR_B]);
    cache.ensureProfiles([ADDR_A]); // duplicate — already pending

    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS + 10);

    expect(fetchBatch).toHaveBeenCalledTimes(1);
    expect(calls[0].sort()).toEqual([ADDR_A, ADDR_B].sort());
  });

  it("returns undefined before fetch, the profile when claimed, null when confirmed unclaimed", async () => {
    const { fetchBatch } = makeFetcher([ADDR_A]);
    const cache = cacheWith(fetchBatch);

    expect(cache.profileFor(ADDR_A)).toBeUndefined();
    expect(cache.profileFor(null)).toBeUndefined();

    cache.ensureProfiles([ADDR_A, ADDR_B]);
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS + 10);

    expect(cache.profileFor(ADDR_A)?.displayName).toBe(profileOf(ADDR_A).displayName);
    // Lookup is case-insensitive like the batch API's keying.
    expect(cache.profileFor(ADDR_A.toUpperCase().replace("0X", "0x"))?.address).toBe(ADDR_A);
    expect(cache.profileFor(ADDR_B)).toBeNull();
  });

  it("dedupes ensures for addresses already in flight", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetchBatch = vi.fn(async (): Promise<ProfileBatchResponse> => {
      await gate;
      return { profiles: {} };
    });
    const cache = cacheWith(fetchBatch);

    cache.ensureProfiles([ADDR_A]);
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS + 10); // fetch starts, blocked on gate

    cache.ensureProfiles([ADDR_A]); // in flight — must not queue a second fetch
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS + 10);

    expect(fetchBatch).toHaveBeenCalledTimes(1);

    release();
    await vi.runAllTimersAsync();

    // Stamped fresh on completion: still no second fetch within TTL.
    cache.ensureProfiles([ADDR_A]);
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS + 10);
    expect(fetchBatch).toHaveBeenCalledTimes(1);
  });

  it("serves cached entries within TTL and refetches after it elapses", async () => {
    const { fetchBatch } = makeFetcher([ADDR_A]);
    const cache = cacheWith(fetchBatch);

    cache.ensureProfiles([ADDR_A]);
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS + 10);
    expect(fetchBatch).toHaveBeenCalledTimes(1);

    clock += PROFILE_CACHE_TTL_MS - 1;
    cache.ensureProfiles([ADDR_A]);
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS + 10);
    expect(fetchBatch).toHaveBeenCalledTimes(1); // still fresh

    clock += 2; // past TTL
    cache.ensureProfiles([ADDR_A]);
    // Stale entries are served while the refetch is queued (no flicker).
    expect(cache.profileFor(ADDR_A)?.address).toBe(ADDR_A);
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS + 10);
    expect(fetchBatch).toHaveBeenCalledTimes(2);
  });

  it("negative entries also honor the TTL (no refetch spam for unclaimed wallets)", async () => {
    const { fetchBatch } = makeFetcher([]);
    const cache = cacheWith(fetchBatch);

    cache.ensureProfiles([ADDR_B]);
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS + 10);
    expect(cache.profileFor(ADDR_B)).toBeNull();

    cache.ensureProfiles([ADDR_B]);
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS + 10);
    expect(fetchBatch).toHaveBeenCalledTimes(1);
  });

  it("splits oversized batches into API-sized chunks", async () => {
    const { fetchBatch, calls } = makeFetcher([]);
    const cache = cacheWith(fetchBatch, { chunkSize: 50 });

    const many = Array.from(
      { length: 60 },
      (_, i) => `0x${i.toString(16).padStart(40, "0")}`,
    );
    cache.ensureProfiles(many);
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS + 10);

    expect(fetchBatch).toHaveBeenCalledTimes(2);
    expect(calls.map((c) => c.length).sort((a, b) => a - b)).toEqual([10, 50]);
  });

  it("ignores malformed addresses entirely", async () => {
    const { fetchBatch } = makeFetcher([]);
    const cache = cacheWith(fetchBatch);

    cache.ensureProfiles(["not-an-address", "", null, undefined, "0x1234"]);
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS + 10);

    expect(fetchBatch).not.toHaveBeenCalled();
  });

  it("notifies subscribers when data lands; unsubscribe stops notifications", async () => {
    const { fetchBatch } = makeFetcher([ADDR_A]);
    const cache = cacheWith(fetchBatch);
    const listener = vi.fn();
    const unsubscribe = cache.subscribe(listener);

    cache.ensureProfiles([ADDR_A]);
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS + 10);
    expect(listener).toHaveBeenCalledTimes(1);

    unsubscribe();
    clock += PROFILE_CACHE_TTL_MS + 1;
    cache.ensureProfiles([ADDR_A]);
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS + 10);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("does not stamp failed fetches, so the next ensure retries", async () => {
    const fetchBatch = vi
      .fn<(addresses: string[]) => Promise<ProfileBatchResponse>>()
      .mockRejectedValueOnce(new Error("network down"))
      .mockResolvedValue({ profiles: { [ADDR_A]: profileOf(ADDR_A) } });
    const cache = cacheWith(fetchBatch);

    cache.ensureProfiles([ADDR_A]);
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS + 10);
    expect(fetchBatch).toHaveBeenCalledTimes(1);
    expect(cache.profileFor(ADDR_A)).toBeUndefined();

    cache.ensureProfiles([ADDR_A]);
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS + 10);
    expect(fetchBatch).toHaveBeenCalledTimes(2);
    expect(cache.profileFor(ADDR_A)?.address).toBe(ADDR_A);
  });

  it("clear() drops cached entries and stamps", async () => {
    const { fetchBatch } = makeFetcher([ADDR_A]);
    const cache = cacheWith(fetchBatch);

    cache.ensureProfiles([ADDR_A]);
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS + 10);
    expect(cache.profileFor(ADDR_A)).not.toBeUndefined();

    cache.clear();
    expect(cache.profileFor(ADDR_A)).toBeUndefined();

    cache.ensureProfiles([ADDR_A]);
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS + 10);
    expect(fetchBatch).toHaveBeenCalledTimes(2);
  });
});

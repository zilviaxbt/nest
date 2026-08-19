import { afterEach, describe, expect, it, vi } from "vitest";

import type { Token } from "../types";
import { isFallbackTokenMetadata, TokenMetadataService } from "./TokenMetadataService";

/**
 * Failure classification for first-sight token metadata (audit finding: a
 * transient RPC error used to persist decimals:18 forever, mispricing
 * 6-decimal tokens by 10^12 with no healing).
 *
 *  - deterministic revert  -> persist the documented fallback (a fact about
 *    the contract);
 *  - transport failure     -> persist NOTHING; serve an in-memory fallback
 *    behind a retry TTL so the token re-resolves on a later sighting.
 */

const ADDR = "0xaaaa000000000000000000000000000000000001";
const T0 = 1_700_000_000_000;

const REAL_META = { symbol: "USDC", name: "USD Coin", decimals: 6, totalSupply: "1000000" };

interface Harness {
  service: TokenMetadataService;
  store: Map<string, Token>;
  counts: { metadata: number; upserts: number };
  /** Swap what getTokenMetadata does mid-test. */
  setChain: (fn: () => Promise<typeof REAL_META>) => void;
}

function harness(initial?: () => Promise<typeof REAL_META>): Harness {
  const store = new Map<string, Token>();
  const counts = { metadata: 0, upserts: 0 };
  let chain = initial ?? (async () => REAL_META);
  const noop = () => {};

  const service = new TokenMetadataService(
    {
      get: async (a: string) => store.get(a),
      upsert: async (t: Token) => {
        counts.upserts += 1;
        store.set(t.address, t);
      },
    } as never,
    {
      getTokenMetadata: async () => {
        counts.metadata += 1;
        return chain();
      },
      getTokenLogo: async () => null,
    } as never,
    null,
    { child: () => ({ info: noop, warn: noop, error: noop, debug: noop }) } as never,
  );
  return { service, store, counts, setChain: (fn) => (chain = fn) };
}

/** Pin Date.now to a controllable clock; the retry TTL is then explicit. */
function clock() {
  let now = T0;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  return { advance: (ms: number) => (now += ms) };
}

const transport = async (): Promise<typeof REAL_META> => {
  throw new Error('RPC "call" failed after 9 attempt(s): socket hang up');
};
const revert = async (): Promise<typeof REAL_META> => {
  throw new Error('RPC "call" failed after 1 attempt(s): execution reverted');
};

describe("TokenMetadataService failure classification", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("persists real metadata on success (control)", async () => {
    clock();
    const { service, store } = harness();
    const token = await service.ensure(ADDR, 100);
    expect(token.decimals).toBe(6);
    expect(store.get(ADDR)?.symbol).toBe("USDC");
  });

  it("persists the documented fallback on a deterministic revert", async () => {
    clock();
    const { service, store } = harness(revert);
    const token = await service.ensure(ADDR, 100);
    expect(token.decimals).toBe(18);
    expect(store.get(ADDR)).toBeDefined(); // a fact about the contract — persisted
    expect(isFallbackTokenMetadata(store.get(ADDR)!)).toBe(true);
  });

  it("persists NOTHING on a transport failure — indexing proceeds on an in-memory fallback", async () => {
    clock();
    const { service, store } = harness(transport);
    const token = await service.ensure(ADDR, 100);
    expect(token.decimals).toBe(18); // this sighting still gets a usable record
    expect(store.has(ADDR)).toBe(false); // ...but the guess is never persisted
  });

  it("serves the in-memory fallback inside the TTL without re-hitting the chain", async () => {
    clock();
    const { service, counts } = harness(transport);
    await service.ensure(ADDR, 100);
    await service.ensure(ADDR, 101);
    await service.ensure(ADDR, 102);
    expect(counts.metadata).toBe(1); // no per-swap hammering of a struggling RPC
  });

  it("heals after the TTL: the next sighting refetches and persists the truth", async () => {
    const { advance } = clock();
    const h = harness(transport);
    await h.service.ensure(ADDR, 100);
    expect(h.store.has(ADDR)).toBe(false);

    h.setChain(async () => REAL_META); // RPC recovered
    advance(61_000); // past the retry TTL

    const healed = await h.service.ensure(ADDR, 200);
    expect(healed.decimals).toBe(6);
    expect(h.store.get(ADDR)?.decimals).toBe(6); // persisted — no 10^12 mispricing
    expect(h.counts.metadata).toBe(2);
  });

  it("keeps retrying (not persisting) while the transport failure lasts", async () => {
    const { advance } = clock();
    const h = harness(transport);
    await h.service.ensure(ADDR, 100);
    advance(61_000);
    await h.service.ensure(ADDR, 200);
    expect(h.counts.metadata).toBe(2);
    expect(h.store.has(ADDR)).toBe(false); // still unknown, still not persisted
  });

  it("refresh() re-reads the chain and persists over a fallback row", async () => {
    clock();
    const h = harness();
    const fallbackRow: Token = {
      address: ADDR,
      symbol: ADDR.slice(0, 8),
      name: ADDR,
      decimals: 18,
      totalSupply: "0",
      firstSeenBlock: 42,
      logoUrl: "",
    };
    h.store.set(ADDR, fallbackRow);

    const updated = await h.service.refresh(fallbackRow);
    expect(updated.decimals).toBe(6);
    expect(updated.firstSeenBlock).toBe(42); // provenance preserved
    expect(h.store.get(ADDR)?.symbol).toBe("USDC");
  });
});

describe("isFallbackTokenMetadata (the bug-era marker)", () => {
  const base: Token = {
    address: ADDR,
    symbol: "USDC",
    name: "USD Coin",
    decimals: 6,
    totalSupply: "1",
    firstSeenBlock: 1,
    logoUrl: "",
  };

  it("flags the service-level fallback shape (name = full address)", () => {
    expect(isFallbackTokenMetadata({ ...base, symbol: ADDR.slice(0, 8), name: ADDR })).toBe(true);
  });

  it("flags the contracts-level fallback shape (short 0x1234…abcd)", () => {
    const short = `${ADDR.slice(0, 6)}…${ADDR.slice(-4)}`;
    expect(isFallbackTokenMetadata({ ...base, symbol: short, name: short })).toBe(true);
  });

  it("does not flag honestly resolved tokens", () => {
    expect(isFallbackTokenMetadata(base)).toBe(false);
  });
});

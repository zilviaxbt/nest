import { describe, expect, it } from "vitest";

import { META_DEX_LAST_BLOCK } from "../indexer/dexLivePriority";
import type { Token } from "../types";
import { TokenMetadataRefresher } from "./TokenMetadataRefresher";

/**
 * The low-cadence healer for rows persisted with FALLBACK metadata during the
 * bug era (transient RPC failures cached as permanent facts). It must:
 *  - re-resolve ONLY marker rows (never touch honest metadata),
 *  - heal rows whose contracts now answer,
 *  - remember contracts that still answer with the fallback shape (genuine
 *    reverts) so later passes stop re-asking,
 *  - leave transport failures alone for the next pass.
 */

const HEALS = "0xaaaa000000000000000000000000000000000001";
const REVERTS = "0xbbbb000000000000000000000000000000000002";
const DARK = "0xcccc000000000000000000000000000000000003";

function fallbackRow(address: string): Token {
  return {
    address,
    symbol: address.slice(0, 8),
    name: address,
    decimals: 18,
    totalSupply: "0",
    firstSeenBlock: 1,
    logoUrl: "",
  };
}

function healthyRow(address: string): Token {
  return {
    address,
    symbol: "GOOD",
    name: "Good Token",
    decimals: 6,
    totalSupply: "1",
    firstSeenBlock: 1,
    logoUrl: "",
  };
}

function harness(rows: Token[]) {
  const refreshed: string[] = [];
  const healed = new Map<string, Token>();
  const noop = () => {};

  const refresher = new TokenMetadataRefresher(
    { list: async () => rows } as never,
    {
      refresh: async (token: Token) => {
        refreshed.push(token.address);
        if (token.address === HEALS) {
          const fixed = { ...token, symbol: "USDC", name: "USD Coin", decimals: 6 };
          healed.set(token.address, fixed);
          return fixed;
        }
        if (token.address === REVERTS) return token; // still the fallback shape
        throw new Error('RPC "call" failed after 9 attempt(s): socket hang up');
      },
    } as never,
    { getBlockNumber: async () => 1_000 } as never,
    { getNumber: (key: string) => (key === META_DEX_LAST_BLOCK ? 1_000 : undefined) } as never,
    { child: () => ({ info: noop, warn: noop, error: noop, debug: noop }) } as never,
  );
  return { refresher, refreshed, healed };
}

describe("TokenMetadataRefresher", () => {
  it("re-resolves only marker rows, healing the ones whose contracts answer", async () => {
    const h = harness([fallbackRow(HEALS), healthyRow("0xdddd000000000000000000000000000000000004")]);
    await h.refresher.run();

    expect(h.refreshed).toEqual([HEALS]);
    expect(h.healed.get(HEALS)?.decimals).toBe(6);
  });

  it("remembers genuine-revert rows and stops re-asking on later passes", async () => {
    const h = harness([fallbackRow(REVERTS)]);
    await h.refresher.run();
    await h.refresher.run();

    // Asked exactly once: the second pass skipped the remembered fallback.
    expect(h.refreshed).toEqual([REVERTS]);
  });

  it("leaves transport failures for the next pass (no permanent give-up)", async () => {
    const h = harness([fallbackRow(DARK)]);
    await h.refresher.run();
    await h.refresher.run();

    // Re-asked on every pass until the endpoint recovers.
    expect(h.refreshed).toEqual([DARK, DARK]);
  });

  it("does nothing when no rows carry the marker", async () => {
    const h = harness([healthyRow("0xdddd000000000000000000000000000000000004")]);
    await h.refresher.run();
    expect(h.refreshed).toEqual([]);
  });
});

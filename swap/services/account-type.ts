import { getRpcClient } from "../rpc/rpc-clients";
import { swapLogger } from "../observability/logger";

/**
 * Detects whether an address is a smart-contract account (deployed contract or
 * EIP-7702 delegated EOA) as opposed to a plain externally-owned account.
 *
 * This matters for the swap approval strategy: smart accounts validate Permit2
 * signatures via EIP-1271, and many implementations reject the plain ECDSA
 * signature produced by `eth_signTypedData_v4` (e.g. Permit2's PERMIT2_PERMIT
 * command reverts). For those accounts we fall back to Uniswap's proxy-approval
 * flow, which uses on-chain transactions only and needs no signature.
 *
 * Result is cached briefly per (chainId, address): a plain EOA can be upgraded
 * via EIP-7702 at any time, so we avoid caching indefinitely.
 */

const CACHE_TTL_MS = 60_000;

/**
 * Cap on remembered accounts. Entries expire by timestamp but expiry alone
 * never frees memory — a stale entry is skipped on read and then sits there
 * forever, so this map gained one entry per unique wallet for the lifetime of
 * the process. Every quote calls through here, so on a busy server that is a
 * slow leak on the money path. Same two-stage eviction the quote store uses.
 */
const MAX_ENTRIES = 5000;

interface CacheEntry {
  value: boolean;
  expiresAt: number;
}

const cache = new Map<string, CacheEntry>();

function key(chainId: number, address: string): string {
  return `${chainId}:${address.toLowerCase()}`;
}

/** Drop expired entries; if still over the cap, drop oldest-inserted first. */
function evict(now: number): void {
  for (const [k, entry] of cache) {
    if (entry.expiresAt <= now) cache.delete(k);
  }
  if (cache.size <= MAX_ENTRIES) return;
  let excess = cache.size - MAX_ENTRIES;
  for (const k of cache.keys()) {
    if (excess-- <= 0) break;
    cache.delete(k);
  }
}

export async function isSmartAccount(
  chainId: number,
  address: `0x${string}`
): Promise<boolean> {
  const cacheKey = key(chainId, address);
  const cached = cache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.value;
  }

  const client = getRpcClient(chainId);
  if (!client) {
    // No RPC configured for this chain — cannot detect. Assume EOA (Permit2 flow).
    return false;
  }

  try {
    const code = await client.getBytecode({ address });
    // getBytecode returns `undefined` for EOAs and a non-empty hex string for
    // contracts / EIP-7702 delegated accounts (whose code begins with 0xef0100).
    const value = typeof code === "string" && code.length > 2;
    const now = Date.now();
    cache.set(cacheKey, { value, expiresAt: now + CACHE_TTL_MS });
    if (cache.size > MAX_ENTRIES) evict(now);
    return value;
  } catch (e) {
    swapLogger.warn("account_type.detect_failed", {
      chainId,
      error: e instanceof Error ? e.message : String(e),
    });
    // On RPC failure, default to the Permit2 flow rather than blocking quotes.
    return false;
  }
}

export function resetAccountTypeCache(): void {
  cache.clear();
}

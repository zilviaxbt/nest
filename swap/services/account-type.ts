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

interface CacheEntry {
  value: boolean;
  expiresAt: number;
}

const cache = new Map<string, CacheEntry>();

function key(chainId: number, address: string): string {
  return `${chainId}:${address.toLowerCase()}`;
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
    cache.set(cacheKey, { value, expiresAt: Date.now() + CACHE_TTL_MS });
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

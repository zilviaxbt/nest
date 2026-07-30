import type { TokenRef } from "@/lib/swap/types";
import { isNativeAddress, normalizeTokenAddress } from "./native-token";

export type { TokenRef };

/** Stable identity key for a token: chainId + lowercased address. */
export function tokenKey(chainId: number, address: string): string {
  return `${chainId}:${normalizeTokenAddress(address).toLowerCase()}`;
}

export function sameToken(a: TokenRef, b: TokenRef): boolean {
  return tokenKey(a.chainId, a.address) === tokenKey(b.chainId, b.address);
}

/**
 * Build a normalized TokenRef. Never trusts symbol as identity — the symbol is
 * display metadata only.
 */
export function makeTokenRef(input: {
  chainId: number;
  address: string;
  symbol?: string;
  name?: string;
  decimals: number;
  logoUrl?: string | null;
  verified?: boolean;
}): TokenRef {
  const address = normalizeTokenAddress(input.address);
  const native = isNativeAddress(address);
  return {
    chainId: input.chainId,
    address,
    symbol: input.symbol?.trim() || (native ? "ETH" : "TOKEN"),
    name: input.name?.trim() || (native ? "Ether" : "Token"),
    decimals: input.decimals,
    isNative: native,
    logoUrl: input.logoUrl ?? null,
    verified: input.verified,
  };
}

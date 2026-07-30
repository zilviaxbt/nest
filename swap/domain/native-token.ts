import { getAddress, isAddress, zeroAddress } from "viem";

/**
 * Canonical internal representation of native ETH.
 *
 * The Uniswap Trading API represents native ETH using the zero address. We keep
 * ONE canonical representation and convert explicitly at the provider boundary so
 * native ETH, WETH on Ethereum, and wrapped ETH on Robinhood Chain are never
 * confused.
 */
export const NATIVE_TOKEN_ADDRESS =
  "0x0000000000000000000000000000000000000000" as const;

export function isNativeAddress(address: string): boolean {
  return address.trim().toLowerCase() === NATIVE_TOKEN_ADDRESS;
}

/**
 * Normalize any token address to a checksummed 0x form. Native ETH always
 * normalizes to the canonical zero address (checksummed).
 */
export function normalizeTokenAddress(address: string): `0x${string}` {
  const trimmed = address.trim();
  if (!isAddress(trimmed)) {
    throw new Error(`Invalid token address: ${address}`);
  }
  if (trimmed.toLowerCase() === NATIVE_TOKEN_ADDRESS) {
    return getAddress(zeroAddress);
  }
  return getAddress(trimmed);
}

/**
 * Convert Nest's canonical native address to the value the provider expects.
 * Uniswap uses the zero address for native ETH, so this is currently identity,
 * but the indirection keeps the conversion explicit and single-sourced.
 */
export function toProviderTokenAddress(address: string): `0x${string}` {
  return normalizeTokenAddress(address);
}

/** Convert a provider token address back into Nest's canonical form. */
export function fromProviderTokenAddress(address: string): `0x${string}` {
  return normalizeTokenAddress(address);
}

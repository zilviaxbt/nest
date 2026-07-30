import type { Address } from "viem";
import { getAddress, isAddress } from "viem";

export function normalizeAddress(address: string): Address {
  const trimmed = address.trim();
  if (!isAddress(trimmed)) {
    throw new Error(`Invalid address: ${address}`);
  }
  return getAddress(trimmed);
}

export function tryNormalizeAddress(address: string): Address | null {
  try {
    return normalizeAddress(address);
  } catch {
    return null;
  }
}

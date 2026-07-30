import { getAddress, isAddress } from "viem";

/** Normalize a wallet address to checksummed 0x form. */
export function normalizeAddress(address: string): string {
  const trimmed = address.trim();
  if (!isAddress(trimmed)) {
    throw new Error(`Invalid address: ${address}`);
  }
  return getAddress(trimmed);
}

export function tryNormalizeAddress(address: string): string | null {
  try {
    return normalizeAddress(address);
  } catch {
    return null;
  }
}

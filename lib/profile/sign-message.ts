/**
 * Canonical profile claim signing payload.
 * Safe for client + server (no Node/Redis imports).
 *
 * Users sign once with their wallet to claim their public Nest profile;
 * later edits ride the normal wallet session and need no new signature.
 */

import { getAddress, isAddress } from "viem";

function normalizeAddress(address: string): `0x${string}` {
  if (!isAddress(address)) throw new Error("Invalid address");
  return getAddress(address);
}

/** Message the wallet signs to claim its Nest profile. */
export function buildProfileClaimMessage(input: { address: string; nonce: string }): string {
  const address = normalizeAddress(input.address);

  return [
    "Nest profile claim",
    `Address: ${address}`,
    `Nonce: ${input.nonce}`,
    "This signature proves you control this wallet and claims your public Nest profile.",
    "It is not a blockchain transaction and does not spend funds.",
  ].join("\n");
}

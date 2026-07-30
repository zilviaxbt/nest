/**
 * Canonical chat session signing payload.
 * Safe for client + server (no Node/Redis imports).
 *
 * Users sign once to open a chat session; individual messages use the session token.
 */

import { getAddress, isAddress } from "viem";

function normalizeAddress(address: string): `0x${string}` {
  if (!isAddress(address)) throw new Error("Invalid address");
  return getAddress(address);
}

/** Message the wallet signs once to authorize Nest Chat for a period. */
export function buildChatSessionSignMessage(input: {
  address: string;
  nonce: string;
}): string {
  const address = normalizeAddress(input.address);
  return [
    "Nest Chat — authorize posting",
    `Address: ${address}`,
    `Nonce: ${input.nonce}`,
    "This signature proves you control this wallet. It is not a blockchain transaction and does not spend funds.",
  ].join("\n");
}

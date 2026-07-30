/**
 * Canonical chat nickname claim signing payload.
 * Safe for client + server (no Node/Redis imports).
 *
 * Users sign once with their wallet to claim or change a nickname.
 */

import { getAddress, isAddress } from "viem";

import { validateChatNickname } from "@/lib/chat/nickname-reserved";

function normalizeAddress(address: string): `0x${string}` {
  if (!isAddress(address)) throw new Error("Invalid address");
  return getAddress(address);
}

/** Message the wallet signs to claim a chat nickname. */
export function buildChatNicknameSignMessage(input: {
  address: string;
  nickname: string;
  nonce: string;
}): string {
  const address = normalizeAddress(input.address);
  // Format only here — reserved-word enforcement is authorization at claim time
  // (chat dev wallet may claim staff names; everyone else may not).
  const validated = validateChatNickname(input.nickname, { bypassReserved: true });
  if (!validated.ok) throw new Error("Invalid nickname");

  return [
    "Nest Chat — claim nickname",
    `Address: ${address}`,
    `Nickname: ${validated.nickname}`,
    `Nonce: ${input.nonce}`,
    "This signature proves you control this wallet and claim this unique nickname.",
    "It is not a blockchain transaction and does not spend funds.",
  ].join("\n");
}

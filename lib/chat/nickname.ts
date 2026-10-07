/**
 * Claim a chat nickname after a one-time wallet signature.
 * Server-only — do not import from client components.
 */

import { getAddress, isAddress, verifyMessage } from "viem";

import { consumeChatNonce } from "@/lib/chat/auth";
import { canPostToAnnouncements } from "@/lib/chat/dev-wallet";
import { buildChatNicknameSignMessage } from "@/lib/chat/nickname-sign-message";
import {
  nicknameValidationMessage,
  validateChatNickname,
} from "@/lib/chat/nickname-reserved";
import {
  claimChatNickname,
  getNicknameByAddress,
  type ChatNicknameRecord,
} from "@/lib/chat/nickname-store";
import { assertNotBanned } from "@/lib/moderation/store";

function normalizeAddress(address: string): `0x${string}` {
  if (!isAddress(address)) throw new Error("Invalid address");
  return getAddress(address);
}

export async function verifyNicknameClaimSignature(input: {
  address: string;
  nickname: string;
  nonce: string;
  signature: string;
}): Promise<boolean> {
  const address = normalizeAddress(input.address);
  const bypassReserved = canPostToAnnouncements(address);
  const validated = validateChatNickname(input.nickname, { bypassReserved });
  if (!validated.ok) return false;

  const message = buildChatNicknameSignMessage({
    address,
    nickname: validated.nickname,
    nonce: input.nonce,
  });
  try {
    return await verifyMessage({
      address,
      message,
      signature: input.signature as `0x${string}`,
    });
  } catch {
    return false;
  }
}

export async function claimNicknameWithSignature(input: {
  address: string;
  nickname: string;
  nonce: string;
  signature: string;
}, afterAuthentication?: (address: `0x${string}`) => Promise<void>): Promise<ChatNicknameRecord> {
  const address = normalizeAddress(input.address);
  assertNotBanned(address);

  const bypassReserved = canPostToAnnouncements(address);
  const validated = validateChatNickname(input.nickname, { bypassReserved });
  if (!validated.ok) {
    throw new Error(nicknameValidationMessage(validated));
  }

  const valid = await verifyNicknameClaimSignature({
    address,
    nickname: validated.nickname,
    nonce: input.nonce,
    signature: input.signature,
  });
  if (!valid) {
    throw new Error("Invalid signature");
  }

  const nonceOk = await consumeChatNonce(address, input.nonce);
  if (!nonceOk) {
    throw new Error("Invalid or expired nonce");
  }

  await afterAuthentication?.(address);

  return claimChatNickname(address, validated.nickname, { bypassReserved });
}

export async function resolveNicknameForAddress(address: string): Promise<string | null> {
  const record = await getNicknameByAddress(address);
  return record?.nickname ?? null;
}

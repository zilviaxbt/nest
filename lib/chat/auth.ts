/**
 * Chat auth: one wallet signature opens a short-lived session; messages use the
 * session token (no per-message signature).
 *
 * Server-only — do not import from client components.
 */

import { randomBytes } from "node:crypto";

import { getAddress, isAddress, verifyMessage } from "viem";

import { buildChatSessionSignMessage } from "@/lib/chat/sign-message";
import { assertNotBanned, isBanned } from "@/lib/moderation/store";
import { ensureRedis, isRedisConfigured } from "@/lib/redis";

export { buildChatSessionSignMessage } from "@/lib/chat/sign-message";

const NONCE_TTL_SECONDS = 5 * 60;
/** How long a chat session stays valid after one signature. */
export const CHAT_SESSION_TTL_SECONDS = 24 * 60 * 60;

const memoryNonces = new Map<string, number>();
const memorySessions = new Map<string, { address: string; expiresAt: number }>();

function normalizeAddress(address: string): `0x${string}` {
  if (!isAddress(address)) throw new Error("Invalid address");
  return getAddress(address);
}

function nonceMemoryKey(address: string, nonce: string): string {
  return `${address.toLowerCase()}:${nonce}`;
}

function pruneMemory(now = Date.now()): void {
  if (memoryNonces.size >= 500) {
    for (const [k, exp] of memoryNonces) {
      if (exp <= now) memoryNonces.delete(k);
    }
  }
  if (memorySessions.size >= 2000) {
    for (const [k, s] of memorySessions) {
      if (s.expiresAt <= now) memorySessions.delete(k);
    }
  }
}

export async function issueChatNonce(address: string): Promise<string> {
  const addr = normalizeAddress(address);
  assertNotBanned(addr);
  const nonce = randomBytes(16).toString("hex");

  if (isRedisConfigured()) {
    const redis = await ensureRedis();
    if (redis) {
      await redis.set(`chat:nonce:${addr.toLowerCase()}:${nonce}`, "1", "EX", NONCE_TTL_SECONDS);
      return nonce;
    }
  }

  pruneMemory();
  memoryNonces.set(nonceMemoryKey(addr, nonce), Date.now() + NONCE_TTL_SECONDS * 1000);
  return nonce;
}

/** Consume a one-time chat nonce (also used for nickname claims). */
export async function consumeChatNonce(address: string, nonce: string): Promise<boolean> {
  const addr = normalizeAddress(address);
  if (!/^[a-f0-9]{32}$/i.test(nonce)) return false;

  if (isRedisConfigured()) {
    const redis = await ensureRedis();
    if (redis) {
      const removed = await redis.del(`chat:nonce:${addr.toLowerCase()}:${nonce}`);
      return removed === 1;
    }
    if (process.env.NODE_ENV === "production") return false;
  }

  const key = nonceMemoryKey(addr, nonce);
  const exp = memoryNonces.get(key);
  if (exp === undefined || exp <= Date.now()) {
    memoryNonces.delete(key);
    return false;
  }
  memoryNonces.delete(key);
  return true;
}

export async function verifyChatSessionSignature(input: {
  address: string;
  nonce: string;
  signature: string;
}): Promise<boolean> {
  const address = normalizeAddress(input.address);
  const message = buildChatSessionSignMessage({ address, nonce: input.nonce });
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

export interface ChatSession {
  token: string;
  address: `0x${string}`;
  expiresAt: number;
  expiresInSeconds: number;
}

/** Create a session after a valid one-time wallet signature. */
export async function createChatSession(input: {
  address: string;
  nonce: string;
  signature: string;
}): Promise<ChatSession | null> {
  const address = normalizeAddress(input.address);
  assertNotBanned(address);
  const valid = await verifyChatSessionSignature({
    address,
    nonce: input.nonce,
    signature: input.signature,
  });
  if (!valid) return null;

  const nonceOk = await consumeChatNonce(address, input.nonce);
  if (!nonceOk) return null;

  const token = randomBytes(32).toString("hex");
  const expiresInSeconds = CHAT_SESSION_TTL_SECONDS;
  const expiresAt = Date.now() + expiresInSeconds * 1000;

  if (isRedisConfigured()) {
    const redis = await ensureRedis();
    if (redis) {
      await redis.set(
        `chat:session:${token}`,
        JSON.stringify({ address }),
        "EX",
        expiresInSeconds,
      );
      return { token, address, expiresAt, expiresInSeconds };
    }
    if (process.env.NODE_ENV === "production") return null;
  }

  pruneMemory();
  memorySessions.set(token, { address, expiresAt });
  return { token, address, expiresAt, expiresInSeconds };
}

/** Resolve a session token to its wallet address, or null if invalid/expired. */
export async function resolveChatSession(
  token: string,
  expectedAddress?: string,
): Promise<`0x${string}` | null> {
  if (!/^[a-f0-9]{64}$/i.test(token)) return null;

  let address: string | null = null;

  if (isRedisConfigured()) {
    const redis = await ensureRedis();
    if (redis) {
      const raw = await redis.get(`chat:session:${token}`);
      if (!raw) return null;
      try {
        address = (JSON.parse(raw) as { address?: string }).address ?? null;
      } catch {
        return null;
      }
    } else if (process.env.NODE_ENV === "production") {
      return null;
    }
  }

  if (!address) {
    const mem = memorySessions.get(token);
    if (!mem || mem.expiresAt <= Date.now()) {
      memorySessions.delete(token);
      return null;
    }
    address = mem.address;
  }

  try {
    const normalized = normalizeAddress(address);
    if (isBanned(normalized)) return null;
    if (expectedAddress && normalizeAddress(expectedAddress) !== normalized) {
      return null;
    }
    return normalized;
  } catch {
    return null;
  }
}

/** Test helper. */
export function resetMemoryChatAuth(): void {
  memoryNonces.clear();
  memorySessions.clear();
}

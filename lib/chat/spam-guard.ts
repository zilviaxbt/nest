/**
 * Spam guard — duplicate-message detection and temporary auto-mutes.
 *
 * Policy (owner ruling 2026-08-25, constants below):
 *  - the 3rd identical message inside 5 minutes is blocked;
 *  - 5 blocked messages (links or duplicates) inside 10 minutes earn a
 *    10-minute temp mute, enforced at the POST route.
 *
 * Strikes are only ever registered for AUTHENTICATED violations (after
 * resolveChatSession) — never off a claimed address — so nobody can mute a
 * wallet they don't hold by spamming its address.
 *
 * Storage follows lib/rate-limit's shape: Redis when configured (shared
 * across instances), capped in-memory fallback otherwise. Temp-mute checks
 * fail OPEN on Redis loss: a Redis outage must not 403 every chat user, and
 * the in-memory copy still covers the single-instance reality.
 */

import { ensureRedis, isRedisConfigured } from "@/lib/redis";
import { rateLimit } from "@/lib/rate-limit";

export const DUPLICATE_WINDOW_MS = 5 * 60_000;
export const DUPLICATE_ALLOWED_REPEATS = 2;
export const STRIKES_BEFORE_MUTE = 4; // the strike after these mutes
export const STRIKE_WINDOW_MS = 10 * 60_000;
export const TEMP_MUTE_MS = 10 * 60_000;

export const TEMP_MUTED_MESSAGE =
  "You're temporarily muted for spamming. Try again in a few minutes.";
export const DUPLICATE_BLOCKED_MESSAGE = "You've already sent that message.";

interface MemoryEntry {
  value: string;
  expiresAt: number;
}

const memory = new Map<string, MemoryEntry>();
const MAX_MEMORY_ENTRIES = 5000;

function memoryGet(key: string): string | null {
  const e = memory.get(key);
  if (!e) return null;
  if (e.expiresAt <= Date.now()) {
    memory.delete(key);
    return null;
  }
  return e.value;
}

function memorySet(key: string, value: string, ttlMs: number): void {
  if (memory.size >= MAX_MEMORY_ENTRIES) {
    const now = Date.now();
    for (const [k, e] of memory) if (e.expiresAt <= now) memory.delete(k);
    if (memory.size >= MAX_MEMORY_ENTRIES) {
      // Still full of live entries: drop soonest-to-expire first.
      const soonest = [...memory.entries()].sort((a, b) => a[1].expiresAt - b[1].expiresAt);
      for (const [k] of soonest.slice(0, memory.size - MAX_MEMORY_ENTRIES + 1000)) memory.delete(k);
    }
  }
  memory.set(key, { value, expiresAt: Date.now() + ttlMs });
}

async function kvGet(key: string): Promise<string | null> {
  if (isRedisConfigured()) {
    try {
      const redis = await ensureRedis();
      if (redis) return await redis.get(key);
    } catch {
      // fall through to memory
    }
  }
  return memoryGet(key);
}

async function kvSet(key: string, value: string, ttlMs: number): Promise<void> {
  if (isRedisConfigured()) {
    try {
      const redis = await ensureRedis();
      if (redis) {
        await redis.set(key, value, "PX", ttlMs);
        return;
      }
    } catch {
      // fall through to memory
    }
  }
  memorySet(key, value, ttlMs);
}

function muteKey(address: string): string {
  return `chat-tempmute:${address.toLowerCase()}`;
}

/** Is this wallet currently serving a spam temp-mute? Fails open. */
export async function isTempMuted(address: string): Promise<boolean> {
  return (await kvGet(muteKey(address))) !== null;
}

/**
 * Register one authenticated violation (blocked link, blocked duplicate).
 * Returns true when this strike crossed the threshold and a temp mute was
 * imposed — the caller should answer with TEMP_MUTED_MESSAGE.
 */
export async function registerSpamStrike(address: string): Promise<boolean> {
  const withinBudget = await rateLimit(
    `chat-strike:${address.toLowerCase()}`,
    STRIKES_BEFORE_MUTE,
    STRIKE_WINDOW_MS,
  );
  if (withinBudget) return false;
  await kvSet(muteKey(address), "1", TEMP_MUTE_MS);
  return true;
}

/**
 * Duplicate tracking: remembers the last message per wallet. Returns
 * "duplicate" when this exact text (case/whitespace-insensitively) has now
 * been repeated more than DUPLICATE_ALLOWED_REPEATS times in the window.
 */
export async function checkDuplicate(address: string, body: string): Promise<"ok" | "duplicate"> {
  const norm = body.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
  const key = `chat-lastmsg:${address.toLowerCase()}`;
  const prev = await kvGet(key);
  let count = 1;
  if (prev) {
    const sep = prev.indexOf("|");
    const prevCount = Number.parseInt(prev.slice(0, sep), 10) || 1;
    const prevNorm = prev.slice(sep + 1);
    if (prevNorm === norm) count = prevCount + 1;
  }
  await kvSet(key, `${count}|${norm}`, DUPLICATE_WINDOW_MS);
  return count > DUPLICATE_ALLOWED_REPEATS ? "duplicate" : "ok";
}

/** Tests only. */
export function resetSpamGuardMemory(): void {
  memory.clear();
}

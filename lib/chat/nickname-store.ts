/**
 * Chat nickname persistence: one unique nickname per wallet.
 * Redis when configured; JSON file fallback for local/dev.
 *
 * Server-only — do not import from client components.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";

import { getAddress, isAddress } from "viem";

import {
  nicknameUniqueKey,
  nicknameValidationMessage,
  validateChatNickname,
} from "@/lib/chat/nickname-reserved";
import { nestDataDir, nestDataFile } from "@/lib/moderation/store";
import { ensureRedis, isRedisConfigured } from "@/lib/redis";

function dataFile(): string {
  return nestDataFile("chat-nicknames.json");
}

export interface ChatNicknameRecord {
  address: `0x${string}`;
  nickname: string;
  updatedAt: number;
}

interface NicknameStoreFile {
  byAddress: Record<string, { nickname: string; updatedAt: number }>;
}

let writeChain: Promise<void> = Promise.resolve();

function normalizeAddress(address: string): `0x${string}` {
  if (!isAddress(address)) throw new Error("Invalid address");
  return getAddress(address);
}

function emptyFile(): NicknameStoreFile {
  return { byAddress: {} };
}

function loadFile(): NicknameStoreFile {
  const file = dataFile();
  if (!existsSync(file)) return emptyFile();
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as NicknameStoreFile;
    return {
      byAddress:
        parsed?.byAddress && typeof parsed.byAddress === "object" ? parsed.byAddress : {},
    };
  } catch {
    return emptyFile();
  }
}

function persistFile(data: NicknameStoreFile): void {
  const dir = nestDataDir();
  const file = dataFile();
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
  renameSync(tmp, file);
}

function withWriteLock<T>(fn: () => T): Promise<T> {
  const run = writeChain.then(fn);
  writeChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function redisAddrKey(address: string): string {
  return `chat:nick:addr:${address.toLowerCase()}`;
}

function redisNameKey(uniqueKey: string): string {
  return `chat:nick:name:${uniqueKey}`;
}

function recordFromFile(
  address: `0x${string}`,
  row: { nickname: string; updatedAt: number } | undefined,
): ChatNicknameRecord | null {
  if (!row?.nickname) return null;
  return { address, nickname: row.nickname, updatedAt: row.updatedAt };
}

async function getFromRedis(address: `0x${string}`): Promise<ChatNicknameRecord | null> {
  const redis = await ensureRedis();
  if (!redis) return null;
  const raw = await redis.get(redisAddrKey(address));
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { nickname?: string; updatedAt?: number };
    if (!parsed.nickname) return null;
    return {
      address,
      nickname: parsed.nickname,
      updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
    };
  } catch {
    return null;
  }
}

export async function getNicknameByAddress(address: string): Promise<ChatNicknameRecord | null> {
  const addr = normalizeAddress(address);

  if (isRedisConfigured()) {
    const fromRedis = await getFromRedis(addr);
    if (fromRedis) return fromRedis;
    if (process.env.NODE_ENV === "production") return null;
  }

  const file = loadFile();
  return recordFromFile(addr, file.byAddress[addr.toLowerCase()]);
}

export async function getNicknamesByAddresses(
  addresses: string[],
): Promise<Record<string, string>> {
  const unique: `0x${string}`[] = [];
  const seen = new Set<string>();
  for (const raw of addresses) {
    try {
      const addr = normalizeAddress(raw);
      const key = addr.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      unique.push(addr);
    } catch {
      /* skip invalid */
    }
  }

  const out: Record<string, string> = {};
  if (unique.length === 0) return out;

  if (isRedisConfigured()) {
    const redis = await ensureRedis();
    if (redis) {
      const keys = unique.map((a) => redisAddrKey(a));
      const rows = await redis.mget(...keys);
      rows.forEach((raw, i) => {
        if (!raw) return;
        try {
          const parsed = JSON.parse(raw) as { nickname?: string };
          if (parsed.nickname) out[unique[i].toLowerCase()] = parsed.nickname;
        } catch {
          /* skip */
        }
      });
      return out;
    }
    if (process.env.NODE_ENV === "production") return out;
  }

  const file = loadFile();
  for (const addr of unique) {
    const row = file.byAddress[addr.toLowerCase()];
    if (row?.nickname) out[addr.toLowerCase()] = row.nickname;
  }
  return out;
}

/**
 * Claim or change a nickname for an address. Enforces global uniqueness
 * (case-insensitive). Caller must already have verified wallet ownership.
 */
export async function claimChatNickname(
  address: string,
  rawNickname: string,
  options?: { bypassReserved?: boolean },
): Promise<ChatNicknameRecord> {
  const addr = normalizeAddress(address);
  const validated = validateChatNickname(rawNickname, {
    bypassReserved: options?.bypassReserved,
  });
  if (!validated.ok) {
    throw new Error(nicknameValidationMessage(validated));
  }

  const nickname = validated.nickname;
  const uniqueKey = nicknameUniqueKey(nickname);
  const updatedAt = Date.now();
  const record: ChatNicknameRecord = { address: addr, nickname, updatedAt };

  if (isRedisConfigured()) {
    const redis = await ensureRedis();
    if (redis) {
      const nameKey = redisNameKey(uniqueKey);
      const addrKey = redisAddrKey(addr);
      const existingOwner = await redis.get(nameKey);
      if (existingOwner && existingOwner.toLowerCase() !== addr.toLowerCase()) {
        throw new Error("Nickname is already taken");
      }

      const previousRaw = await redis.get(addrKey);
      let previousKey: string | null = null;
      if (previousRaw) {
        try {
          const prev = JSON.parse(previousRaw) as { nickname?: string };
          if (prev.nickname) previousKey = nicknameUniqueKey(prev.nickname);
        } catch {
          /* ignore */
        }
      }

      // Set name→address first (NX unless we already own it).
      if (!existingOwner) {
        const set = await redis.set(nameKey, addr, "NX");
        if (set !== "OK") {
          const raced = await redis.get(nameKey);
          if (!raced || raced.toLowerCase() !== addr.toLowerCase()) {
            throw new Error("Nickname is already taken");
          }
        }
      }

      await redis.set(addrKey, JSON.stringify({ nickname, updatedAt }));

      if (previousKey && previousKey !== uniqueKey) {
        const oldNameKey = redisNameKey(previousKey);
        const oldOwner = await redis.get(oldNameKey);
        if (oldOwner && oldOwner.toLowerCase() === addr.toLowerCase()) {
          await redis.del(oldNameKey);
        }
      }

      // Best-effort file mirror for local inspection.
      void withWriteLock(() => {
        const data = loadFile();
        data.byAddress[addr.toLowerCase()] = { nickname, updatedAt };
        persistFile(data);
      }).catch(() => undefined);

      return record;
    }
    if (process.env.NODE_ENV === "production") {
      throw new Error("Nickname storage unavailable");
    }
  }

  return withWriteLock(() => {
    const data = loadFile();
    for (const [otherAddr, row] of Object.entries(data.byAddress)) {
      if (otherAddr === addr.toLowerCase()) continue;
      if (nicknameUniqueKey(row.nickname) === uniqueKey) {
        throw new Error("Nickname is already taken");
      }
    }
    data.byAddress[addr.toLowerCase()] = { nickname, updatedAt };
    persistFile(data);
    return record;
  });
}

/** Test helper — clears the JSON file store only (not Redis). */
export function resetMemoryNicknameStore(): void {
  if (existsSync(dataFile())) {
    persistFile(emptyFile());
  }
}

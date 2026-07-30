/**
 * Moderation persistence: mod wallets and mute/ban restrictions.
 * Redis when configured; JSON file fallback for local/dev.
 *
 * The read side is synchronous all the way up to the chat write path
 * (`assertCanSpeakInChat` inside `appendChatMessage`), so it cannot await Redis.
 * Reads serve a process snapshot that is refreshed in the background, which is
 * why a restriction written on one replica takes up to CACHE_TTL_MS to apply on
 * the others. Writes always go through Redis, so nothing is lost.
 *
 * Server-only — do not import from client components.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { getAddress, isAddress } from "viem";

import type {
  ChatRestriction,
  ModerationStoreData,
  RestrictionKind,
  WalletModerationStatus,
} from "./types";
import { ensureRedis, isRedisConfigured } from "@/lib/redis";

let resolvedDataDir: string | null = null;

/**
 * Shared root for every JSON-backed store. `NEST_DATA_DIR` redirects them all
 * (tests point it at a temp dir so a test run can never touch live data).
 * Resolved on first use, not at import time, so a caller can set the env var
 * before the first read/write regardless of module evaluation order.
 */
export function nestDataDir(): string {
  if (resolvedDataDir === null) {
    const override = process.env.NEST_DATA_DIR?.trim();
    resolvedDataDir = override ? resolve(override) : join(process.cwd(), "data");
  }
  return resolvedDataDir;
}

/** Absolute path to a store file inside {@link nestDataDir}. */
export function nestDataFile(fileName: string): string {
  return join(nestDataDir(), fileName);
}

const REDIS_KEY = "moderation:store";
/** How long a synchronous read may serve the snapshot before refreshing it. */
const CACHE_TTL_MS = 5_000;

let writeChain: Promise<void> = Promise.resolve();
let cache: ModerationStoreData | null = null;
let cacheCheckedAt = 0;
/** Bumped by every local write so a slower background refresh cannot undo it. */
let writeVersion = 0;
let refreshInFlight: Promise<void> | null = null;
/** Redis is seeded from the legacy JSON file once per process. */
let seeded = false;

function dataFile(): string {
  return nestDataFile("moderation.json");
}

function emptyStore(): ModerationStoreData {
  return { modWallets: [], restrictions: [] };
}

function normalizeStore(parsed: ModerationStoreData): ModerationStoreData {
  const restrictions = Array.isArray(parsed.restrictions)
    ? parsed.restrictions.map((r) => ({
        address: r.address,
        // Legacy rows without kind were mute-only.
        kind: (r.kind === "ban" ? "ban" : "mute") as RestrictionKind,
        reason: r.reason ?? null,
        createdBy: r.createdBy,
        createdAt: r.createdAt,
      }))
    : [];
  return {
    modWallets: Array.isArray(parsed.modWallets) ? parsed.modWallets : [],
    restrictions,
  };
}

function loadFile(): ModerationStoreData {
  const file = dataFile();
  if (!existsSync(file)) return emptyStore();
  try {
    return normalizeStore(JSON.parse(readFileSync(file, "utf8")) as ModerationStoreData);
  } catch {
    return emptyStore();
  }
}

function persist(data: ModerationStoreData): void {
  const dir = nestDataDir();
  const file = dataFile();
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
  renameSync(tmp, file);
}

function withWriteLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = writeChain.then(fn);
  writeChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function cacheSnapshot(data: ModerationStoreData): void {
  cache = data;
  cacheCheckedAt = Date.now();
}

async function readFromRedis(): Promise<ModerationStoreData | null> {
  if (!isRedisConfigured()) return null;
  const redis = await ensureRedis();
  if (!redis) return null;

  const raw = await redis.get(REDIS_KEY);
  if (raw) {
    seeded = true;
    try {
      return normalizeStore(JSON.parse(raw) as ModerationStoreData);
    } catch {
      return null;
    }
  }

  // Nothing in Redis yet: adopt whatever the legacy file holds, once per process.
  const fromFile = loadFile();
  if (seeded) return fromFile;
  seeded = true;
  if (fromFile.modWallets.length > 0 || fromFile.restrictions.length > 0) {
    await redis.set(REDIS_KEY, JSON.stringify(fromFile), "NX");
  }
  return fromFile;
}

/** Authoritative copy: Redis when it answers, the mirror file otherwise. */
async function loadLatest(): Promise<ModerationStoreData> {
  return (await readFromRedis()) ?? loadFile();
}

function refresh(): Promise<void> {
  if (refreshInFlight) return refreshInFlight;
  const version = writeVersion;
  const run = loadLatest()
    .then((data) => {
      if (version === writeVersion) cacheSnapshot(data);
    })
    .catch(() => undefined)
    .finally(() => {
      // Back off even when the read failed, so a hot sync path cannot spin on
      // an unreachable Redis.
      cacheCheckedAt = Date.now();
      refreshInFlight = null;
    });
  refreshInFlight = run;
  return run;
}

function snapshot(): ModerationStoreData {
  const current = cache;
  if (current === null) {
    // First touch in this process: the file is the only copy readable
    // synchronously, and the refresh replaces it with the Redis copy.
    const seed = loadFile();
    cacheSnapshot(seed);
    void refresh();
    return seed;
  }
  if (Date.now() - cacheCheckedAt >= CACHE_TTL_MS) void refresh();
  return current;
}

async function commit(data: ModerationStoreData): Promise<void> {
  if (isRedisConfigured()) {
    const redis = await ensureRedis();
    if (redis) {
      await redis.set(REDIS_KEY, JSON.stringify(data));
      seeded = true;
      // Best-effort mirror to the legacy file for local inspection / fallback.
      try {
        persist(data);
      } catch {
        /* mirror only */
      }
      writeVersion += 1;
      cacheSnapshot(data);
      return;
    }
    if (process.env.NODE_ENV === "production") {
      throw new Error("Moderation storage unavailable");
    }
  }

  persist(data);
  writeVersion += 1;
  cacheSnapshot(data);
}

function normalizeAddress(address: string): string {
  if (!isAddress(address)) throw new Error("Invalid address");
  return getAddress(address as `0x${string}`);
}

export function listModWallets(): string[] {
  return snapshot().modWallets.map((a) => {
    try {
      return normalizeAddress(a);
    } catch {
      return a;
    }
  });
}

export function listRestrictions(): ChatRestriction[] {
  return [...snapshot().restrictions].sort((a, b) => b.createdAt - a.createdAt);
}

export function getRestriction(address: string): ChatRestriction | null {
  const target = normalizeAddress(address).toLowerCase();
  return snapshot().restrictions.find((r) => r.address.toLowerCase() === target) ?? null;
}

export function isBanned(address: string): boolean {
  try {
    return getRestriction(address)?.kind === "ban";
  } catch {
    return false;
  }
}

export function isMuted(address: string): boolean {
  try {
    return getRestriction(address)?.kind === "mute";
  } catch {
    return false;
  }
}

export function getWalletModerationStatus(address: string): WalletModerationStatus {
  const normalized = normalizeAddress(address);
  const row = getRestriction(normalized);
  return {
    address: normalized,
    muted: row?.kind === "mute",
    banned: row?.kind === "ban",
  };
}

/** Platform-wide: banned wallets cannot use Nest as themselves. */
export function assertNotBanned(address: string): void {
  if (isBanned(address)) {
    throw new Error("This wallet is banned from Nest");
  }
}

/** Mute blocks posting; ban also blocks posting (and everything else via assertNotBanned). */
export function assertCanSpeakInChat(address: string): void {
  assertNotBanned(address);
  if (isMuted(address)) {
    throw new Error("You are muted from chat");
  }
}

export async function setRestriction(input: {
  targetAddress: string;
  kind: RestrictionKind;
  createdBy: string;
  reason?: string | null;
}): Promise<ChatRestriction> {
  const address = normalizeAddress(input.targetAddress);
  const createdBy = normalizeAddress(input.createdBy);
  const reason = input.reason?.trim() ? input.reason.trim().slice(0, 200) : null;

  return withWriteLock(async () => {
    const data = await loadLatest();
    const next: ChatRestriction = {
      address,
      kind: input.kind,
      reason,
      createdBy,
      createdAt: Math.floor(Date.now() / 1000),
    };
    data.restrictions = [
      ...data.restrictions.filter((r) => r.address.toLowerCase() !== address.toLowerCase()),
      next,
    ];
    await commit(data);
    return next;
  });
}

export async function muteAddress(input: {
  targetAddress: string;
  createdBy: string;
  reason?: string | null;
}): Promise<ChatRestriction> {
  return setRestriction({ ...input, kind: "mute" });
}

export async function banAddress(input: {
  targetAddress: string;
  createdBy: string;
  reason?: string | null;
}): Promise<ChatRestriction> {
  return setRestriction({ ...input, kind: "ban" });
}

export async function clearRestriction(targetAddress: string): Promise<boolean> {
  const address = normalizeAddress(targetAddress);
  return withWriteLock(async () => {
    const data = await loadLatest();
    const before = data.restrictions.length;
    data.restrictions = data.restrictions.filter(
      (r) => r.address.toLowerCase() !== address.toLowerCase(),
    );
    if (data.restrictions.length === before) return false;
    await commit(data);
    return true;
  });
}

/**
 * Public profile persistence: one profile per wallet, address lowercased as key.
 * Redis when configured; JSON file fallback for local/dev — the same durability
 * idiom as lib/chat/nickname-store.ts.
 *
 * Dumb persistence only: validation, signature checks and NFT ownership checks
 * live in the API layer (app/api/profile).
 *
 * Server-only — do not import from client components.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";

import { getAddress, isAddress } from "viem";

import { nestDataDir, nestDataFile } from "@/lib/moderation/store";
import type { NftAvatar, ProfileClaimProof, PublicProfile } from "@/lib/profile/types";
import { ensureRedis, isRedisConfigured } from "@/lib/redis";

export type { NftAvatar, ProfileClaimProof, PublicProfile } from "@/lib/profile/types";

function dataFile(): string {
  return nestDataFile("profiles.json");
}

/** On-disk / in-Redis row. The claim proof rides alongside the public fields. */
interface StoredProfileRow {
  displayName: string;
  bio: string;
  /**
   * Ownership is verified at SAVE time only (a known v1 tradeoff): if the
   * wallet later sells the token, the profile keeps rendering it until the next
   * avatar edit — and the buyer can legitimately claim the same token, so two
   * profiles may briefly wear one NFT. Harmless (an avatar grants nothing), but
   * a lazy re-check on read (null the avatar when the index shows a different
   * owner and updatedAt is old) is the planned follow-up.
   */
  avatar: NftAvatar | null;
  claimedAt: number;
  updatedAt: number;
  proof?: ProfileClaimProof;
}

interface ProfileStoreFile {
  byAddress: Record<string, StoredProfileRow>;
}

let writeChain: Promise<void> = Promise.resolve();

function normalizeAddress(address: string): `0x${string}` {
  if (!isAddress(address)) throw new Error("Invalid address");
  return getAddress(address);
}

function emptyFile(): ProfileStoreFile {
  return { byAddress: {} };
}

function loadFile(): ProfileStoreFile {
  const file = dataFile();
  if (!existsSync(file)) return emptyFile();
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as ProfileStoreFile;
    return {
      byAddress:
        parsed?.byAddress && typeof parsed.byAddress === "object" ? parsed.byAddress : {},
    };
  } catch {
    return emptyFile();
  }
}

function persistFile(data: ProfileStoreFile): void {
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

function redisKey(address: string): string {
  return `profile:addr:${address.toLowerCase()}`;
}

function rowToProfile(address: `0x${string}`, row: StoredProfileRow | undefined): PublicProfile | null {
  if (!row?.displayName) return null;
  return {
    address,
    displayName: row.displayName,
    bio: row.bio ?? "",
    avatar: row.avatar ?? null,
    claimedAt: typeof row.claimedAt === "number" ? row.claimedAt : 0,
    updatedAt: typeof row.updatedAt === "number" ? row.updatedAt : 0,
  };
}

function parseRow(raw: string | null): StoredProfileRow | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as StoredProfileRow;
    return parsed && typeof parsed === "object" ? parsed : undefined;
  } catch {
    return undefined;
  }
}

async function getRow(addr: `0x${string}`): Promise<StoredProfileRow | undefined> {
  if (isRedisConfigured()) {
    const redis = await ensureRedis();
    if (redis) {
      const row = parseRow(await redis.get(redisKey(addr)));
      if (row) return row;
      if (process.env.NODE_ENV === "production") return undefined;
    } else if (process.env.NODE_ENV === "production") {
      return undefined;
    }
  }
  return loadFile().byAddress[addr.toLowerCase()];
}

async function putRow(addr: `0x${string}`, row: StoredProfileRow): Promise<void> {
  if (isRedisConfigured()) {
    const redis = await ensureRedis();
    if (redis) {
      await redis.set(redisKey(addr), JSON.stringify(row));
      // Best-effort file mirror for local inspection.
      void withWriteLock(() => {
        const data = loadFile();
        data.byAddress[addr.toLowerCase()] = row;
        persistFile(data);
      }).catch(() => undefined);
      return;
    }
    if (process.env.NODE_ENV === "production") {
      throw new Error("Profile storage unavailable");
    }
  }

  await withWriteLock(() => {
    const data = loadFile();
    data.byAddress[addr.toLowerCase()] = row;
    persistFile(data);
  });
}

/** Public profile for a wallet, or null when it has never been claimed. */
export async function getProfile(address: string): Promise<PublicProfile | null> {
  const addr = normalizeAddress(address);
  return rowToProfile(addr, await getRow(addr));
}

/**
 * Batch lookup for lists (holders, transactions, chat). Keys of the returned
 * map are LOWERCASED addresses; wallets without a profile are simply absent.
 */
export async function getProfiles(addresses: string[]): Promise<Map<string, PublicProfile>> {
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

  const out = new Map<string, PublicProfile>();
  if (unique.length === 0) return out;

  if (isRedisConfigured()) {
    const redis = await ensureRedis();
    if (redis) {
      const rows = await redis.mget(...unique.map((a) => redisKey(a)));
      rows.forEach((raw, i) => {
        const profile = rowToProfile(unique[i], parseRow(raw));
        if (profile) out.set(unique[i].toLowerCase(), profile);
      });
      return out;
    }
    if (process.env.NODE_ENV === "production") return out;
  }

  const file = loadFile();
  for (const addr of unique) {
    const profile = rowToProfile(addr, file.byAddress[addr.toLowerCase()]);
    if (profile) out.set(addr.toLowerCase(), profile);
  }
  return out;
}

/**
 * Create or replace a wallet's profile. Preserves any stored claim proof —
 * edits do not re-sign. Caller must already have authenticated the wallet.
 */
export async function saveProfile(profile: PublicProfile): Promise<void> {
  const addr = normalizeAddress(profile.address);
  const existing = await getRow(addr);
  await putRow(addr, {
    displayName: profile.displayName,
    bio: profile.bio,
    avatar: profile.avatar,
    claimedAt: profile.claimedAt,
    updatedAt: profile.updatedAt,
    ...(existing?.proof ? { proof: existing.proof } : {}),
  });
}

/** The signed claim message for a profile, for public re-verification. */
export async function getProfileClaimProof(address: string): Promise<ProfileClaimProof | null> {
  const addr = normalizeAddress(address);
  return (await getRow(addr))?.proof ?? null;
}

/** Attach the one-time claim signature to an already-saved profile. */
export async function saveProfileClaimProof(
  address: string,
  proof: ProfileClaimProof,
): Promise<void> {
  const addr = normalizeAddress(address);
  const existing = await getRow(addr);
  if (!existing) throw new Error("Profile not found");
  await putRow(addr, { ...existing, proof });
}

/** Test helper — clears the JSON file store only (not Redis). */
export function resetMemoryProfileStore(): void {
  if (existsSync(dataFile())) {
    persistFile(emptyFile());
  }
}

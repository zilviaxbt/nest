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
import { profileSlug } from "@/lib/profile/slug";
import type { NftAvatar, ProfileClaimProof, ProfileLinks, PublicProfile } from "@/lib/profile/types";
import { ensureRedis, isRedisConfigured } from "@/lib/redis";

export type { NftAvatar, ProfileClaimProof, ProfileLinks, PublicProfile } from "@/lib/profile/types";

/**
 * Thrown when a display name's slug is already owned by ANOTHER wallet.
 * The message is served to users verbatim (ProfileEditor surfaces API error
 * strings as-is), so it must stay clean and user-readable.
 */
export class ProfileNameTakenError extends Error {
  constructor() {
    super("That name is taken");
    this.name = "ProfileNameTakenError";
  }
}

function dataFile(): string {
  return nestDataFile("profiles.json");
}

/** On-disk / in-Redis row. The claim proof rides alongside the public fields. */
interface StoredProfileRow {
  displayName: string;
  bio: string;
  /**
   * Ownership is verified at SAVE time, then lazily re-checked on read once
   * the last check is ~6h old (lib/profile/avatar-recheck.ts): still-owned
   * avatars get `recheckedAt` stamped, sold ones are nulled via
   * {@link patchProfileAvatar}. Between checks a sold token can briefly render
   * on two profiles — harmless (an avatar grants nothing).
   */
  avatar: NftAvatar | null;
  claimedAt: number;
  updatedAt: number;
  /**
   * Owner-declared social handles (handles only — see ProfileLinks). Absent
   * on rows saved before the field existed; those stay valid as-is.
   */
  links?: ProfileLinks;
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

/** slug → lowercased owner address. The atomic arbiter for name uniqueness. */
function slugKey(slug: string): string {
  return `profile:slug:${slug}`;
}

/**
 * Sorted set of lowercased addresses scored by claimedAt, feeding the
 * directory listing. Maintained on save; nothing pre-dating it needs
 * migrating (no prod profiles worth keeping — same call as the slug index).
 */
const DIRECTORY_KEY = "profile:directory";

/**
 * Shape-check stored links on the way out: only non-empty string handles pass
 * (rows are written through API validation, but the store never trusts disk).
 */
function rowLinks(row: StoredProfileRow): ProfileLinks | undefined {
  const x = typeof row.links?.x === "string" && row.links.x ? row.links.x : undefined;
  const telegram =
    typeof row.links?.telegram === "string" && row.links.telegram ? row.links.telegram : undefined;
  if (!x && !telegram) return undefined;
  return { ...(x ? { x } : {}), ...(telegram ? { telegram } : {}) };
}

function rowToProfile(address: `0x${string}`, row: StoredProfileRow | undefined): PublicProfile | null {
  if (!row?.displayName) return null;
  const links = rowLinks(row);
  return {
    address,
    displayName: row.displayName,
    bio: row.bio ?? "",
    avatar: row.avatar ?? null,
    claimedAt: typeof row.claimedAt === "number" ? row.claimedAt : 0,
    updatedAt: typeof row.updatedAt === "number" ? row.updatedAt : 0,
    ...(links ? { links } : {}),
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
 *
 * Enforces case-insensitive display-name uniqueness via the slug index and
 * throws {@link ProfileNameTakenError} when the slug belongs to another
 * wallet. The check-and-set lives INSIDE the write path so two simultaneous
 * claims cannot both win. Names that slug to "" (all-emoji, non-Latin) are
 * valid but non-addressable: they skip uniqueness and get no vanity URL.
 */
export async function saveProfile(profile: PublicProfile, proof?: ProfileClaimProof): Promise<void> {
  const addr = normalizeAddress(profile.address);
  const addrLower = addr.toLowerCase();
  const slug = profileSlug(profile.displayName);

  if (isRedisConfigured()) {
    const redis = await ensureRedis();
    if (redis) {
      // Redis path: SET NX on the slug key is the atomic arbiter — exactly one
      // concurrent claimant's NX succeeds; the loser re-reads the key and, when
      // it is not theirs, gets "name taken". (Same idiom as claimChatNickname.)
      const existing = parseRow(await redis.get(redisKey(addr)));
      const oldSlug = existing ? profileSlug(existing.displayName) : "";

      let slugNewlyClaimed = false;
      if (slug) {
        const owner = await redis.get(slugKey(slug));
        if (owner && owner !== addrLower) throw new ProfileNameTakenError();
        if (!owner) {
          const set = await redis.set(slugKey(slug), addrLower, "NX");
          if (set !== "OK") {
            const raced = await redis.get(slugKey(slug));
            if (raced !== addrLower) throw new ProfileNameTakenError();
          } else {
            slugNewlyClaimed = true;
          }
        }
      }

      const row: StoredProfileRow = {
        displayName: profile.displayName,
        bio: profile.bio,
        avatar: profile.avatar,
        claimedAt: profile.claimedAt,
        updatedAt: profile.updatedAt,
        ...(profile.links ? { links: profile.links } : {}),
        ...(proof ? { proof } : existing?.proof ? { proof: existing.proof } : {}),
      };
      try {
        await redis.set(redisKey(addr), JSON.stringify(row));
      } catch (err) {
        // Don't strand the name: a slug claimed in THIS call whose profile row
        // failed to write would block the name for everyone while pointing at
        // no profile. (A same-wallet retry would self-heal — owner matches —
        // but the name must not depend on that retry ever happening.)
        if (slugNewlyClaimed) await redis.del(slugKey(slug)).catch(() => undefined);
        throw err;
      }
      await redis.zadd(DIRECTORY_KEY, row.claimedAt, addrLower);

      // Renames release the previous vanity slug — but only when we still own
      // it (a raced claimant may already hold it legitimately).
      if (oldSlug && oldSlug !== slug) {
        const oldOwner = await redis.get(slugKey(oldSlug));
        if (oldOwner === addrLower) await redis.del(slugKey(oldSlug));
      }

      // Best-effort file mirror for local inspection.
      void withWriteLock(() => {
        const data = loadFile();
        data.byAddress[addrLower] = row;
        persistFile(data);
      }).catch(() => undefined);
      return;
    }
    if (process.env.NODE_ENV === "production") {
      throw new Error("Profile storage unavailable");
    }
  }

  // JSON path: every mutation is chained through the module-level writeChain
  // promise (withWriteLock), so this check-and-set runs to completion before
  // any competing claim's check starts — the second claim always sees the
  // first one's row and loses. That serialization is enough because the JSON
  // store is by design single-process (local/dev fallback); multi-instance
  // production runs the Redis path above where SET NX arbitrates instead.
  // The slug "index" here is derived from the rows on each pass — nothing to
  // migrate, nothing that can drift; O(rows) is fine at launch scale.
  await withWriteLock(() => {
    const data = loadFile();
    if (slug) {
      for (const [otherAddr, row] of Object.entries(data.byAddress)) {
        if (otherAddr === addrLower) continue;
        if (row?.displayName && profileSlug(row.displayName) === slug) {
          throw new ProfileNameTakenError();
        }
      }
    }
    const existing = data.byAddress[addrLower];
    data.byAddress[addrLower] = {
      displayName: profile.displayName,
      bio: profile.bio,
      avatar: profile.avatar,
      claimedAt: profile.claimedAt,
      updatedAt: profile.updatedAt,
      ...(profile.links ? { links: profile.links } : {}),
      ...(proof ? { proof } : existing?.proof ? { proof: existing.proof } : {}),
    };
    persistFile(data);
  });
}

/**
 * Resolve a vanity name (raw display name or slug — both normalize the same
 * way) to its claimed profile. Empty slugs are non-addressable → null.
 */
export async function getProfileByName(name: string): Promise<PublicProfile | null> {
  const slug = profileSlug(name);
  if (!slug) return null;

  if (isRedisConfigured()) {
    const redis = await ensureRedis();
    if (redis) {
      const owner = await redis.get(slugKey(slug));
      if (owner && isAddress(owner)) {
        const addr = getAddress(owner);
        const profile = rowToProfile(addr, parseRow(await redis.get(redisKey(addr))));
        if (profile) return profile;
      }
      if (process.env.NODE_ENV === "production") return null;
    } else if (process.env.NODE_ENV === "production") {
      return null;
    }
  }

  // JSON path: scan the rows (the derived index — see saveProfile).
  const data = loadFile();
  for (const [addrLower, row] of Object.entries(data.byAddress)) {
    if (!row?.displayName || profileSlug(row.displayName) !== slug) continue;
    if (!isAddress(addrLower)) continue;
    return rowToProfile(getAddress(addrLower), row);
  }
  return null;
}

/**
 * Recently-claimed profiles (claimedAt desc) for the public directory.
 *
 * Scale note: the JSON path loads and sorts EVERY row per call — fine for a
 * launch-scale profile count (hundreds); past that, the Redis path's
 * claimedAt-scored zset is the real index and the JSON store should grow a
 * persisted one (or be retired) before it matters.
 */
export async function listProfiles(options: {
  limit: number;
  offset: number;
}): Promise<{ items: PublicProfile[]; total: number }> {
  const limit = Math.max(0, Math.floor(options.limit));
  const offset = Math.max(0, Math.floor(options.offset));

  if (isRedisConfigured()) {
    const redis = await ensureRedis();
    if (redis) {
      const total = await redis.zcard(DIRECTORY_KEY);
      if (total === 0 || limit === 0) return { items: [], total };
      const members = await redis.zrevrange(DIRECTORY_KEY, offset, offset + limit - 1);
      const valid = members.filter((m): m is string => typeof m === "string" && isAddress(m));
      if (valid.length === 0) return { items: [], total };
      const rows = await redis.mget(...valid.map((m) => redisKey(m)));
      const items: PublicProfile[] = [];
      rows.forEach((raw, i) => {
        const profile = rowToProfile(getAddress(valid[i]), parseRow(raw));
        if (profile) items.push(profile);
      });
      return { items, total };
    }
    if (process.env.NODE_ENV === "production") return { items: [], total: 0 };
  }

  const data = loadFile();
  const all: PublicProfile[] = [];
  for (const [addrLower, row] of Object.entries(data.byAddress)) {
    if (!isAddress(addrLower)) continue;
    const profile = rowToProfile(getAddress(addrLower), row);
    if (profile) all.push(profile);
  }
  // claimedAt desc; address tiebreak keeps paging deterministic.
  all.sort((a, b) => b.claimedAt - a.claimedAt || a.address.localeCompare(b.address));
  return { items: all.slice(offset, offset + limit), total: all.length };
}

/**
 * Persist ONLY the avatar field — the lazy ownership re-check's write path
 * (stamp recheckedAt, or null a sold avatar). Deliberately NOT saveProfile:
 * a hygiene write must not re-run name uniqueness nor resurrect name/bio
 * fields read before a concurrent edit. No-op when the profile has vanished.
 *
 * Redis path: the row is read, checked and patched here, and the script writes
 * it back only while the stored row is still byte for byte the one that was
 * read, so a save that lands in between wins and the patch is not applied.
 * The script never decodes the row: Redis's lua-cjson rejects the escaped lone
 * surrogate that JSON.stringify writes for one, so a bio or name holding one
 * made every re-check fail and kept a sold avatar on the profile.
 */
const SET_IF_UNCHANGED_LUA = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[2])
return 1
`;

function sameExpectedAvatar(current: NftAvatar | null, expected: NftAvatar): boolean {
  return current !== null && current.contract.toLowerCase() === expected.contract.toLowerCase() &&
    current.tokenId === expected.tokenId && current.imageUrl === expected.imageUrl &&
    current.recheckedAt === expected.recheckedAt;
}

export async function patchProfileAvatar(
  address: string,
  avatar: NftAvatar | null,
  expectedAvatar: NftAvatar,
): Promise<boolean> {
  const addr = normalizeAddress(address);
  const addrLower = addr.toLowerCase();

  if (isRedisConfigured()) {
    const redis = await ensureRedis();
    if (redis) {
      const raw = await redis.get(redisKey(addr));
      const row = parseRow(raw);
      if (!raw || !row || !sameExpectedAvatar(row.avatar ?? null, expectedAvatar)) return false;
      const applied = Number(await redis.eval(SET_IF_UNCHANGED_LUA, 1, redisKey(addr),
        raw, JSON.stringify({ ...row, avatar }))) === 1;
      if (!applied) return false;
      void withWriteLock(() => {
        const data = loadFile();
        const existing = data.byAddress[addrLower];
        if (!existing || !sameExpectedAvatar(existing.avatar, expectedAvatar)) return;
        existing.avatar = avatar;
        persistFile(data);
      }).catch(() => undefined);
      return true;
    }
    if (process.env.NODE_ENV === "production") {
      throw new Error("Profile storage unavailable");
    }
  }

  return withWriteLock(() => {
    const data = loadFile();
    const existing = data.byAddress[addrLower];
    if (!existing || !sameExpectedAvatar(existing.avatar, expectedAvatar)) return false;
    existing.avatar = avatar;
    persistFile(data);
    return true;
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

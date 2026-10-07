/**
 * Social persistence: DM privacy settings, the friend graph and friend requests.
 * Redis when configured; JSON file fallback for local/dev.
 *
 * `canReceiveDmFrom` is synchronous because it sits under the chat write path
 * via `canPostToDmRoom`, so the synchronous readers serve a process snapshot
 * that is refreshed in the background: a change made on one replica lands on the
 * others within CACHE_TTL_MS. Writes always go through Redis, so nothing is lost.
 *
 * Server-only — do not import from client components.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";

import type {
  FriendRequest,
  FriendsStatusResponse,
  Friendship,
  MessagePrivacy,
  SocialStoreData,
  UserSocialSettings,
} from "./types";
import { normalizeSocialAddress } from "./dm";
import { nestDataDir, nestDataFile } from "@/lib/moderation/store";
import { ensureRedis, isRedisConfigured } from "@/lib/redis";

const DEFAULT_MESSAGE_PRIVACY: MessagePrivacy = "everyone";

const REDIS_KEY = "social:store";
/** How long a synchronous read may serve the snapshot before refreshing it. */
const CACHE_TTL_MS = 5_000;
/** Unanswered friend requests expire after this; answered ones are dropped on write. */
const REQUEST_TTL_SECONDS = 30 * 86_400;
/** Per sender (refused past it) and per recipient (oldest evicted past it). */
export const MAX_PENDING_FRIEND_REQUESTS = 100;
/** Bound on the whole store, which is one blob re-read on every refresh (evicts past it). */
const MAX_GLOBAL_FRIEND_REQUESTS = 10_000;
/** The bound logs at most once a minute per process, so a flood cannot flood the log too. */
const GLOBAL_CAP_LOG_INTERVAL_MS = 60_000;
let globalCapLoggedAt = 0;

function pendingRequests(rows: FriendRequest[]): FriendRequest[] {
  const cutoff = Math.floor(Date.now() / 1000) - REQUEST_TTL_SECONDS;
  return rows.filter((request) => request.status === "pending" && request.createdAt >= cutoff);
}

/**
 * The request a full store gives up to admit a new one: the oldest pending
 * request of whichever sender holds the most. Refusing at the cap would let one
 * flood of throwaway wallets, each at its sender cap, refuse every request on
 * the site for the 30 days its rows take to expire. This way the flood's own
 * rows make the room, and a wallet holding a few requests keeps them.
 */
function storeEvictionVictim(rows: FriendRequest[]): { victim: FriendRequest; held: number } | null {
  const held = new Map<string, number>();
  for (const r of rows) {
    const sender = r.fromAddress.toLowerCase();
    held.set(sender, (held.get(sender) ?? 0) + 1);
  }
  let best: { victim: FriendRequest; held: number } | null = null;
  for (const r of rows) {
    const count = held.get(r.fromAddress.toLowerCase()) ?? 0;
    if (!best || count > best.held || (count === best.held && r.createdAt < best.victim.createdAt)) {
      best = { victim: r, held: count };
    }
  }
  return best;
}

let writeChain: Promise<void> = Promise.resolve();
let cache: SocialStoreData | null = null;
let cacheCheckedAt = 0;
/** Bumped by every local write so a slower background refresh cannot undo it. */
let writeVersion = 0;
let refreshInFlight: Promise<void> | null = null;
/** Redis is seeded from the legacy JSON file once per process. */
let seeded = false;

function dataFile(): string {
  return nestDataFile("social.json");
}

function emptyStore(): SocialStoreData {
  return { settings: [], friendships: [], friendRequests: [] };
}

function normalizeStore(parsed: SocialStoreData): SocialStoreData {
  return {
    settings: Array.isArray(parsed.settings) ? parsed.settings : [],
    friendships: Array.isArray(parsed.friendships) ? parsed.friendships : [],
    friendRequests: pendingRequests(Array.isArray(parsed.friendRequests) ? parsed.friendRequests : []),
  };
}

function loadFile(): SocialStoreData {
  const file = dataFile();
  if (!existsSync(file)) return emptyStore();
  try {
    return normalizeStore(JSON.parse(readFileSync(file, "utf8")) as SocialStoreData);
  } catch {
    return emptyStore();
  }
}

function persist(data: SocialStoreData): void {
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

function cacheSnapshot(data: SocialStoreData): void {
  cache = data;
  cacheCheckedAt = Date.now();
}

async function readFromRedis(): Promise<SocialStoreData | null> {
  if (!isRedisConfigured()) return null;
  const redis = await ensureRedis();
  if (!redis) return null;

  const raw = await redis.get(REDIS_KEY);
  if (raw) {
    seeded = true;
    try {
      return normalizeStore(JSON.parse(raw) as SocialStoreData);
    } catch {
      return null;
    }
  }

  // Nothing in Redis yet: adopt whatever the legacy file holds, once per process.
  const fromFile = loadFile();
  if (seeded) return fromFile;
  seeded = true;
  if (
    fromFile.settings.length > 0 ||
    fromFile.friendships.length > 0 ||
    fromFile.friendRequests.length > 0
  ) {
    await redis.set(REDIS_KEY, JSON.stringify(fromFile), "NX");
  }
  return fromFile;
}

/** Authoritative copy: Redis when it answers, the mirror file otherwise. */
async function loadLatest(): Promise<SocialStoreData> {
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

function snapshot(): SocialStoreData {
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

async function commit(data: SocialStoreData): Promise<void> {
  data.friendRequests = pendingRequests(data.friendRequests);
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
      throw new Error("Friends storage unavailable");
    }
  }

  persist(data);
  writeVersion += 1;
  cacheSnapshot(data);
}

function getSettingsRecord(data: SocialStoreData, address: string): UserSocialSettings {
  const normalized = normalizeSocialAddress(address);
  const existing = data.settings.find((s) => s.address.toLowerCase() === normalized.toLowerCase());
  if (existing) return existing;
  return {
    address: normalized,
    messagePrivacy: DEFAULT_MESSAGE_PRIVACY,
    updatedAt: Math.floor(Date.now() / 1000),
  };
}

/** Both addresses already lowercased. */
function hasFriendship(data: SocialStoreData, a: string, b: string): boolean {
  return data.friendships.some(
    (f) =>
      (f.userA.toLowerCase() === a && f.userB.toLowerCase() === b) ||
      (f.userA.toLowerCase() === b && f.userB.toLowerCase() === a),
  );
}

export function getUserSettings(address: string): UserSocialSettings {
  return getSettingsRecord(snapshot(), address);
}

export function areFriends(addressA: string, addressB: string): boolean {
  const a = normalizeSocialAddress(addressA).toLowerCase();
  const b = normalizeSocialAddress(addressB).toLowerCase();
  if (a === b) return false;
  return hasFriendship(snapshot(), a, b);
}

export function canReceiveDmFrom(recipientAddress: string, senderAddress: string): boolean {
  const recipient = normalizeSocialAddress(recipientAddress);
  const sender = normalizeSocialAddress(senderAddress);
  if (recipient.toLowerCase() === sender.toLowerCase()) return false;

  const settings = getUserSettings(recipient);
  if (settings.messagePrivacy === "friends_only") {
    return areFriends(recipient, sender);
  }
  return true;
}

function buildFriendsStatus(data: SocialStoreData, address: string): FriendsStatusResponse {
  const normalized = normalizeSocialAddress(address);
  const settings = getSettingsRecord(data, normalized);

  const friends = data.friendships
    .filter(
      (f) =>
        f.userA.toLowerCase() === normalized.toLowerCase() ||
        f.userB.toLowerCase() === normalized.toLowerCase(),
    )
    .map((f) => {
      const peer =
        f.userA.toLowerCase() === normalized.toLowerCase() ? f.userB : f.userA;
      return { address: peer, friendsSince: f.createdAt };
    })
    .sort((a, b) => a.address.localeCompare(b.address));

  const incomingRequests = data.friendRequests.filter(
    (r) => r.status === "pending" && r.toAddress.toLowerCase() === normalized.toLowerCase(),
  );
  const outgoingRequests = data.friendRequests.filter(
    (r) => r.status === "pending" && r.fromAddress.toLowerCase() === normalized.toLowerCase(),
  );

  return { settings, friends, incomingRequests, outgoingRequests };
}

export function getFriendsStatus(address: string): FriendsStatusResponse {
  return buildFriendsStatus(snapshot(), address);
}

export async function updateUserSettings(
  address: string,
  messagePrivacy: MessagePrivacy,
): Promise<UserSocialSettings> {
  const normalized = normalizeSocialAddress(address);
  if (messagePrivacy !== "everyone" && messagePrivacy !== "friends_only") {
    throw new Error("Invalid message privacy setting");
  }

  return withWriteLock(async () => {
    const data = await loadLatest();
    const next: UserSocialSettings = {
      address: normalized,
      messagePrivacy,
      updatedAt: Math.floor(Date.now() / 1000),
    };
    data.settings = [
      ...data.settings.filter((s) => s.address.toLowerCase() !== normalized.toLowerCase()),
      next,
    ];
    await commit(data);
    return next;
  });
}

export async function sendFriendRequest(fromAddress: string, toAddress: string): Promise<FriendRequest> {
  const from = normalizeSocialAddress(fromAddress);
  const to = normalizeSocialAddress(toAddress);
  if (from.toLowerCase() === to.toLowerCase()) throw new Error("Cannot add yourself");

  return withWriteLock(async () => {
    const data = await loadLatest();
    if (hasFriendship(data, from.toLowerCase(), to.toLowerCase())) throw new Error("Already friends");

    const reversePending = data.friendRequests.find(
      (r) =>
        r.status === "pending" &&
        r.fromAddress.toLowerCase() === to.toLowerCase() &&
        r.toAddress.toLowerCase() === from.toLowerCase(),
    );
    if (reversePending) {
      throw new Error("They already sent you a request — accept it instead");
    }

    const existing = data.friendRequests.find(
      (r) =>
        r.status === "pending" &&
        r.fromAddress.toLowerCase() === from.toLowerCase() &&
        r.toAddress.toLowerCase() === to.toLowerCase(),
    );
    if (existing) throw new Error("Friend request already pending");
    const sentPending = data.friendRequests.filter(
      (r) => r.status === "pending" && r.fromAddress.toLowerCase() === from.toLowerCase(),
    ).length;
    if (sentPending >= MAX_PENDING_FRIEND_REQUESTS) throw new Error("Too many pending friend requests");
    // Per-recipient flood bound, as in lib/chat/dm-request-store.ts: wallets are
    // free to mint, so refusing past the cap would let a sybil swarm lock a
    // victim's inbox. Past the cap the OLDEST pending request to this recipient
    // is evicted instead, which its sender sees exactly like a decline.
    const pendingForRecipient = data.friendRequests
      .filter((r) => r.status === "pending" && r.toAddress.toLowerCase() === to.toLowerCase())
      .sort((a, b) => a.createdAt - b.createdAt);
    if (pendingForRecipient.length >= MAX_PENDING_FRIEND_REQUESTS) {
      const oldest = pendingForRecipient[0]!;
      data.friendRequests = data.friendRequests.filter((r) => r.id !== oldest.id);
    }
    // Store bound, checked after the inbox eviction, which may already have made
    // room. See storeEvictionVictim: a full store makes room instead of growing.
    if (data.friendRequests.length >= MAX_GLOBAL_FRIEND_REQUESTS) {
      const evicted = storeEvictionVictim(data.friendRequests);
      if (evicted) {
        if (Date.now() - globalCapLoggedAt >= GLOBAL_CAP_LOG_INTERVAL_MS) {
          globalCapLoggedAt = Date.now();
          console.error(
            `[social] ${data.friendRequests.length} pending friend requests reached the ` +
              `${MAX_GLOBAL_FRIEND_REQUESTS} store cap; making room by dropping the oldest request of ` +
              `${evicted.victim.fromAddress}, which holds ${evicted.held}`,
          );
        }
        data.friendRequests = data.friendRequests.filter((r) => r.id !== evicted.victim.id);
      }
    }

    const request: FriendRequest = {
      id: randomUUID(),
      fromAddress: from,
      toAddress: to,
      createdAt: Math.floor(Date.now() / 1000),
      status: "pending",
    };
    data.friendRequests.push(request);
    await commit(data);
    return request;
  });
}

function addFriendship(data: SocialStoreData, userA: string, userB: string): Friendship {
  const a = normalizeSocialAddress(userA);
  const b = normalizeSocialAddress(userB);
  const friendship: Friendship = {
    id: randomUUID(),
    userA: a,
    userB: b,
    createdAt: Math.floor(Date.now() / 1000),
  };
  data.friendships.push(friendship);
  return friendship;
}

export async function respondToFriendRequest(
  address: string,
  requestId: string,
  accept: boolean,
): Promise<FriendsStatusResponse | null> {
  const normalized = normalizeSocialAddress(address);

  return withWriteLock(async () => {
    const data = await loadLatest();
    const request = data.friendRequests.find((r) => r.id === requestId);
    if (!request) throw new Error("Friend request not found");
    if (request.toAddress.toLowerCase() !== normalized.toLowerCase()) {
      throw new Error("Not authorized");
    }
    if (request.status !== "pending") throw new Error("Friend request is no longer pending");

    request.status = accept ? "accepted" : "declined";
    if (accept) {
      if (
        !hasFriendship(data, request.fromAddress.toLowerCase(), request.toAddress.toLowerCase())
      ) {
        addFriendship(data, request.fromAddress, request.toAddress);
      }
    }
    await commit(data);
    return accept ? buildFriendsStatus(data, normalized) : null;
  });
}

export async function removeFriend(address: string, friendAddress: string): Promise<void> {
  const normalized = normalizeSocialAddress(address);
  const friend = normalizeSocialAddress(friendAddress);

  return withWriteLock(async () => {
    const data = await loadLatest();
    const before = data.friendships.length;
    data.friendships = data.friendships.filter(
      (f) =>
        !(
          (f.userA.toLowerCase() === normalized.toLowerCase() &&
            f.userB.toLowerCase() === friend.toLowerCase()) ||
          (f.userB.toLowerCase() === normalized.toLowerCase() &&
            f.userA.toLowerCase() === friend.toLowerCase())
        ),
    );
    if (data.friendships.length === before) throw new Error("Not friends with that wallet");
    await commit(data);
  });
}

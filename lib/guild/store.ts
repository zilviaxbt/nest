/**
 * Guild persistence: guilds, invites and join requests.
 * Redis when configured; JSON file fallback for local/dev.
 *
 * `isGuildMember` is synchronous because it sits under the chat write path via
 * `canPostToGuildRoom`, so the synchronous readers serve a process snapshot that
 * is refreshed in the background: a membership change made on one replica lands
 * on the others within CACHE_TTL_MS. Everything already asynchronous
 * (`getGuildStatus` and the mutations) reads the authoritative copy directly.
 *
 * Server-only — do not import from client components.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";

import type {
  Guild,
  GuildInvite,
  GuildJoinRequest,
  GuildMemberView,
  GuildPublicSummary,
  GuildStatusResponse,
  GuildStoreData,
} from "./types";
import { GUILD_MAX_MEMBERS, GUILD_MAX_NAME_LENGTH, GUILD_MIN_NEST_USD } from "./constants";
import { checkGuildCreateEligibility, normalizeGuildAddress } from "./eligibility";
import { guildChatRoomId } from "./chat";
import { nestDataDir, nestDataFile } from "@/lib/moderation/store";
import { ensureRedis, isRedisConfigured } from "@/lib/redis";

const REDIS_KEY = "guild:store";
/** How long a synchronous read may serve the snapshot before refreshing it. */
const CACHE_TTL_MS = 5_000;
const REQUEST_TTL_SECONDS = 30 * 86_400;
export const MAX_PENDING_GUILD_REQUESTS = 100;
const MAX_GLOBAL_GUILD_REQUESTS = 10_000;
const MAX_JOIN_REQUESTS_PER_WALLET = 10;

function pendingRows<T extends { status: string; createdAt: number }>(rows: T[]): T[] {
  const cutoff = Math.floor(Date.now() / 1000) - REQUEST_TTL_SECONDS;
  return rows.filter((row) => row.status === "pending" && row.createdAt >= cutoff);
}

let writeChain: Promise<void> = Promise.resolve();
let cache: GuildStoreData | null = null;
let cacheCheckedAt = 0;
/** Bumped by every local write so a slower background refresh cannot undo it. */
let writeVersion = 0;
let refreshInFlight: Promise<void> | null = null;
/** Redis is seeded from the legacy JSON file once per process. */
let seeded = false;

function dataFile(): string {
  return nestDataFile("guilds.json");
}

function emptyStore(): GuildStoreData {
  return { guilds: [], invites: [], joinRequests: [] };
}

function normalizeStore(parsed: GuildStoreData): GuildStoreData {
  return {
    guilds: Array.isArray(parsed.guilds) ? parsed.guilds : [],
    invites: pendingRows(Array.isArray(parsed.invites) ? parsed.invites : []),
    joinRequests: pendingRows(Array.isArray(parsed.joinRequests) ? parsed.joinRequests : []),
  };
}

function loadFile(): GuildStoreData {
  const file = dataFile();
  if (!existsSync(file)) return emptyStore();
  try {
    return normalizeStore(JSON.parse(readFileSync(file, "utf8")) as GuildStoreData);
  } catch {
    return emptyStore();
  }
}

function persist(data: GuildStoreData): void {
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

function cacheSnapshot(data: GuildStoreData): void {
  cache = data;
  cacheCheckedAt = Date.now();
}

async function readFromRedis(): Promise<GuildStoreData | null> {
  if (!isRedisConfigured()) return null;
  const redis = await ensureRedis();
  if (!redis) return null;

  const raw = await redis.get(REDIS_KEY);
  if (raw) {
    seeded = true;
    try {
      return normalizeStore(JSON.parse(raw) as GuildStoreData);
    } catch {
      return null;
    }
  }

  // Nothing in Redis yet: adopt whatever the legacy file holds, once per process.
  const fromFile = loadFile();
  if (seeded) return fromFile;
  seeded = true;
  if (fromFile.guilds.length > 0 || fromFile.invites.length > 0 || fromFile.joinRequests.length > 0) {
    await redis.set(REDIS_KEY, JSON.stringify(fromFile), "NX");
  }
  return fromFile;
}

/** Authoritative copy: Redis when it answers, the mirror file otherwise. */
async function loadLatest(): Promise<GuildStoreData> {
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

function snapshot(): GuildStoreData {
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

async function commit(data: GuildStoreData): Promise<void> {
  data.invites = pendingRows(data.invites);
  data.joinRequests = pendingRows(data.joinRequests);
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
      throw new Error("Guild storage unavailable");
    }
  }

  persist(data);
  writeVersion += 1;
  cacheSnapshot(data);
}

function normalizeName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) throw new Error("Guild name is required");
  if (trimmed.length > GUILD_MAX_NAME_LENGTH) {
    throw new Error(`Guild name must be at most ${GUILD_MAX_NAME_LENGTH} characters`);
  }
  return trimmed;
}

function findGuild(data: GuildStoreData, guildId: string): Guild | undefined {
  return data.guilds.find((g) => g.id === guildId);
}

function findMemberGuild(data: GuildStoreData, address: string): Guild | undefined {
  return data.guilds.find((g) => g.members.some((m) => m.toLowerCase() === address.toLowerCase()));
}

function toMemberView(guild: Guild, address: string): GuildMemberView {
  return {
    guild,
    isFounder: guild.createdBy.toLowerCase() === address.toLowerCase(),
    chatRoomId: guildChatRoomId(guild.id),
  };
}

export function getGuildForMember(address: string): Guild | null {
  const normalized = normalizeGuildAddress(address);
  return findMemberGuild(snapshot(), normalized) ?? null;
}

export function isGuildMember(guildId: string, address: string): boolean {
  const normalized = normalizeGuildAddress(address);
  const guild = findGuild(snapshot(), guildId);
  if (!guild) return false;
  return guild.members.some((m) => m.toLowerCase() === normalized.toLowerCase());
}

export function searchGuilds(query: string, limit = 20): GuildPublicSummary[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  return snapshot()
    .guilds.filter((g) => g.name.toLowerCase().includes(q))
    .slice(0, limit)
    .map((g) => ({ id: g.id, name: g.name, memberCount: g.members.length }));
}

/** Full guild directory (moderator tooling). */
export function listGuilds(limit = 200): GuildPublicSummary[] {
  return snapshot()
    .guilds.slice()
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, Math.min(Math.max(limit, 1), 500))
    .map((g) => ({ id: g.id, name: g.name, memberCount: g.members.length }));
}

export async function getGuildStatus(address: string): Promise<GuildStatusResponse> {
  const normalized = normalizeGuildAddress(address);
  const eligibility = await checkGuildCreateEligibility(normalized);
  const data = await loadLatest();
  const guild = findMemberGuild(data, normalized) ?? null;

  const pendingInvites = data.invites
    .filter((i) => i.status === "pending" && i.toAddress.toLowerCase() === normalized.toLowerCase())
    .map((i) => ({
      ...i,
      guildName: findGuild(data, i.guildId)?.name ?? "Unknown guild",
    }));

  const sentInvites = guild
    ? data.invites
        .filter(
          (i) =>
            i.status === "pending" &&
            i.guildId === guild.id &&
            i.fromAddress.toLowerCase() === normalized.toLowerCase(),
        )
        .map((i) => ({
          ...i,
          guildName: guild.name,
          toAddress: i.toAddress,
        }))
    : [];

  const pendingJoinRequests = guild && guild.createdBy.toLowerCase() === normalized.toLowerCase()
    ? data.joinRequests
        .filter((r) => r.status === "pending" && r.guildId === guild.id)
        .map((r) => ({
          ...r,
          guildName: guild.name,
          fromAddress: r.fromAddress,
        }))
    : [];

  const myJoinRequests = data.joinRequests
    .filter((r) => r.status === "pending" && r.fromAddress.toLowerCase() === normalized.toLowerCase())
    .map((r) => ({
      ...r,
      guildName: findGuild(data, r.guildId)?.name ?? "Unknown guild",
    }));

  return {
    eligibleToCreate: eligibility.eligible && !guild && !data.guilds.some((g) => g.createdBy.toLowerCase() === normalized.toLowerCase()),
    holdingUsd: eligibility.holdingUsd,
    requiredUsd: eligibility.requiredUsd,
    devBypass: eligibility.devBypass,
    guild: guild ? toMemberView(guild, normalized) : null,
    pendingInvites,
    sentInvites,
    pendingJoinRequests,
    myJoinRequests,
  };
}

export async function createGuild(address: string, name: string): Promise<GuildMemberView> {
  const normalized = normalizeGuildAddress(address);
  const guildName = normalizeName(name);
  const eligibility = await checkGuildCreateEligibility(normalized);
  if (!eligibility.eligible) {
    throw new Error(`Hold at least $${GUILD_MIN_NEST_USD} in $NEST to create a guild`);
  }

  return withWriteLock(async () => {
    const data = await loadLatest();
    if (findMemberGuild(data, normalized)) throw new Error("Leave your current guild first");
    if (data.guilds.some((g) => g.createdBy.toLowerCase() === normalized.toLowerCase())) {
      throw new Error("You already created a guild");
    }
    if (data.guilds.some((g) => g.name.toLowerCase() === guildName.toLowerCase())) {
      throw new Error("A guild with that name already exists");
    }

    const guild: Guild = {
      id: randomUUID(),
      name: guildName,
      createdBy: normalized,
      createdAt: Math.floor(Date.now() / 1000),
      members: [normalized],
    };
    data.guilds.push(guild);
    await commit(data);
    return toMemberView(guild, normalized);
  });
}

export async function inviteToGuild(
  fromAddress: string,
  guildId: string,
  toAddress: string,
): Promise<GuildInvite> {
  const from = normalizeGuildAddress(fromAddress);
  const to = normalizeGuildAddress(toAddress);
  if (from.toLowerCase() === to.toLowerCase()) throw new Error("Cannot invite yourself");

  return withWriteLock(async () => {
    const data = await loadLatest();
    const guild = findGuild(data, guildId);
    if (!guild) throw new Error("Guild not found");
    if (guild.createdBy.toLowerCase() !== from.toLowerCase()) {
      throw new Error("Only the guild founder can send invites");
    }
    if (guild.members.length >= GUILD_MAX_MEMBERS) throw new Error("Guild is full");
    if (findMemberGuild(data, to)) throw new Error("That wallet is already in a guild");

    const existing = data.invites.find(
      (i) =>
        i.status === "pending" &&
        i.guildId === guildId &&
        i.toAddress.toLowerCase() === to.toLowerCase(),
    );
    if (existing) throw new Error("An invite is already pending for that wallet");
    if (data.invites.length >= MAX_GLOBAL_GUILD_REQUESTS ||
      data.invites.filter((i) => i.guildId === guildId).length >= MAX_PENDING_GUILD_REQUESTS ||
      data.invites.filter((i) => i.toAddress.toLowerCase() === to.toLowerCase()).length >= MAX_PENDING_GUILD_REQUESTS) {
      throw new Error("Too many pending guild invites");
    }

    const invite: GuildInvite = {
      id: randomUUID(),
      guildId,
      toAddress: to,
      fromAddress: from,
      createdAt: Math.floor(Date.now() / 1000),
      status: "pending",
    };
    data.invites.push(invite);
    await commit(data);
    return invite;
  });
}

export async function respondToInvite(
  address: string,
  inviteId: string,
  accept: boolean,
): Promise<GuildMemberView | null> {
  const normalized = normalizeGuildAddress(address);

  return withWriteLock(async () => {
    const data = await loadLatest();
    const invite = data.invites.find((i) => i.id === inviteId);
    if (!invite) throw new Error("Invite not found");
    if (invite.toAddress.toLowerCase() !== normalized.toLowerCase()) {
      throw new Error("Not authorized");
    }
    if (invite.status !== "pending") throw new Error("Invite is no longer pending");

    invite.status = accept ? "accepted" : "declined";
    if (!accept) {
      await commit(data);
      return null;
    }

    if (findMemberGuild(data, normalized)) throw new Error("Leave your current guild first");
    const guild = findGuild(data, invite.guildId);
    if (!guild) throw new Error("Guild not found");
    if (guild.members.length >= GUILD_MAX_MEMBERS) throw new Error("Guild is full");
    if (!guild.members.some((m) => m.toLowerCase() === normalized.toLowerCase())) {
      guild.members.push(normalized);
    }
    await commit(data);
    return toMemberView(guild, normalized);
  });
}

export async function requestJoinGuild(address: string, guildId: string): Promise<GuildJoinRequest> {
  const normalized = normalizeGuildAddress(address);

  return withWriteLock(async () => {
    const data = await loadLatest();
    const guild = findGuild(data, guildId);
    if (!guild) throw new Error("Guild not found");
    if (findMemberGuild(data, normalized)) throw new Error("Leave your current guild first");
    if (guild.members.some((m) => m.toLowerCase() === normalized.toLowerCase())) {
      throw new Error("You are already in this guild");
    }

    const pendingInvite = data.invites.find(
      (i) =>
        i.status === "pending" &&
        i.guildId === guildId &&
        i.toAddress.toLowerCase() === normalized.toLowerCase(),
    );
    if (pendingInvite) throw new Error("You already have a pending invite for this guild");

    const existing = data.joinRequests.find(
      (r) =>
        r.status === "pending" &&
        r.guildId === guildId &&
        r.fromAddress.toLowerCase() === normalized.toLowerCase(),
    );
    if (existing) throw new Error("Join request already pending");
    if (data.joinRequests.length >= MAX_GLOBAL_GUILD_REQUESTS ||
      data.joinRequests.filter((r) => r.guildId === guildId).length >= MAX_PENDING_GUILD_REQUESTS ||
      data.joinRequests.filter((r) => r.fromAddress.toLowerCase() === normalized.toLowerCase()).length >= MAX_JOIN_REQUESTS_PER_WALLET) {
      throw new Error("Too many pending guild join requests");
    }

    const request: GuildJoinRequest = {
      id: randomUUID(),
      guildId,
      fromAddress: normalized,
      createdAt: Math.floor(Date.now() / 1000),
      status: "pending",
    };
    data.joinRequests.push(request);
    await commit(data);
    return request;
  });
}

export async function respondToJoinRequest(
  founderAddress: string,
  requestId: string,
  accept: boolean,
): Promise<GuildMemberView | null> {
  const founder = normalizeGuildAddress(founderAddress);

  return withWriteLock(async () => {
    const data = await loadLatest();
    const request = data.joinRequests.find((r) => r.id === requestId);
    if (!request) throw new Error("Join request not found");
    if (request.status !== "pending") throw new Error("Join request is no longer pending");

    const guild = findGuild(data, request.guildId);
    if (!guild) throw new Error("Guild not found");
    if (guild.createdBy.toLowerCase() !== founder.toLowerCase()) {
      throw new Error("Only the guild founder can respond to join requests");
    }

    request.status = accept ? "accepted" : "declined";
    if (!accept) {
      await commit(data);
      return null;
    }

    if (findMemberGuild(data, request.fromAddress)) {
      throw new Error("That wallet joined another guild");
    }
    if (guild.members.length >= GUILD_MAX_MEMBERS) throw new Error("Guild is full");
    if (!guild.members.some((m) => m.toLowerCase() === request.fromAddress.toLowerCase())) {
      guild.members.push(request.fromAddress);
    }
    await commit(data);
    return toMemberView(guild, founder);
  });
}

export async function leaveGuild(address: string): Promise<void> {
  const normalized = normalizeGuildAddress(address);

  return withWriteLock(async () => {
    const data = await loadLatest();
    const guild = findMemberGuild(data, normalized);
    if (!guild) throw new Error("You are not in a guild");

    guild.members = guild.members.filter((m) => m.toLowerCase() !== normalized.toLowerCase());

    if (guild.members.length === 0) {
      data.guilds = data.guilds.filter((g) => g.id !== guild.id);
      data.invites = data.invites.filter((i) => i.guildId !== guild.id);
      data.joinRequests = data.joinRequests.filter((r) => r.guildId !== guild.id);
    } else if (guild.createdBy.toLowerCase() === normalized.toLowerCase()) {
      guild.createdBy = guild.members[0]!;
    }

    await commit(data);
  });
}

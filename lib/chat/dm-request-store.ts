/**
 * DM thread acceptance state: which non-friend threads are pending, accepted or
 * declined for their recipient. Redis when configured; JSON file fallback for
 * local/dev — the same dual path and snapshot pattern as lib/social/store.
 *
 * The synchronous readers (`getDmThreadRecord`, `dmSendUsesRequestBucket`,
 * `listDmThreadRecordsFor`) serve a process snapshot refreshed in the
 * background, because they sit under hot request paths. Writes always go
 * through Redis, so nothing is lost.
 *
 * SINGLE-WRITER ASSUMPTION (deliberate, shared with every JSON-backed social
 * store in this app — nicknames, moderation, profiles' file path): the write
 * lock is process-local and the Redis value is one blob, so two REPLICAS
 * writing concurrently race last-write-wins — which could silently revert a
 * decline. The supported deployment runs one web instance; before going
 * multi-replica, move records to per-room Redis keys (HSET) or wrap commits in
 * WATCH/MULTI so declines and cap checks stay atomic. Documented rather than
 * built now: the whole store family needs that migration together.
 *
 * Server-only — do not import from client components.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";

import type { ChatMessage } from "./types";
import {
  MAX_UNANSWERED_DM_REQUESTS,
  planDmSend,
  ridesDmRequestBucket,
  type DmThreadStateRecord,
} from "./dm-requests";
import {
  dmPeerAddress,
  dmRoomId,
  normalizeDmRoomId,
  normalizeSocialAddress,
} from "@/lib/social/dm";
import { areFriends } from "@/lib/social/store";
import { nestDataDir, nestDataFile } from "@/lib/moderation/store";
import { ensureRedis, isRedisConfigured } from "@/lib/redis";

interface DmThreadStoreData {
  threads: DmThreadStateRecord[];
}

const REDIS_KEY = "chat:dm-threads";
/** How long a synchronous read may serve the snapshot before refreshing it. */
const CACHE_TTL_MS = 5_000;
/**
 * Hard bound on one recipient's stored pending requests — see the eviction
 * comment in applyDmSend. Generous for humans, fatal for sybil floods.
 */
const MAX_PENDING_PER_RECIPIENT = 100;

let writeChain: Promise<void> = Promise.resolve();
let cache: DmThreadStoreData | null = null;
let cacheCheckedAt = 0;
/** Bumped by every local write so a slower background refresh cannot undo it. */
let writeVersion = 0;
let refreshInFlight: Promise<void> | null = null;
/** Redis is seeded from the legacy JSON file once per process. */
let seeded = false;

function dataFile(): string {
  return nestDataFile("dm-threads.json");
}

function emptyStore(): DmThreadStoreData {
  return { threads: [] };
}

function normalizeStore(parsed: DmThreadStoreData): DmThreadStoreData {
  return { threads: Array.isArray(parsed.threads) ? parsed.threads : [] };
}

function loadFile(): DmThreadStoreData {
  const file = dataFile();
  if (!existsSync(file)) return emptyStore();
  try {
    return normalizeStore(JSON.parse(readFileSync(file, "utf8")) as DmThreadStoreData);
  } catch {
    return emptyStore();
  }
}

function persist(data: DmThreadStoreData): void {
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

function cacheSnapshot(data: DmThreadStoreData): void {
  cache = data;
  cacheCheckedAt = Date.now();
}

async function readFromRedis(): Promise<DmThreadStoreData | null> {
  if (!isRedisConfigured()) return null;
  const redis = await ensureRedis();
  if (!redis) return null;

  const raw = await redis.get(REDIS_KEY);
  if (raw) {
    seeded = true;
    try {
      return normalizeStore(JSON.parse(raw) as DmThreadStoreData);
    } catch {
      return null;
    }
  }

  // Nothing in Redis yet: adopt whatever the legacy file holds, once per process.
  const fromFile = loadFile();
  if (seeded) return fromFile;
  seeded = true;
  if (fromFile.threads.length > 0) {
    await redis.set(REDIS_KEY, JSON.stringify(fromFile), "NX");
  }
  return fromFile;
}

/** Authoritative copy: Redis when it answers, the mirror file otherwise. */
async function loadLatest(): Promise<DmThreadStoreData> {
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

function snapshot(): DmThreadStoreData {
  const current = cache;
  if (current === null) {
    const seed = loadFile();
    cacheSnapshot(seed);
    void refresh();
    return seed;
  }
  if (Date.now() - cacheCheckedAt >= CACHE_TTL_MS) void refresh();
  return current;
}

async function commit(data: DmThreadStoreData): Promise<void> {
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
      throw new Error("Message request storage unavailable");
    }
  }

  persist(data);
  writeVersion += 1;
  cacheSnapshot(data);
}

function findRecord(data: DmThreadStoreData, roomId: string): DmThreadStateRecord | null {
  const id = roomId.toLowerCase();
  return data.threads.find((t) => t.roomId.toLowerCase() === id) ?? null;
}

/** Every thread record the address participates in (either side). */
export function listDmThreadRecordsFor(address: string): DmThreadStateRecord[] {
  const normalized = normalizeSocialAddress(address).toLowerCase();
  return snapshot().threads.filter(
    (t) =>
      t.initiatorAddress.toLowerCase() === normalized ||
      t.recipientAddress.toLowerCase() === normalized,
  );
}

/**
 * Route-side mirror of the request pipeline: should this send consume the
 * tighter message-request rate bucket? Snapshot-backed and advisory only — the
 * authoritative state transitions happen in {@link applyDmSend}.
 */
export function dmSendUsesRequestBucket(senderAddress: string, roomId: string): boolean {
  const sender = normalizeSocialAddress(senderAddress);
  const normalizedRoom = normalizeDmRoomId(roomId);
  const recipient = dmPeerAddress(normalizedRoom, sender);
  if (!recipient) return false;
  return ridesDmRequestBucket({
    senderAddress: sender,
    friends: areFriends(sender, recipient),
    record: findRecord(snapshot(), normalizedRoom),
  });
}

/**
 * Apply the message-request rules to a DM send that already passed the privacy
 * gate (`canPostToDmRoom`). Creates/normalizes the thread record, enforces the
 * unanswered-request cap, and throws to abort the send when the recipient has
 * declined this sender ("Not authorized…" — deliberately identical to the
 * privacy rejection, so a decline is indistinguishable from friends_only).
 *
 * `loadHistory` is injected by lib/chat/store to avoid a module cycle; it is
 * only consulted for record-less non-friend threads (the migration rule).
 */
export async function applyDmSend(input: {
  senderAddress: string;
  roomId: string;
  loadHistory: () => Promise<ChatMessage[]>;
}): Promise<void> {
  const sender = normalizeSocialAddress(input.senderAddress);
  const normalizedRoom = normalizeDmRoomId(input.roomId);
  const recipient = dmPeerAddress(normalizedRoom, sender);
  if (!recipient) throw new Error("Not authorized to post in this channel");

  return withWriteLock(async () => {
    const data = await loadLatest();
    const record = findRecord(data, normalizedRoom);
    const friends = areFriends(sender, recipient);

    let recipientHasPosted = false;
    if (!record && !friends) {
      const history = await input.loadHistory();
      recipientHasPosted = history.some(
        (m) => m.address.toLowerCase() === recipient.toLowerCase(),
      );
    }

    const plan = planDmSend({ senderAddress: sender, friends, record, recipientHasPosted });
    const now = Math.floor(Date.now() / 1000);

    switch (plan.kind) {
      case "allow":
        return;
      case "reject":
        throw new Error("Not authorized to post in this channel");
      case "normalize":
        record!.status = "accepted";
        record!.updatedAt = now;
        await commit(data);
        return;
      case "create-accepted":
        data.threads.push({
          roomId: normalizedRoom,
          initiatorAddress: sender,
          recipientAddress: recipient,
          status: "accepted",
          createdAt: now,
          updatedAt: now,
        });
        await commit(data);
        return;
      case "create-request": {
        const unanswered = data.threads.filter(
          (t) =>
            t.status === "pending" && t.initiatorAddress.toLowerCase() === sender.toLowerCase(),
        ).length;
        if (unanswered >= MAX_UNANSWERED_DM_REQUESTS) {
          throw new Error(
            "Too many unanswered message requests. Wait for a reply before messaging more people.",
          );
        }
        // Per-recipient flood bound: wallets are free to mint, so the
        // per-SENDER cap alone cannot stop a sybil swarm from growing one
        // recipient's pending set (and the store blob) without limit. Past the
        // cap, the OLDEST pending request is evicted — biased against spam
        // (stale unanswered requests die first) and invisible to the evicted
        // sender, exactly like a decline.
        const pendingForRecipient = data.threads
          .filter(
            (t) =>
              t.status === "pending" &&
              t.recipientAddress.toLowerCase() === recipient.toLowerCase(),
          )
          .sort((a, b) => a.createdAt - b.createdAt);
        if (pendingForRecipient.length >= MAX_PENDING_PER_RECIPIENT) {
          const oldest = pendingForRecipient[0];
          data.threads = data.threads.filter((t) => t.roomId !== oldest.roomId);
        }
        data.threads.push({
          roomId: normalizedRoom,
          initiatorAddress: sender,
          recipientAddress: recipient,
          status: "pending",
          createdAt: now,
          updatedAt: now,
        });
        await commit(data);
        return;
      }
    }
  });
}

/**
 * Accept or decline a pending request. Only the thread's recipient may respond,
 * and only while it is pending — accepted threads are permanent, and a declined
 * thread re-opens only via the recipient sending (or the pair befriending),
 * never via this endpoint.
 */
export async function respondToDmRequest(
  viewerAddress: string,
  peerAddress: string,
  accept: boolean,
): Promise<DmThreadStateRecord> {
  const viewer = normalizeSocialAddress(viewerAddress);
  const roomId = dmRoomId(viewer, peerAddress);

  return withWriteLock(async () => {
    const data = await loadLatest();
    const record = findRecord(data, roomId);
    if (!record) throw new Error("Message request not found");
    if (record.recipientAddress.toLowerCase() !== viewer.toLowerCase()) {
      throw new Error("Not authorized");
    }
    if (record.status !== "pending") throw new Error("Message request is no longer pending");

    record.status = accept ? "accepted" : "declined";
    record.updatedAt = Math.floor(Date.now() / 1000);
    await commit(data);
    return record;
  });
}

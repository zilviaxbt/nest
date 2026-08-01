import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";

import { getAddress, isAddress } from "viem";

import type { ChatMessage } from "./types";
import {
  ANNOUNCEMENTS_CHAT_ROOM_ID,
  CHAT_SLUG_ROOM_IDS,
} from "./constants";
import { canPostToAnnouncements } from "./dev-wallet";
import { canPostToDmRoom } from "./dm-auth";
import { applyDmSend } from "./dm-request-store";
import { canPostToGuildRoom } from "./guild-auth";
import { parseGuildIdFromRoom } from "@/lib/guild/chat";
import { assertCanSpeakInChat, nestDataDir, nestDataFile } from "@/lib/moderation/store";
import { ensureRedis, isRedisConfigured } from "@/lib/redis";
import { isDmRoom, normalizeDmRoomId } from "@/lib/social/dm";

const MAX_MESSAGES_PER_ROOM = 200;
const MAX_BODY_LENGTH = 500;

let writeChain: Promise<void> = Promise.resolve();
/** Rooms already seeded from the legacy JSON file into Redis this process. */
const seededRooms = new Set<string>();
/** In-flight seeds, so concurrent readers of one room seed it only once. */
const seedingRooms = new Map<string, Promise<void>>();

function dataFile(): string {
  return nestDataFile("chat-messages.json");
}

function normalizeRoomId(roomId: string): string {
  const trimmed = roomId.trim();
  const slug = trimmed.toLowerCase();
  if (CHAT_SLUG_ROOM_IDS.has(slug)) {
    return slug;
  }
  const guildId = parseGuildIdFromRoom(trimmed);
  if (guildId) {
    return `guild:${guildId}`;
  }
  if (isDmRoom(trimmed)) {
    return normalizeDmRoomId(trimmed);
  }
  if (!isAddress(trimmed)) {
    throw new Error("Invalid room id");
  }
  return getAddress(trimmed as `0x${string}`);
}

function normalizeAddress(address: string): string {
  const trimmed = address.trim();
  if (!isAddress(trimmed)) {
    throw new Error("Invalid address");
  }
  return getAddress(trimmed as `0x${string}`);
}

function redisRoomKey(roomId: string): string {
  return `chat:room:${roomId}`;
}

function loadRaw(): ChatMessage[] {
  const file = dataFile();
  if (!existsSync(file)) return [];
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { messages?: ChatMessage[] };
    return Array.isArray(parsed.messages) ? parsed.messages : [];
  } catch {
    return [];
  }
}

function persist(messages: ChatMessage[]): void {
  const dir = nestDataDir();
  const file = dataFile();
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify({ messages }, null, 2), "utf8");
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

function listFromFile(normalizedRoom: string, capped: number): ChatMessage[] {
  return loadRaw()
    .filter((m) => m.roomId === normalizedRoom)
    .sort((a, b) => a.createdAt - b.createdAt)
    .slice(-capped);
}

async function runRoomSeed(normalizedRoom: string): Promise<void> {
  const redis = await ensureRedis();
  // Redis unreachable: leave the room unseeded so a later touch retries it.
  if (!redis) return;

  const existing = await redis.llen(redisRoomKey(normalizedRoom));
  if (existing === 0) {
    const fromFile = listFromFile(normalizedRoom, MAX_MESSAGES_PER_ROOM);
    if (fromFile.length > 0) {
      const pipeline = redis.pipeline();
      for (const msg of fromFile) {
        pipeline.rpush(redisRoomKey(normalizedRoom), JSON.stringify(msg));
      }
      pipeline.ltrim(redisRoomKey(normalizedRoom), -MAX_MESSAGES_PER_ROOM, -1);
      await pipeline.exec();
    }
  }

  seededRooms.add(normalizedRoom);
}

async function seedRoomFromFile(normalizedRoom: string): Promise<void> {
  if (seededRooms.has(normalizedRoom)) return;
  const inFlight = seedingRooms.get(normalizedRoom);
  if (inFlight) return inFlight;

  const run = runRoomSeed(normalizedRoom);
  seedingRooms.set(normalizedRoom, run);
  try {
    await run;
  } finally {
    seedingRooms.delete(normalizedRoom);
  }
}

async function listFromRedis(normalizedRoom: string, capped: number): Promise<ChatMessage[] | null> {
  if (!isRedisConfigured()) return null;
  const redis = await ensureRedis();
  if (!redis) return null;

  await seedRoomFromFile(normalizedRoom);

  const raw = await redis.lrange(redisRoomKey(normalizedRoom), -capped, -1);
  const messages: ChatMessage[] = [];
  for (const row of raw) {
    try {
      messages.push(JSON.parse(row) as ChatMessage);
    } catch {
      /* skip corrupt */
    }
  }
  return messages;
}

export async function listChatMessages(roomId: string, limit = 100): Promise<ChatMessage[]> {
  const normalizedRoom = normalizeRoomId(roomId);
  const capped = Math.min(Math.max(limit, 1), MAX_MESSAGES_PER_ROOM);

  const fromRedis = await listFromRedis(normalizedRoom, capped);
  if (fromRedis) return fromRedis;

  return listFromFile(normalizedRoom, capped);
}

export async function appendChatMessage(
  roomId: string,
  address: string,
  body: string,
): Promise<ChatMessage> {
  const normalizedRoom = normalizeRoomId(roomId);
  const normalizedAddress = normalizeAddress(address);
  const trimmedBody = body.trim();
  if (!trimmedBody) throw new Error("Message cannot be empty");
  if (trimmedBody.length > MAX_BODY_LENGTH) {
    throw new Error(`Message must be at most ${MAX_BODY_LENGTH} characters`);
  }

  assertCanSpeakInChat(normalizedAddress);

  if (normalizedRoom === ANNOUNCEMENTS_CHAT_ROOM_ID && !canPostToAnnouncements(normalizedAddress)) {
    throw new Error("Not authorized to post in this channel");
  }

  if (parseGuildIdFromRoom(normalizedRoom) && !canPostToGuildRoom(normalizedAddress, normalizedRoom)) {
    throw new Error("Not authorized to post in this channel");
  }

  if (isDmRoom(normalizedRoom)) {
    // Privacy first: an explicit friends_only setting still hard-rejects
    // non-friends — message requests never weaken it.
    if (!canPostToDmRoom(normalizedAddress, normalizedRoom)) {
      throw new Error("Not authorized to post in this channel");
    }
    // Then the request pipeline: a first non-friend message opens a pending
    // (recipient-quarantined) thread, a declined thread refuses the send, and
    // the recipient replying normalizes the thread. History is injected so the
    // request store never has to import this module back.
    await applyDmSend({
      senderAddress: normalizedAddress,
      roomId: normalizedRoom,
      loadHistory: () => listChatMessages(normalizedRoom, MAX_MESSAGES_PER_ROOM),
    });
  }

  const message: ChatMessage = {
    id: randomUUID(),
    roomId: normalizedRoom,
    address: normalizedAddress,
    body: trimmedBody,
    createdAt: Math.floor(Date.now() / 1000),
  };

  if (isRedisConfigured()) {
    const redis = await ensureRedis();
    if (redis) {
      await seedRoomFromFile(normalizedRoom);
      await redis
        .multi()
        .rpush(redisRoomKey(normalizedRoom), JSON.stringify(message))
        .ltrim(redisRoomKey(normalizedRoom), -MAX_MESSAGES_PER_ROOM, -1)
        .exec();
      // Best-effort mirror to the legacy file for local inspection / fallback.
      void withWriteLock(() => {
        const messages = loadRaw();
        const roomMessages = messages.filter((m) => m.roomId === normalizedRoom);
        const otherMessages = messages.filter((m) => m.roomId !== normalizedRoom);
        const nextRoom = [...roomMessages, message].slice(-MAX_MESSAGES_PER_ROOM);
        persist([...otherMessages, ...nextRoom]);
      }).catch(() => undefined);
      return message;
    }
    if (process.env.NODE_ENV === "production") {
      throw new Error("Chat storage unavailable");
    }
  }

  return withWriteLock(() => {
    const messages = loadRaw();
    const roomMessages = messages.filter((m) => m.roomId === normalizedRoom);
    const otherMessages = messages.filter((m) => m.roomId !== normalizedRoom);
    const nextRoomMessages = [...roomMessages, message].slice(-MAX_MESSAGES_PER_ROOM);
    persist([...otherMessages, ...nextRoomMessages]);
    return message;
  });
}

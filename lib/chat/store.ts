import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

import { getAddress, isAddress } from "viem";

import type { ChatMessage } from "./types";
import {
  ANNOUNCEMENTS_CHAT_ROOM_ID,
  CHAT_SLUG_ROOM_IDS,
} from "./constants";
import { canPostToAnnouncements } from "./dev-wallet";
import { canPostToDmRoom } from "./dm-auth";
import { canPostToGuildRoom } from "./guild-auth";
import { parseGuildIdFromRoom } from "@/lib/guild/chat";
import { assertCanSpeakInChat } from "@/lib/moderation/store";
import { ensureRedis, isRedisConfigured } from "@/lib/redis";
import { isDmRoom, normalizeDmRoomId } from "@/lib/social/dm";

const DATA_DIR = join(process.cwd(), "data");
const DATA_FILE = join(DATA_DIR, "chat-messages.json");
const MAX_MESSAGES_PER_ROOM = 200;
const MAX_BODY_LENGTH = 500;

let writeChain: Promise<void> = Promise.resolve();
/** Rooms already seeded from the legacy JSON file into Redis this process. */
const seededRooms = new Set<string>();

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
  if (!existsSync(DATA_FILE)) return [];
  try {
    const parsed = JSON.parse(readFileSync(DATA_FILE, "utf8")) as { messages?: ChatMessage[] };
    return Array.isArray(parsed.messages) ? parsed.messages : [];
  } catch {
    return [];
  }
}

function persist(messages: ChatMessage[]): void {
  if (!existsSync(DATA_DIR)) {
    mkdirSync(DATA_DIR, { recursive: true });
  }
  const tmp = `${DATA_FILE}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify({ messages }, null, 2), "utf8");
  renameSync(tmp, DATA_FILE);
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

async function seedRoomFromFile(normalizedRoom: string): Promise<void> {
  if (seededRooms.has(normalizedRoom)) return;
  seededRooms.add(normalizedRoom);

  const redis = await ensureRedis();
  if (!redis) return;

  const existing = await redis.llen(redisRoomKey(normalizedRoom));
  if (existing > 0) return;

  const fromFile = listFromFile(normalizedRoom, MAX_MESSAGES_PER_ROOM);
  if (fromFile.length === 0) return;

  const pipeline = redis.pipeline();
  for (const msg of fromFile) {
    pipeline.rpush(redisRoomKey(normalizedRoom), JSON.stringify(msg));
  }
  pipeline.ltrim(redisRoomKey(normalizedRoom), -MAX_MESSAGES_PER_ROOM, -1);
  await pipeline.exec();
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

  if (isDmRoom(normalizedRoom) && !canPostToDmRoom(normalizedAddress, normalizedRoom)) {
    throw new Error("Not authorized to post in this channel");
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

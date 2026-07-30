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

const DEFAULT_MESSAGE_PRIVACY: MessagePrivacy = "everyone";

let writeChain: Promise<void> = Promise.resolve();

function dataFile(): string {
  return nestDataFile("social.json");
}

function emptyStore(): SocialStoreData {
  return { settings: [], friendships: [], friendRequests: [] };
}

function loadStore(): SocialStoreData {
  const file = dataFile();
  if (!existsSync(file)) return emptyStore();
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as SocialStoreData;
    return {
      settings: Array.isArray(parsed.settings) ? parsed.settings : [],
      friendships: Array.isArray(parsed.friendships) ? parsed.friendships : [],
      friendRequests: Array.isArray(parsed.friendRequests) ? parsed.friendRequests : [],
    };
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

function withWriteLock<T>(fn: () => T): Promise<T> {
  const run = writeChain.then(fn);
  writeChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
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

export function getUserSettings(address: string): UserSocialSettings {
  return getSettingsRecord(loadStore(), address);
}

export function areFriends(addressA: string, addressB: string): boolean {
  const a = normalizeSocialAddress(addressA).toLowerCase();
  const b = normalizeSocialAddress(addressB).toLowerCase();
  if (a === b) return false;
  return loadStore().friendships.some(
    (f) =>
      (f.userA.toLowerCase() === a && f.userB.toLowerCase() === b) ||
      (f.userA.toLowerCase() === b && f.userB.toLowerCase() === a),
  );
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

export function getFriendsStatus(address: string): FriendsStatusResponse {
  const normalized = normalizeSocialAddress(address);
  const data = loadStore();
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

export async function updateUserSettings(
  address: string,
  messagePrivacy: MessagePrivacy,
): Promise<UserSocialSettings> {
  const normalized = normalizeSocialAddress(address);
  if (messagePrivacy !== "everyone" && messagePrivacy !== "friends_only") {
    throw new Error("Invalid message privacy setting");
  }

  return withWriteLock(() => {
    const data = loadStore();
    const next: UserSocialSettings = {
      address: normalized,
      messagePrivacy,
      updatedAt: Math.floor(Date.now() / 1000),
    };
    data.settings = [
      ...data.settings.filter((s) => s.address.toLowerCase() !== normalized.toLowerCase()),
      next,
    ];
    persist(data);
    return next;
  });
}

export async function sendFriendRequest(fromAddress: string, toAddress: string): Promise<FriendRequest> {
  const from = normalizeSocialAddress(fromAddress);
  const to = normalizeSocialAddress(toAddress);
  if (from.toLowerCase() === to.toLowerCase()) throw new Error("Cannot add yourself");

  return withWriteLock(() => {
    const data = loadStore();
    if (areFriends(from, to)) throw new Error("Already friends");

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

    const request: FriendRequest = {
      id: randomUUID(),
      fromAddress: from,
      toAddress: to,
      createdAt: Math.floor(Date.now() / 1000),
      status: "pending",
    };
    data.friendRequests.push(request);
    persist(data);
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

  return withWriteLock(() => {
    const data = loadStore();
    const request = data.friendRequests.find((r) => r.id === requestId);
    if (!request) throw new Error("Friend request not found");
    if (request.toAddress.toLowerCase() !== normalized.toLowerCase()) {
      throw new Error("Not authorized");
    }
    if (request.status !== "pending") throw new Error("Friend request is no longer pending");

    request.status = accept ? "accepted" : "declined";
    if (accept) {
      if (!areFriends(request.fromAddress, request.toAddress)) {
        addFriendship(data, request.fromAddress, request.toAddress);
      }
    }
    persist(data);
    return accept ? getFriendsStatus(normalized) : null;
  });
}

export async function removeFriend(address: string, friendAddress: string): Promise<void> {
  const normalized = normalizeSocialAddress(address);
  const friend = normalizeSocialAddress(friendAddress);

  return withWriteLock(() => {
    const data = loadStore();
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
    persist(data);
  });
}

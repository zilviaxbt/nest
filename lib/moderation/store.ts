import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { getAddress, isAddress } from "viem";

import type {
  ChatRestriction,
  ModerationStoreData,
  RestrictionKind,
  WalletModerationStatus,
} from "./types";

const DATA_DIR = join(process.cwd(), "data");
const DATA_FILE = join(DATA_DIR, "moderation.json");

let writeChain: Promise<void> = Promise.resolve();

function emptyStore(): ModerationStoreData {
  return { modWallets: [], restrictions: [] };
}

function loadStore(): ModerationStoreData {
  if (!existsSync(DATA_FILE)) return emptyStore();
  try {
    const parsed = JSON.parse(readFileSync(DATA_FILE, "utf8")) as ModerationStoreData;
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
  } catch {
    return emptyStore();
  }
}

function persist(data: ModerationStoreData): void {
  if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${DATA_FILE}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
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

function normalizeAddress(address: string): string {
  if (!isAddress(address)) throw new Error("Invalid address");
  return getAddress(address as `0x${string}`);
}

export function listModWallets(): string[] {
  return loadStore().modWallets.map((a) => {
    try {
      return normalizeAddress(a);
    } catch {
      return a;
    }
  });
}

export function listRestrictions(): ChatRestriction[] {
  return [...loadStore().restrictions].sort((a, b) => b.createdAt - a.createdAt);
}

export function getRestriction(address: string): ChatRestriction | null {
  const target = normalizeAddress(address).toLowerCase();
  return loadStore().restrictions.find((r) => r.address.toLowerCase() === target) ?? null;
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

  return withWriteLock(() => {
    const data = loadStore();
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
    persist(data);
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
  return withWriteLock(() => {
    const data = loadStore();
    const before = data.restrictions.length;
    data.restrictions = data.restrictions.filter(
      (r) => r.address.toLowerCase() !== address.toLowerCase(),
    );
    if (data.restrictions.length === before) return false;
    persist(data);
    return true;
  });
}

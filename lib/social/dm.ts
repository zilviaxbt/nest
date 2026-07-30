import { getAddress, isAddress } from "viem";

const DM_PREFIX = "dm:";

export function normalizeSocialAddress(address: string): string {
  const trimmed = address.trim();
  if (!isAddress(trimmed)) throw new Error("Invalid address");
  return getAddress(trimmed as `0x${string}`);
}

/** Canonical DM room id for two wallets (order-independent). */
export function dmRoomId(addressA: string, addressB: string): string {
  const a = normalizeSocialAddress(addressA).toLowerCase();
  const b = normalizeSocialAddress(addressB).toLowerCase();
  if (a === b) throw new Error("Cannot DM yourself");
  const [first, second] = a < b ? [a, b] : [b, a];
  return `${DM_PREFIX}${first}:${second}`;
}

export function isDmRoom(roomId: string): boolean {
  return roomId.toLowerCase().startsWith(DM_PREFIX);
}

export function parseDmRoom(roomId: string): [string, string] | null {
  const trimmed = roomId.trim();
  if (!isDmRoom(trimmed)) return null;
  const rest = trimmed.slice(DM_PREFIX.length);
  const colon = rest.indexOf(":");
  if (colon <= 0) return null;
  const first = rest.slice(0, colon);
  const second = rest.slice(colon + 1);
  if (!isAddress(first) || !isAddress(second)) return null;
  return [getAddress(first as `0x${string}`).toLowerCase(), getAddress(second as `0x${string}`).toLowerCase()];
}

export function isParticipantInDmRoom(roomId: string, address: string): boolean {
  const participants = parseDmRoom(roomId);
  if (!participants) return false;
  const normalized = normalizeSocialAddress(address).toLowerCase();
  return participants[0] === normalized || participants[1] === normalized;
}

export function dmPeerAddress(roomId: string, viewerAddress: string): string | null {
  const participants = parseDmRoom(roomId);
  if (!participants) return null;
  const viewer = normalizeSocialAddress(viewerAddress).toLowerCase();
  if (participants[0] === viewer) return getAddress(participants[1] as `0x${string}`);
  if (participants[1] === viewer) return getAddress(participants[0] as `0x${string}`);
  return null;
}

export function normalizeDmRoomId(roomId: string): string {
  const participants = parseDmRoom(roomId);
  if (!participants) throw new Error("Invalid room id");
  return `${DM_PREFIX}${participants[0]}:${participants[1]}`;
}

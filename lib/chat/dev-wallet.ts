import { getAddress, isAddress } from "viem";

import { DEFAULT_CHAT_DEV_WALLET } from "./constants";

function resolveDevWallet(raw: string | undefined): string {
  const value = raw?.trim();
  if (!value) return getAddress(DEFAULT_CHAT_DEV_WALLET as `0x${string}`);
  if (!isAddress(value)) {
    throw new Error("Invalid CHAT_DEV_WALLET");
  }
  return getAddress(value as `0x${string}`);
}

/** Server-side dev wallet for announcements posting. */
export function getChatDevWallet(): string {
  return resolveDevWallet(process.env.CHAT_DEV_WALLET);
}

/** Client-side dev wallet (must match server config). */
export function getPublicChatDevWallet(): string {
  return resolveDevWallet(process.env.NEXT_PUBLIC_CHAT_DEV_WALLET ?? process.env.CHAT_DEV_WALLET);
}

function matchesDevWallet(address: string, devWallet: string): boolean {
  if (!isAddress(address)) return false;
  return getAddress(address as `0x${string}`) === devWallet;
}

/** Server-side authorization for announcements POST. */
export function canPostToAnnouncements(address: string): boolean {
  return matchesDevWallet(address, getChatDevWallet());
}

/** Client-side check for showing the announcements composer. */
export function canPostToAnnouncementsClient(address: string | null | undefined): boolean {
  if (!address) return false;
  return matchesDevWallet(address, getPublicChatDevWallet());
}

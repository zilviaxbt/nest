import { getAddress, isAddress } from "viem";

import { canPostToAnnouncements, getChatDevWallet } from "@/lib/chat/dev-wallet";
import { listModWallets } from "@/lib/moderation/store";

function normalize(address: string): `0x${string}` {
  if (!isAddress(address)) throw new Error("Invalid address");
  return getAddress(address);
}

/** Server: who may mute/ban/revoke. Dev wallet + configured mod wallets. */
export function canModerateChat(address: string): boolean {
  if (canPostToAnnouncements(address)) return true;
  const target = normalize(address).toLowerCase();
  return listModWallets().some((m) => m.toLowerCase() === target);
}

/** Never mute/ban the primary admin wallet. */
export function isProtectedModerator(address: string): boolean {
  try {
    return normalize(address) === getChatDevWallet();
  } catch {
    return false;
  }
}

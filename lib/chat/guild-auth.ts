import { isGuildMember } from "@/lib/guild/store";
import { parseGuildIdFromRoom } from "@/lib/guild/chat";

export function canPostToGuildRoom(address: string, roomId: string): boolean {
  const guildId = parseGuildIdFromRoom(roomId);
  if (!guildId) return false;
  return isGuildMember(guildId, address);
}

/** Members can read their guild chat. Moderators are checked separately via session. */
export function canReadGuildRoomAsMember(address: string, roomId: string): boolean {
  const guildId = parseGuildIdFromRoom(roomId);
  if (!guildId) return false;
  return isGuildMember(guildId, address);
}

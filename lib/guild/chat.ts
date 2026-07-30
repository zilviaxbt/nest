const GUILD_ROOM_PREFIX = "guild:";

export function guildChatRoomId(guildId: string): string {
  return `${GUILD_ROOM_PREFIX}${guildId.toLowerCase()}`;
}

export function isGuildChatRoom(roomId: string): boolean {
  return roomId.toLowerCase().startsWith(GUILD_ROOM_PREFIX);
}

export function parseGuildIdFromRoom(roomId: string): string | null {
  const lower = roomId.toLowerCase();
  if (!lower.startsWith(GUILD_ROOM_PREFIX)) return null;
  const id = roomId.slice(GUILD_ROOM_PREFIX.length).trim();
  return /^[0-9a-f-]{36}$/i.test(id) ? id.toLowerCase() : null;
}

import { resolveChatSession } from "@/lib/chat/auth";
import { canModerateChat } from "@/lib/moderation/auth";

/** Validate moderator session; returns normalized moderator address or throws. */
export async function requireModeratorSession(
  moderatorAddress: string,
  sessionToken: string,
): Promise<`0x${string}`> {
  const sessionAddress = await resolveChatSession(sessionToken, moderatorAddress);
  if (!sessionAddress) {
    throw new Error("Chat session expired. Authorize chat once, then try again.");
  }
  if (!canModerateChat(sessionAddress)) {
    throw new Error("Not authorized to moderate chat");
  }
  return sessionAddress;
}

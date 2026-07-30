import { canReceiveDmFrom } from "@/lib/social/store";
import {
  isDmRoom,
  isParticipantInDmRoom,
  normalizeSocialAddress,
  parseDmRoom,
} from "@/lib/social/dm";

export function canPostToDmRoom(senderAddress: string, roomId: string): boolean {
  if (!isDmRoom(roomId)) return false;
  if (!isParticipantInDmRoom(roomId, senderAddress)) return false;

  const participants = parseDmRoom(roomId);
  if (!participants) return false;

  const sender = normalizeSocialAddress(senderAddress).toLowerCase();
  const recipient = participants.find((p) => p !== sender);
  if (!recipient) return false;

  return canReceiveDmFrom(recipient, sender);
}

export function canReadDmRoom(viewerAddress: string, roomId: string): boolean {
  if (!isDmRoom(roomId)) return false;
  return isParticipantInDmRoom(roomId, viewerAddress);
}

export interface ChatMessage {
  id: string;
  roomId: string;
  address: string;
  body: string;
  createdAt: number;
  /** Resolved at read time from the nickname registry; not persisted on the message. */
  nickname?: string | null;
}

export interface ChatStoreData {
  messages: ChatMessage[];
}

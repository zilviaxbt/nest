/** Site-wide chat room slugs (not on-chain addresses). */
export const GENERAL_CHAT_ROOM_ID = "general";
export const ANNOUNCEMENTS_CHAT_ROOM_ID = "announcements";

export const CHAT_SLUG_ROOM_IDS = new Set([GENERAL_CHAT_ROOM_ID, ANNOUNCEMENTS_CHAT_ROOM_ID]);

/** Temporary dev wallet allowed to post in #announcements. Override via env later. */
export const DEFAULT_CHAT_DEV_WALLET = "0x821225A238D9748F7f8Ade72a44A8d0756E03454";

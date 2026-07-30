/**
 * Browser helpers for Nest Chat session tokens (localStorage).
 */

const STORAGE_PREFIX = "nest:chat-session:";

export interface StoredChatSession {
  token: string;
  address: string;
  expiresAt: number;
}

function storageKey(address: string): string {
  return `${STORAGE_PREFIX}${address.toLowerCase()}`;
}

export function readChatSession(address: string): StoredChatSession | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = localStorage.getItem(storageKey(address));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as StoredChatSession;
    if (!parsed?.token || !parsed.expiresAt) return null;
    // Refresh a minute early so we don't race expiry mid-send.
    if (parsed.expiresAt <= Date.now() + 60_000) {
      localStorage.removeItem(storageKey(address));
      return null;
    }
    if (parsed.address.toLowerCase() !== address.toLowerCase()) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function writeChatSession(session: StoredChatSession): void {
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem(storageKey(session.address), JSON.stringify(session));
  } catch {
    /* quota / private mode */
  }
}

export function clearChatSession(address: string): void {
  if (typeof window === "undefined") return;
  try {
    localStorage.removeItem(storageKey(address));
  } catch {
    /* ignore */
  }
}

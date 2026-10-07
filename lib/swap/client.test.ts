import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { requestExecution } from "./client";
import { readChatSession, writeChatSession } from "@/lib/chat/session-client";

const WALLET = "0x1111111111111111111111111111111111111111";
beforeEach(() => {
  const storage = new Map<string, string>();
  const localStorage = { getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key) };
  vi.stubGlobal("window", { localStorage });
  vi.stubGlobal("localStorage", localStorage);
  writeChatSession({ address: WALLET, token: "rejected-session", expiresAt: Date.now() + 3_600_000 });
});
afterEach(() => vi.unstubAllGlobals());
describe("swap wallet session recovery", () => {
  it("clears a server-rejected token so resume can mint a fresh session", async () => {
    const fetch = vi.fn(async () => Response.json({ error: "Session required" }, { status: 401 }));
    vi.stubGlobal("fetch", fetch);
    await expect(requestExecution({ quoteId: "quote-1", walletAddress: WALLET })).rejects.toMatchObject({ code: "WALLET_SESSION_REQUIRED" });
    expect(readChatSession(WALLET)).toBeNull();
    await expect(requestExecution({ quoteId: "quote-1", walletAddress: WALLET })).rejects.toMatchObject({ code: "WALLET_SESSION_REQUIRED" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

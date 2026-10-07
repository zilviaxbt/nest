import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  session: vi.fn(), rateLimit: vi.fn<(key: string, limit: number, window: number, options: unknown) => Promise<boolean>>(async () => true), append: vi.fn(),
}));
vi.mock("@/lib/chat/auth", () => ({ resolveChatSession: mocks.session }));
vi.mock("@/lib/rate-limit", () => ({ rateLimit: mocks.rateLimit }));
vi.mock("@/lib/chat/store", () => ({ appendChatMessage: mocks.append, listChatMessages: vi.fn() }));
vi.mock("@/lib/chat/nickname-store", () => ({ getNicknamesByAddresses: vi.fn(async () => ({})) }));
vi.mock("@/lib/chat/spam-guard", () => ({
  isTempMuted: vi.fn(async () => false), checkDuplicate: vi.fn(async () => "new"), registerSpamStrike: vi.fn(),
}));
import { POST } from "./route";

const victim = "0x00000000000000000000000000000000000000aa";
function request() {
  return new NextRequest("http://localhost/api/chat/general/messages", {
    method: "POST", body: JSON.stringify({ address: victim, body: "gm", sessionToken: "x".repeat(32) }),
  });
}
const context = { params: Promise.resolve({ roomId: "general" }) };

beforeEach(() => { vi.clearAllMocks(); mocks.session.mockResolvedValue(null); });

describe("authenticated message quota", () => {
  it("rejects invalid sessions without spending the claimed wallet's quota", async () => {
    expect((await POST(request(), context)).status).toBe(401);
    expect(mocks.rateLimit).toHaveBeenCalledTimes(1);
    expect(mocks.rateLimit.mock.calls[0]?.[0]).toMatch(/^chat-post:ip:/);
    expect(mocks.append).not.toHaveBeenCalled();
  });

  it("uses only the resolved identity for the wallet quota and write", async () => {
    mocks.session.mockResolvedValue(victim.toUpperCase());
    mocks.append.mockResolvedValue({ id: "1", body: "gm", address: victim });
    expect((await POST(request(), context)).status).toBe(201);
    expect(mocks.rateLimit).toHaveBeenCalledWith(`chat-post:addr:${victim}`, 30, 60_000, { onRedisFailure: "fail-closed" });
    expect(mocks.append).toHaveBeenCalledWith("general", victim.toUpperCase(), "gm");
  });
});

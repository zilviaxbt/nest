import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FriendRequest, SocialStoreData } from "./types";

const storage = vi.hoisted(() => ({ raw: "", get: vi.fn(), set: vi.fn() }));
vi.mock("@/lib/redis", () => ({
  isRedisConfigured: () => true,
  ensureRedis: async () => ({ get: storage.get, set: storage.set }),
}));

const address = (i: number) => `0x${i.toString(16).padStart(40, "0")}`;
const now = () => Math.floor(Date.now() / 1000);
const row = (i: number, overrides: Partial<FriendRequest> = {}): FriendRequest => ({
  id: String(i), fromAddress: address(1), toAddress: address(i + 2), status: "pending", createdAt: now(), ...overrides,
});
function seed(friendRequests: FriendRequest[]) {
  storage.raw = JSON.stringify({ settings: [], friendships: [], friendRequests } satisfies SocialStoreData);
}
const read = () => JSON.parse(storage.raw) as SocialStoreData;

beforeEach(() => {
  vi.resetModules(); vi.clearAllMocks(); seed([]);
  storage.get.mockImplementation(async () => storage.raw);
  storage.set.mockImplementation(async (_key, raw: string) => { storage.raw = raw; return "OK"; });
});

describe("bounded friend request storage", () => {
  it("enforces a shared cap even when requests use distinct wallets, and says so in the log", async () => {
    const { sendFriendRequest } = await import("./store");
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    seed(Array.from({ length: 10_000 }, (_, i) => row(i, { fromAddress: address(i + 2), toAddress: address(i + 20_000) })));
    await expect(sendFriendRequest(address(50_000), address(50_001))).rejects.toThrow(/too many pending/i);
    await expect(sendFriendRequest(address(50_002), address(50_003))).rejects.toThrow(/too many pending/i);
    expect(storage.set).not.toHaveBeenCalled();
    // Once per minute, not once per refused request.
    expect(logged).toHaveBeenCalledTimes(1);
    expect(logged.mock.calls[0]?.[0]).toMatch(/10000 store cap/);
    logged.mockRestore();
  });

  it("refuses a sender who already has the maximum pending", async () => {
    const { sendFriendRequest } = await import("./store");
    seed(Array.from({ length: 100 }, (_, i) => row(i)));
    await expect(sendFriendRequest(address(1), address(999))).rejects.toThrow(/too many pending/i);
    expect(storage.set).not.toHaveBeenCalled();
  });

  it("makes room in a full inbox by evicting its oldest pending request", async () => {
    const { sendFriendRequest } = await import("./store");
    // 100 distinct senders, newest first, so the oldest is not simply the first row.
    seed(Array.from({ length: 100 }, (_, i) =>
      row(i, { fromAddress: address(i + 2), toAddress: address(1), createdAt: now() - i })));
    const sent = await sendFriendRequest(address(999), address(1));
    const inbox = read().friendRequests.filter((r) => r.toAddress.toLowerCase() === address(1));
    expect(inbox).toHaveLength(100);
    expect(inbox.map((r) => r.id)).not.toContain("99");
    expect(inbox.map((r) => r.id)).toContain("98");
    expect(inbox.map((r) => r.id)).toContain(sent.id);
  });

  it("removes expired and terminal requests before admitting new work", async () => {
    const { sendFriendRequest } = await import("./store");
    seed([row(1, { status: "accepted" }), row(2, { status: "declined" }), row(3, { createdAt: now() - 31 * 86_400 })]);
    await sendFriendRequest(address(1), address(999));
    expect(read().friendRequests).toHaveLength(1);
    expect(read().friendRequests[0].toAddress.toLowerCase()).toBe(address(999));
  });

  it.each([true, false])("drops the answered row while preserving accepted friendship (%s)", async (accept) => {
    const { respondToFriendRequest } = await import("./store");
    const request = row(1);
    seed([request]);
    await respondToFriendRequest(request.toAddress, request.id, accept);
    expect(read().friendRequests).toEqual([]);
    expect(read().friendships).toHaveLength(accept ? 1 : 0);
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";
import { getAddress } from "viem";
import type { Guild, GuildInvite, GuildJoinRequest, GuildStoreData } from "./types";

const storage = vi.hoisted(() => ({ raw: "", get: vi.fn(), set: vi.fn() }));
vi.mock("@/lib/redis", () => ({ isRedisConfigured: () => true, ensureRedis: async () => ({ get: storage.get, set: storage.set }) }));
vi.mock("./eligibility", () => ({ normalizeGuildAddress: (address: string) => getAddress(address), checkGuildCreateEligibility: vi.fn() }));
const address = (i: number) => `0x${i.toString(16).padStart(40, "0")}`;
const now = () => Math.floor(Date.now() / 1000);
const guild = (i = 1): Guild => ({ id: String(i), name: `Guild ${i}`, createdBy: address(i), members: [address(i)], createdAt: now() });
const invite = (i: number, overrides: Partial<GuildInvite> = {}): GuildInvite => ({ id: String(i), guildId: "1", fromAddress: address(1), toAddress: address(i + 2), createdAt: now(), status: "pending", ...overrides });
const join = (i: number, overrides: Partial<GuildJoinRequest> = {}): GuildJoinRequest => ({ id: String(i), guildId: "1", fromAddress: address(i + 2), createdAt: now(), status: "pending", ...overrides });
function seed(overrides: Partial<GuildStoreData> = {}) { storage.raw = JSON.stringify({ guilds: [guild()], invites: [], joinRequests: [], ...overrides }); }
const read = () => JSON.parse(storage.raw) as GuildStoreData;
beforeEach(() => {
  vi.resetModules(); vi.clearAllMocks(); seed();
  storage.get.mockImplementation(async () => storage.raw);
  storage.set.mockImplementation(async (_key, raw: string) => { storage.raw = raw; return "OK"; });
});

describe("bounded guild request storage", () => {
  it("enforces shared invite and join caps across distinct guilds and wallets", async () => {
    const { inviteToGuild, requestJoinGuild } = await import("./store");
    seed({ invites: Array.from({ length: 10_000 }, (_, i) => invite(i, { guildId: String(i + 2) })) });
    await expect(inviteToGuild(address(1), "1", address(50_000))).rejects.toThrow(/too many pending/i);
    seed({ joinRequests: Array.from({ length: 10_000 }, (_, i) => join(i, { guildId: String(i + 2) })) });
    await expect(requestJoinGuild(address(50_000), "1")).rejects.toThrow(/too many pending/i);
    expect(storage.set).not.toHaveBeenCalled();
  });

  it("caps pending invites per guild and per recipient", async () => {
    const { inviteToGuild } = await import("./store");
    seed({ invites: Array.from({ length: 100 }, (_, i) => invite(i)) });
    await expect(inviteToGuild(address(1), "1", address(999))).rejects.toThrow(/too many pending/i);
    seed({ invites: Array.from({ length: 100 }, (_, i) => invite(i, { guildId: String(i + 2), toAddress: address(999) })) });
    await expect(inviteToGuild(address(1), "1", address(999))).rejects.toThrow(/too many pending/i);
    expect(storage.set).not.toHaveBeenCalled();
  });

  it("caps join requests per guild and per wallet", async () => {
    const { requestJoinGuild } = await import("./store");
    seed({ joinRequests: Array.from({ length: 100 }, (_, i) => join(i)) });
    await expect(requestJoinGuild(address(999), "1")).rejects.toThrow(/too many pending/i);
    seed({ joinRequests: Array.from({ length: 10 }, (_, i) => join(i, { guildId: String(i + 2), fromAddress: address(999) })) });
    await expect(requestJoinGuild(address(999), "1")).rejects.toThrow(/too many pending/i);
  });

  it("prunes terminal and expired invites and joins on write", async () => {
    const { inviteToGuild } = await import("./store");
    seed({ invites: [invite(1, { status: "accepted" }), invite(2, { createdAt: now() - 31 * 86_400 })], joinRequests: [join(1, { status: "declined" }), join(2, { createdAt: now() - 31 * 86_400 })] });
    await inviteToGuild(address(1), "1", address(999));
    expect(read().invites).toHaveLength(1);
    expect(read().joinRequests).toEqual([]);
  });

  it.each([true, false])("removes answered invites and joins but retains membership (%s)", async (accept) => {
    const { respondToInvite, respondToJoinRequest } = await import("./store");
    const pendingInvite = invite(1);
    seed({ invites: [pendingInvite] });
    await respondToInvite(pendingInvite.toAddress, pendingInvite.id, accept);
    expect(read().invites).toEqual([]);
    expect(read().guilds[0].members).toHaveLength(accept ? 2 : 1);
    const pendingJoin = join(2);
    seed({ joinRequests: [pendingJoin] });
    await respondToJoinRequest(address(1), pendingJoin.id, accept);
    expect(read().joinRequests).toEqual([]);
    expect(read().guilds[0].members).toHaveLength(accept ? 2 : 1);
  });
});

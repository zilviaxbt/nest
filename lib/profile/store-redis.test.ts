import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NftAvatar, PublicProfile } from "./types";

const fake = vi.hoisted(() => ({ rows: new Map<string, string>(), get: vi.fn(), set: vi.fn(), zadd: vi.fn(), del: vi.fn(), eval: vi.fn() }));
vi.mock("@/lib/redis", () => ({ isRedisConfigured: () => true, ensureRedis: async () => fake }));
const address = "0x00000000000000000000000000000000000000aa";
const key = `profile:addr:${address}`;
const avatar: NftAvatar = { contract: "0x00000000000000000000000000000000000000bb", tokenId: "7", imageUrl: null };
const profile: PublicProfile = { address, displayName: "Old Name", bio: "old bio", avatar, claimedAt: 1000, updatedAt: 1000 };
const proof = { message: "signed claim", signature: "0xproof", signedAt: 1000 };
const read = () => JSON.parse(fake.rows.get(key)!);

beforeEach(() => {
  vi.resetModules(); vi.clearAllMocks(); fake.rows.clear();
  fake.get.mockImplementation(async (key: string) => fake.rows.get(key) ?? null);
  fake.set.mockImplementation(async (key: string, value: string, nx?: string) => {
    if (nx === "NX" && fake.rows.has(key)) return null;
    fake.rows.set(key, value); return "OK";
  });
  fake.del.mockImplementation(async (key: string) => Number(fake.rows.delete(key)));
  fake.zadd.mockResolvedValue(1);
  // Simulates Redis's indivisible evaluation against the latest stored row.
  fake.eval.mockImplementation(async (_script: string, _count: number, rowKey: string, expectedJson: string, replacementJson: string) => {
    const row = JSON.parse(fake.rows.get(rowKey)!);
    const expected = JSON.parse(expectedJson);
    if (!row.avatar || row.avatar.contract.toLowerCase() !== expected.contract.toLowerCase() ||
      row.avatar.tokenId !== expected.tokenId || row.avatar.imageUrl !== expected.imageUrl || row.avatar.recheckedAt !== expected.recheckedAt) return 0;
    row.avatar = JSON.parse(replacementJson);
    fake.rows.set(rowKey, JSON.stringify(row)); return 1;
  });
});

describe("Redis profile updates", () => {
  it("stores proof with the first row even if directory indexing fails", async () => {
    const { saveProfile, getProfileClaimProof } = await import("./store");
    fake.zadd.mockRejectedValueOnce(new Error("index unavailable"));
    await expect(saveProfile(profile, proof)).rejects.toThrow("index unavailable");
    expect(read().proof).toEqual(proof);
    expect(await getProfileClaimProof(address)).toEqual(proof);
    await saveProfile({ ...profile, bio: "edited" });
    expect(read().proof).toEqual(proof);
  });

  it("atomically changes only the avatar after a completed rename without writing stale fields", async () => {
    const { saveProfile, patchProfileAvatar, getProfileByName } = await import("./store");
    await saveProfile(profile, proof);
    await saveProfile({ ...profile, displayName: "New Name", bio: "new bio", links: { x: "new_handle" }, updatedAt: 2000 });
    fake.get.mockClear(); fake.set.mockClear();
    expect(await patchProfileAvatar(address, null, avatar)).toBe(true);
    expect(fake.eval).toHaveBeenCalledTimes(1);
    expect(fake.get).not.toHaveBeenCalled();
    expect(fake.set).not.toHaveBeenCalled();
    expect(read()).toMatchObject({ displayName: "New Name", bio: "new bio", links: { x: "new_handle" }, proof, avatar: null });
    expect(await getProfileByName("old-name")).toBeNull();
    expect((await getProfileByName("new-name"))?.address.toLowerCase()).toBe(address);
  });

  it("rejects a stale NFT identity or ownership stamp", async () => {
    const { patchProfileAvatar } = await import("./store");
    const replacement = { ...avatar, tokenId: "99", recheckedAt: 2000 };
    fake.rows.set(key, JSON.stringify({ ...profile, avatar: replacement }));
    expect(await patchProfileAvatar(address, null, avatar)).toBe(false);
    expect(read().avatar).toEqual(replacement);
    fake.rows.set(key, JSON.stringify({ ...profile, avatar: { ...avatar, recheckedAt: 2000 } }));
    expect(await patchProfileAvatar(address, null, avatar)).toBe(false);
    expect(read().avatar.recheckedAt).toBe(2000);
  });

  it("repairs a missing vanity key when an existing fullwidth profile is saved", async () => {
    const { saveProfile } = await import("./store");
    const fullwidth = { ...profile, displayName: "Ｍｏｏｎ" };
    fake.rows.set(key, JSON.stringify(fullwidth));
    await saveProfile(fullwidth);
    expect(fake.rows.get("profile:slug:moon")).toBe(address);
  });
});

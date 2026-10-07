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
  // Simulates Redis's indivisible evaluation of the compare-and-set against the
  // latest stored row, plus one property of the real server: Redis's lua-cjson
  // refuses an escaped lone surrogate, so any script that decodes such a row fails.
  fake.eval.mockImplementation(async (script: string, _count: number, rowKey: string, readRow: string, nextRow: string) => {
    const stored = fake.rows.get(rowKey) ?? null;
    if (script.includes("cjson.decode") && stored !== null && /\\u[dD][89a-fA-F][0-9a-fA-F]{2}/.test(stored)) {
      throw new Error("ERR Error running script: Expected value but found invalid unicode escape code");
    }
    if (stored !== readRow) return 0;
    fake.rows.set(rowKey, nextRow); return 1;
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
    // Only the compare-and-set writes, and it changes nothing but the avatar of the row it read.
    expect(fake.eval).toHaveBeenCalledTimes(1);
    expect(fake.set).not.toHaveBeenCalled();
    const [, , , readRow, nextRow] = fake.eval.mock.calls[0]!;
    expect(JSON.parse(nextRow)).toEqual({ ...JSON.parse(readRow), avatar: null });
    expect(read()).toMatchObject({ displayName: "New Name", bio: "new bio", links: { x: "new_handle" }, proof, avatar: null });
    expect(await getProfileByName("old-name")).toBeNull();
    expect((await getProfileByName("new-name"))?.address.toLowerCase()).toBe(address);
  });

  it("leaves a row saved after the re-check read it to that save", async () => {
    const { saveProfile, patchProfileAvatar } = await import("./store");
    await saveProfile(profile, proof);
    // A rename lands between the re-check's read and its write.
    fake.get.mockImplementationOnce(async (rowKey: string) => {
      const before = fake.rows.get(rowKey) ?? null;
      fake.rows.set(rowKey, JSON.stringify({ ...JSON.parse(before!), displayName: "Renamed" }));
      return before;
    });
    expect(await patchProfileAvatar(address, null, avatar)).toBe(false);
    expect(read()).toMatchObject({ displayName: "Renamed", avatar });
  });

  it("removes a sold avatar from a profile whose bio holds a lone surrogate", async () => {
    const { saveProfile, patchProfileAvatar } = await import("./store");
    // A JSON body can carry one, and validation accepts it.
    await saveProfile({ ...profile, bio: "gm \ud800" }, proof);
    expect(fake.rows.get(key)).toContain("\\ud800");
    expect(await patchProfileAvatar(address, null, avatar)).toBe(true);
    expect(read()).toMatchObject({ bio: "gm \ud800", avatar: null, proof });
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

  it("refuses a mathematical-bold name beside the plain name it reads as", async () => {
    const { saveProfile, ProfileNameTakenError } = await import("./store");
    await saveProfile({ ...profile, displayName: "Vitalik" });
    const other = "0x00000000000000000000000000000000000000cc";
    await expect(saveProfile({ ...profile, address: other, displayName: "𝐕𝐢𝐭𝐚𝐥𝐢𝐤" }))
      .rejects.toBeInstanceOf(ProfileNameTakenError);
    expect(fake.rows.has(`profile:addr:${other}`)).toBe(false);
  });
});

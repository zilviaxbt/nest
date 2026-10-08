import { afterAll, afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

import {
  getProfile,
  getProfileByName,
  getProfileClaimProof,
  getProfiles,
  listProfiles,
  patchProfileAvatar,
  ProfileNameTakenError,
  resetMemoryProfileStore,
  saveProfile,
  saveProfileClaimProof,
  type PublicProfile,
} from "@/lib/profile/store";

// The store resolves its path on first read/write, so redirecting it here —
// before any test body runs — keeps the tests off any live data file.
const TEST_DATA_DIR = mkdtempSync(join(tmpdir(), "nest-profile-"));
process.env.NEST_DATA_DIR = TEST_DATA_DIR;

afterEach(() => {
  resetMemoryProfileStore();
  delete process.env.REDIS_URL;
});

afterAll(() => {
  rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

function randomAddress(): `0x${string}` {
  return privateKeyToAccount(generatePrivateKey()).address;
}

function makeProfile(address: string, overrides?: Partial<PublicProfile>): PublicProfile {
  return {
    address,
    displayName: "Moon Walker",
    bio: "gm",
    avatar: null,
    claimedAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  };
}

describe("profile store", () => {
  it("round-trips a profile and normalizes the address", async () => {
    const address = randomAddress();
    const avatar = { contract: randomAddress(), tokenId: "42", imageUrl: "https://x/i.png" };
    await saveProfile(makeProfile(address.toLowerCase(), { avatar }));

    // Lookup works regardless of input casing; the stored address is checksummed.
    const loaded = await getProfile(address.toLowerCase());
    expect(loaded).not.toBeNull();
    expect(loaded?.address).toBe(getAddress(address));
    expect(loaded?.displayName).toBe("Moon Walker");
    expect(loaded?.bio).toBe("gm");
    expect(loaded?.avatar).toEqual(avatar);
  });

  it("returns null for wallets that never claimed", async () => {
    expect(await getProfile(randomAddress())).toBeNull();
  });

  it("round-trips owner-declared links; profiles without them omit the field", async () => {
    const address = randomAddress();
    await saveProfile(makeProfile(address, { links: { x: "moonwalker", telegram: "nest_chat" } }));
    expect((await getProfile(address))?.links).toEqual({ x: "moonwalker", telegram: "nest_chat" });

    // Saving without links clears them (the API layer implements "keep").
    await saveProfile(makeProfile(address, { updatedAt: 2_000 }));
    expect((await getProfile(address))?.links).toBeUndefined();

    // Rows that never had the field stay valid and simply omit it.
    const bare = randomAddress();
    await saveProfile(makeProfile(bare, { displayName: "No Links" }));
    const loadedBare = await getProfile(bare);
    expect(loadedBare).not.toBeNull();
    expect(loadedBare?.links).toBeUndefined();
  });

  it("rejects invalid addresses", async () => {
    await expect(getProfile("nope")).rejects.toThrow(/invalid address/i);
    await expect(saveProfile(makeProfile("0x123"))).rejects.toThrow(/invalid address/i);
  });

  it("last write wins for the same wallet (one profile per address)", async () => {
    const address = randomAddress();
    await saveProfile(makeProfile(address, { displayName: "First" }));
    await saveProfile(makeProfile(address, { displayName: "Second", updatedAt: 2_000 }));

    const loaded = await getProfile(address);
    expect(loaded?.displayName).toBe("Second");
    expect(loaded?.updatedAt).toBe(2_000);
  });

  it("getProfiles batches, lowercases keys, skips unknown/invalid/duplicates", async () => {
    const a = randomAddress();
    const b = randomAddress();
    const missing = randomAddress();
    await saveProfile(makeProfile(a, { displayName: "Alpha" }));
    await saveProfile(makeProfile(b, { displayName: "Beta" }));

    const map = await getProfiles([a, a.toLowerCase(), b, missing, "not-an-address"]);
    expect(map.size).toBe(2);
    expect(map.get(a.toLowerCase())?.displayName).toBe("Alpha");
    expect(map.get(b.toLowerCase())?.displayName).toBe("Beta");
    expect(map.has(missing.toLowerCase())).toBe(false);
  });

  it("rejects a name whose slug another address owns — case/spacing-insensitively", async () => {
    const a = randomAddress();
    const b = randomAddress();
    await saveProfile(makeProfile(a, { displayName: "Moon Walker" }));

    for (const clash of ["Moon Walker", "MOON   walker", " moon-walker "]) {
      await expect(
        saveProfile(makeProfile(b, { displayName: clash })),
      ).rejects.toBeInstanceOf(ProfileNameTakenError);
    }
    // The losing claim stored nothing.
    expect(await getProfile(b)).toBeNull();
  });

  it("allows the same address to re-save and rename its own name", async () => {
    const a = randomAddress();
    await saveProfile(makeProfile(a, { displayName: "Moon Walker" }));
    // Same slug, same owner — a re-save is not a collision.
    await saveProfile(makeProfile(a, { displayName: "MOON WALKER", updatedAt: 2_000 }));
    await saveProfile(makeProfile(a, { displayName: "Night Owl", updatedAt: 3_000 }));
    expect((await getProfile(a))?.displayName).toBe("Night Owl");
  });

  it("frees the old slug after a rename so another wallet can claim it", async () => {
    const a = randomAddress();
    const b = randomAddress();
    await saveProfile(makeProfile(a, { displayName: "Moon Walker" }));
    await saveProfile(makeProfile(a, { displayName: "Night Owl", updatedAt: 2_000 }));

    await saveProfile(makeProfile(b, { displayName: "Moon Walker" }));
    expect((await getProfileByName("moon-walker"))?.address).toBe(getAddress(b));
    expect((await getProfileByName("night-owl"))?.address).toBe(getAddress(a));
  });

  it("serializes simultaneous claims — exactly one wins", async () => {
    const a = randomAddress();
    const b = randomAddress();
    const results = await Promise.allSettled([
      saveProfile(makeProfile(a, { displayName: "Same Name" })),
      saveProfile(makeProfile(b, { displayName: "same  NAME" })),
    ]);
    // The write lock chains the claims: the first wins, the second sees its row.
    expect(results[0].status).toBe("fulfilled");
    expect(results[1].status).toBe("rejected");
    expect((await getProfileByName("same-name"))?.address).toBe(getAddress(a));
    expect(await getProfile(b)).toBeNull();
  });

  it("empty-slug names skip uniqueness and are non-addressable", async () => {
    const a = randomAddress();
    const b = randomAddress();
    // Both slug to "" — valid display names that may coexist, no vanity URL.
    await saveProfile(makeProfile(a, { displayName: "🌙🦉" }));
    await saveProfile(makeProfile(b, { displayName: "🦉🌙" }));
    expect((await getProfile(a))?.displayName).toBe("🌙🦉");
    expect((await getProfile(b))?.displayName).toBe("🦉🌙");
    expect(await getProfileByName("🌙🦉")).toBeNull();
    expect(await getProfileByName("")).toBeNull();
  });

  it("resolves vanity names from any casing/spacing of the name or slug", async () => {
    const a = randomAddress();
    await saveProfile(makeProfile(a, { displayName: "Moon Walker" }));

    for (const lookup of ["moon-walker", "Moon Walker", "MOON   WALKER", " moon-walker "]) {
      expect((await getProfileByName(lookup))?.address).toBe(getAddress(a));
    }
    expect(await getProfileByName("unknown-name")).toBeNull();
  });

  it("listProfiles orders by claimedAt desc with limit/offset and total", async () => {
    const a = randomAddress();
    const b = randomAddress();
    const c = randomAddress();
    await saveProfile(makeProfile(a, { displayName: "First In", claimedAt: 1_000 }));
    await saveProfile(makeProfile(b, { displayName: "Second In", claimedAt: 2_000 }));
    await saveProfile(makeProfile(c, { displayName: "Third In", claimedAt: 3_000 }));

    const page = await listProfiles({ limit: 2, offset: 0 });
    expect(page.total).toBe(3);
    expect(page.items.map((p) => p.displayName)).toEqual(["Third In", "Second In"]);

    const rest = await listProfiles({ limit: 2, offset: 2 });
    expect(rest.total).toBe(3);
    expect(rest.items.map((p) => p.displayName)).toEqual(["First In"]);
  });

  it("patchProfileAvatar changes only the avatar and preserves the claim proof", async () => {
    const address = randomAddress();
    const avatar = { contract: randomAddress(), tokenId: "7", imageUrl: "https://x/7.png" };
    const proof = { message: "Nest profile claim\n…", signature: "0xabc", signedAt: 1_234 };
    await saveProfile(makeProfile(address, { avatar }));
    await saveProfileClaimProof(address, proof);

    // Stamp: same avatar plus recheckedAt.
    await patchProfileAvatar(address, { ...avatar, recheckedAt: 5_000 }, avatar);
    let loaded = await getProfile(address);
    expect(loaded?.avatar).toEqual({ ...avatar, recheckedAt: 5_000 });
    expect(loaded?.displayName).toBe("Moon Walker");

    // Null: the sold-avatar path.
    await patchProfileAvatar(address, null, { ...avatar, recheckedAt: 5_000 });
    loaded = await getProfile(address);
    expect(loaded?.avatar).toBeNull();
    expect(await getProfileClaimProof(address)).toEqual(proof);

    // Unknown wallet: silent no-op, never a crash on the read path.
    await patchProfileAvatar(randomAddress(), null, { contract: randomAddress(), tokenId: "1", imageUrl: null });
  });

  it("claim proof: requires a saved profile, round-trips, survives edits", async () => {
    const address = randomAddress();
    const proof = { message: "Nest profile claim\n…", signature: "0xabc", signedAt: 1_234 };

    await expect(saveProfileClaimProof(address, proof)).rejects.toThrow(/not found/i);

    await saveProfile(makeProfile(address));
    await saveProfileClaimProof(address, proof);
    expect(await getProfileClaimProof(address)).toEqual(proof);

    // Editing the profile must not drop the stored claim proof.
    await saveProfile(makeProfile(address, { displayName: "Renamed", updatedAt: 2_000 }));
    expect(await getProfileClaimProof(address)).toEqual(proof);
    expect((await getProfile(address))?.displayName).toBe("Renamed");
  });
});

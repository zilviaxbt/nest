import { afterAll, afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

import {
  getProfile,
  getProfileClaimProof,
  getProfiles,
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

import { afterEach, describe, expect, it, vi } from "vitest";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

import { explorerClient } from "@/lib/explorer/client";
import type { NftItem } from "@/lib/explorer/types";
import {
  AVATAR_RECHECK_INTERVAL_MS,
  avatarNeedsRecheck,
  refreshStaleAvatars,
} from "@/lib/profile/avatar-recheck";
import {
  getProfile,
  resetMemoryProfileStore,
  saveProfile,
  type NftAvatar,
  type PublicProfile,
} from "@/lib/profile/store";

// Ownership probes must hit our mock, never a live backend.
vi.mock("@/lib/explorer/client", () => ({
  explorerClient: {
    addressNfts: vi.fn(async () => null),
  },
}));
const addressNftsMock = vi.mocked(explorerClient.addressNfts);

afterEach(() => {
  resetMemoryProfileStore();
  addressNftsMock.mockReset();
  addressNftsMock.mockResolvedValue(null);
});

const NOW = 1_700_000_000_000;
const STALE_AGE = AVATAR_RECHECK_INTERVAL_MS + 60_000;

function randomAddress(): `0x${string}` {
  return privateKeyToAccount(generatePrivateKey()).address;
}

function nft(contract: string, tokenId: string): NftItem {
  return {
    contract,
    tokenId,
    standard: "erc721",
    name: "Nest Egg",
    symbol: "EGG",
    tokenUri: null,
    imageUrl: `https://x/${tokenId}.png`,
    acquiredTs: null,
  };
}

/** Saves + returns a profile whose avatar was last checked `age` ms ago. */
async function seedProfile(
  displayName: string,
  age: number,
  avatar?: Partial<NftAvatar> | null,
): Promise<PublicProfile> {
  const address = randomAddress();
  const profile: PublicProfile = {
    address,
    displayName,
    bio: "gm",
    avatar:
      avatar === null
        ? null
        : {
            contract: "0x00000000000000000000000000000000000000aa",
            tokenId: "7",
            imageUrl: "https://x/7.png",
            ...avatar,
          },
    claimedAt: NOW - age,
    updatedAt: NOW - age,
  };
  await saveProfile(profile);
  return profile;
}

describe("avatarNeedsRecheck", () => {
  it("is false without an avatar, or when the last check is fresh", async () => {
    const none = await seedProfile("No Avatar", STALE_AGE, null);
    expect(avatarNeedsRecheck(none, NOW)).toBe(false);

    const fresh = await seedProfile("Fresh Save", 60_000);
    expect(avatarNeedsRecheck(fresh, NOW)).toBe(false);
  });

  it("uses recheckedAt over updatedAt when present", async () => {
    // Saved long ago but re-checked recently → fresh.
    const restamped = await seedProfile("Restamped", STALE_AGE, { recheckedAt: NOW - 60_000 });
    expect(avatarNeedsRecheck(restamped, NOW)).toBe(false);

    // Both old → stale.
    const stale = await seedProfile("Long Stale", STALE_AGE, {
      recheckedAt: NOW - STALE_AGE,
    });
    expect(avatarNeedsRecheck(stale, NOW)).toBe(true);
  });
});

describe("refreshStaleAvatars", () => {
  it("preserves a concurrent rename and serves the current profile after the probe", async () => {
    const profile = await seedProfile("Old Name", STALE_AGE);
    addressNftsMock.mockImplementation(async () => {
      await saveProfile({ ...profile, displayName: "New Name", bio: "new bio", links: { x: "new_handle" }, updatedAt: NOW });
      return { items: [], total: 0 };
    });
    const [served] = await refreshStaleAvatars([profile], 2, NOW);
    expect(served).toMatchObject({ displayName: "New Name", bio: "new bio", links: { x: "new_handle" }, avatar: null });
    expect((await getProfile(profile.address))?.displayName).toBe("New Name");
  });

  it("refuses an outdated ownership result after the owner selects a different NFT", async () => {
    const profile = await seedProfile("Changed Avatar", STALE_AGE);
    const replacement = { ...profile.avatar!, tokenId: "99", imageUrl: "https://x/99.png", recheckedAt: NOW };
    addressNftsMock.mockImplementation(async () => {
      await saveProfile({ ...profile, avatar: replacement, updatedAt: NOW });
      return { items: [], total: 0 };
    });
    const [served] = await refreshStaleAvatars([profile], 2, NOW);
    expect(served.avatar).toEqual(replacement);
    expect((await getProfile(profile.address))?.avatar).toEqual(replacement);
  });

  it("still owned → stamps recheckedAt and persists it", async () => {
    const profile = await seedProfile("Still Owner", STALE_AGE);
    addressNftsMock.mockResolvedValue({
      items: [nft(profile.avatar!.contract, profile.avatar!.tokenId)],
      total: 1,
    });

    const [served] = await refreshStaleAvatars([profile], 2, NOW);
    expect(served.avatar).toEqual({ ...profile.avatar, recheckedAt: NOW });
    expect((await getProfile(profile.address))?.avatar?.recheckedAt).toBe(NOW);
    // Freshly stamped → the next read within the interval skips the probe.
    expect(avatarNeedsRecheck(served, NOW)).toBe(false);
  });

  it("sold → nulls the avatar, persists, and serves the nulled profile", async () => {
    const profile = await seedProfile("Sold Out", STALE_AGE);
    // Index reachable, full collection paged, token absent — confirmed sold.
    addressNftsMock.mockResolvedValue({ items: [nft("0xother", "1")], total: 1 });

    const [served] = await refreshStaleAvatars([profile], 2, NOW);
    expect(served.avatar).toBeNull();
    expect((await getProfile(profile.address))?.avatar).toBeNull();
    expect(served.displayName).toBe("Sold Out");
  });

  it("index down → keeps the avatar, does not stamp, retries next read", async () => {
    const profile = await seedProfile("Outage Victim", STALE_AGE);
    addressNftsMock.mockResolvedValue(null);

    const [served] = await refreshStaleAvatars([profile], 2, NOW);
    // Unchanged — losing an avatar to an outage would be wrong.
    expect(served.avatar).toEqual(profile.avatar);
    expect((await getProfile(profile.address))?.avatar).toEqual(profile.avatar);
    // No stamp → still stale, so the next read tries again.
    expect(avatarNeedsRecheck(served, NOW)).toBe(true);
  });

  it("a probe that throws serves the stored profile unchanged", async () => {
    const profile = await seedProfile("Probe Boom", STALE_AGE);
    addressNftsMock.mockRejectedValue(new Error("boom"));

    const [served] = await refreshStaleAvatars([profile], 2, NOW);
    expect(served.avatar).toEqual(profile.avatar);
  });

  it("pages through large collections and finds the avatar beyond page one", async () => {
    const profile = await seedProfile("Big Collector", STALE_AGE);
    addressNftsMock.mockImplementation(async (_address, _limit, offset) =>
      offset === 0
        ? { items: Array.from({ length: 100 }, (_, i) => nft("0xfiller", String(i))), total: 150 }
        : { items: [nft(profile.avatar!.contract, profile.avatar!.tokenId)], total: 150 },
    );

    const [served] = await refreshStaleAvatars([profile], 2, NOW);
    expect(served.avatar?.recheckedAt).toBe(NOW);
    expect(addressNftsMock).toHaveBeenCalledTimes(2);
  });

  it("refuses to guess past the paging bound — keeps and does not stamp", async () => {
    const profile = await seedProfile("Whale Wallet", STALE_AGE);
    // 1000 NFTs, avatar never on the pages we fetch: indeterminate, not sold.
    addressNftsMock.mockResolvedValue({
      items: Array.from({ length: 100 }, (_, i) => nft("0xfiller", String(i))),
      total: 1_000,
    });

    const [served] = await refreshStaleAvatars([profile], 2, NOW);
    expect(served.avatar).toEqual(profile.avatar);
    expect(addressNftsMock).toHaveBeenCalledTimes(3); // the page bound
  });

  it("bounds re-checks per call; untouched entries pass through in order", async () => {
    const profiles = [
      await seedProfile("Stale A", STALE_AGE),
      await seedProfile("Fresh B", 60_000),
      await seedProfile("Stale C", STALE_AGE),
      await seedProfile("Stale D", STALE_AGE),
    ];
    // Every probed wallet reports "sold" instantly (empty collection).
    addressNftsMock.mockResolvedValue({ items: [], total: 0 });

    const served = await refreshStaleAvatars(profiles, 2, NOW);
    expect(served.map((p) => p.displayName)).toEqual(["Stale A", "Fresh B", "Stale C", "Stale D"]);
    // Budget of 2: A and C probed (fresh B costs nothing), D left as stored.
    expect(addressNftsMock).toHaveBeenCalledTimes(2);
    expect(served[0].avatar).toBeNull();
    expect(served[1].avatar).not.toBeNull();
    expect(served[2].avatar).toBeNull();
    expect(served[3].avatar).not.toBeNull();
    expect((await getProfile(profiles[3].address))?.avatar).not.toBeNull();
  });
});

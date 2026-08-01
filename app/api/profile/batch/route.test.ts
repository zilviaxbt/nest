import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

import { GET } from "@/app/api/profile/batch/route";
import { explorerClient } from "@/lib/explorer/client";
import {
  resetMemoryProfileStore,
  saveProfile,
  type PublicProfile,
} from "@/lib/profile/store";
import type { ProfileBatchResponse } from "@/lib/profile/types";

// The lazy avatar re-check inside the route must hit our mock, never a backend.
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

function randomAddress(): `0x${string}` {
  return privateKeyToAccount(generatePrivateKey()).address;
}

function req(addresses: string): NextRequest {
  return new NextRequest(
    `http://localhost/api/profile/batch?addresses=${encodeURIComponent(addresses)}`,
  );
}

function makeProfile(address: string, overrides?: Partial<PublicProfile>): PublicProfile {
  return {
    address,
    displayName: `Wallet ${address.slice(2, 10)}`, // unique per random address
    bio: "gm",
    avatar: null,
    claimedAt: 1_000,
    updatedAt: Date.now(),
    ...overrides,
  };
}

describe("GET /api/profile/batch", () => {
  it("returns claimed profiles keyed by lowercased address; others absent", async () => {
    const a = randomAddress();
    const b = randomAddress();
    const missing = randomAddress();
    await saveProfile(makeProfile(a));
    await saveProfile(makeProfile(b));

    // Mixed casing, duplicates, an unclaimed wallet and garbage in one call.
    const res = await GET(req([a.toUpperCase().replace("0X", "0x"), a, b, missing, "junk"].join(",")));
    expect(res.status).toBe(200);
    const body = (await res.json()) as ProfileBatchResponse;

    expect(Object.keys(body.profiles).sort()).toEqual([a.toLowerCase(), b.toLowerCase()].sort());
    const forA = body.profiles[a.toLowerCase()];
    expect(forA.address).toBe(getAddress(a));
    expect(forA.displayName).toBe(`Wallet ${a.slice(2, 10)}`);
    expect(body.profiles[missing.toLowerCase()]).toBeUndefined();
  });

  it("rejects a missing/empty addresses param", async () => {
    expect((await GET(new NextRequest("http://localhost/api/profile/batch"))).status).toBe(400);
    expect((await GET(req(" , ,"))).status).toBe(400);
  });

  it("caps the batch at 50 addresses", async () => {
    const fifty = Array.from({ length: 50 }, () => randomAddress()).join(",");
    expect((await GET(req(fifty))).status).toBe(200);

    const fiftyOne = Array.from({ length: 51 }, () => randomAddress()).join(",");
    const res = await GET(req(fiftyOne));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/50/);
  });

  it("re-checks at most 5 stale avatars per call; the rest heal later", async () => {
    const stale = 7 * 60 * 60 * 1000;
    const addresses: string[] = [];
    for (let i = 0; i < 7; i++) {
      const address = randomAddress();
      addresses.push(address);
      await saveProfile(
        makeProfile(address, {
          avatar: { contract: "0x00000000000000000000000000000000000000aa", tokenId: String(i), imageUrl: null },
          updatedAt: Date.now() - stale,
        }),
      );
    }
    // Index reachable, collections empty — every probed avatar is "sold".
    addressNftsMock.mockResolvedValue({ items: [], total: 0 });

    const body = (await (await GET(req(addresses.join(",")))).json()) as ProfileBatchResponse;
    expect(addressNftsMock).toHaveBeenCalledTimes(5);
    const nulled = addresses.filter((a) => body.profiles[a.toLowerCase()].avatar === null);
    expect(nulled).toHaveLength(5);
  });
});

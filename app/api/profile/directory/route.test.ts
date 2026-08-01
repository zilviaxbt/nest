import { NextRequest } from "next/server";
import { afterEach, describe, expect, it } from "vitest";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

import { GET } from "@/app/api/profile/directory/route";
import {
  resetMemoryProfileStore,
  saveProfile,
  type PublicProfile,
} from "@/lib/profile/store";
import type { ProfileDirectoryResponse } from "@/lib/profile/types";

afterEach(() => {
  resetMemoryProfileStore();
});

function randomAddress(): `0x${string}` {
  return privateKeyToAccount(generatePrivateKey()).address;
}

function req(query = ""): NextRequest {
  return new NextRequest(`http://localhost/api/profile/directory${query}`);
}

async function seed(displayName: string, claimedAt: number): Promise<PublicProfile> {
  const profile: PublicProfile = {
    address: randomAddress(),
    displayName,
    bio: "gm",
    avatar: null,
    claimedAt,
    updatedAt: claimedAt,
  };
  await saveProfile(profile);
  return profile;
}

describe("GET /api/profile/directory", () => {
  it("lists recently-claimed profiles newest first with the total", async () => {
    await seed("First In", 1_000);
    await seed("Second In", 2_000);
    await seed("Third In", 3_000);

    const res = await GET(req());
    expect(res.status).toBe(200);
    const body = (await res.json()) as ProfileDirectoryResponse;
    expect(body.total).toBe(3);
    expect(body.items.map((p) => p.displayName)).toEqual(["Third In", "Second In", "First In"]);
  });

  it("pages with limit/offset while total stays the full count", async () => {
    await seed("First In", 1_000);
    await seed("Second In", 2_000);
    await seed("Third In", 3_000);

    const page = (await (await GET(req("?limit=2"))).json()) as ProfileDirectoryResponse;
    expect(page.total).toBe(3);
    expect(page.items.map((p) => p.displayName)).toEqual(["Third In", "Second In"]);

    const rest = (await (await GET(req("?limit=2&offset=2"))).json()) as ProfileDirectoryResponse;
    expect(rest.total).toBe(3);
    expect(rest.items.map((p) => p.displayName)).toEqual(["First In"]);
  });

  it("rejects out-of-range paging params (cap 50)", async () => {
    expect((await GET(req("?limit=0"))).status).toBe(400);
    expect((await GET(req("?limit=51"))).status).toBe(400);
    expect((await GET(req("?offset=-1"))).status).toBe(400);
    expect((await GET(req("?limit=abc"))).status).toBe(400);
  });

  it("serves an empty directory honestly", async () => {
    const body = (await (await GET(req())).json()) as ProfileDirectoryResponse;
    expect(body).toEqual({ items: [], total: 0 });
  });
});

import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { verifyMessage } from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";

import { GET, POST } from "@/app/api/profile/route";
import { SESSION_HEADER } from "@/app/api/_lib/session";
import { createChatSession, issueChatNonce, resetMemoryChatAuth } from "@/lib/chat/auth";
import { buildChatSessionSignMessage } from "@/lib/chat/sign-message";
import { explorerClient } from "@/lib/explorer/client";
import type { NftItem } from "@/lib/explorer/types";
import { buildProfileClaimMessage } from "@/lib/profile/sign-message";
import {
  getProfile,
  resetMemoryProfileStore,
  saveProfile,
  type PublicProfile,
} from "@/lib/profile/store";
import type { ProfileWithClaim } from "@/lib/profile/types";

// Ownership checks must hit our mock, never a live backend.
vi.mock("@/lib/explorer/client", () => ({
  explorerClient: {
    addressNfts: vi.fn(async () => ({ items: [], total: 0 })),
    // The route's authorization path: resolves the owned item or null (which
    // covers both "not owned" and "index unreachable" — the route fails closed).
    findOwnedNft: vi.fn(async () => null),
  },
}));
const findOwnedNftMock = vi.mocked(explorerClient.findOwnedNft);
const addressNftsMock = vi.mocked(explorerClient.addressNfts);

afterEach(() => {
  resetMemoryChatAuth();
  resetMemoryProfileStore();
  findOwnedNftMock.mockReset();
  findOwnedNftMock.mockResolvedValue(null);
  addressNftsMock.mockReset();
  addressNftsMock.mockResolvedValue({ items: [], total: 0 });
});

async function mintSession(account: PrivateKeyAccount): Promise<string> {
  const nonce = await issueChatNonce(account.address);
  const signature = await account.signMessage({
    message: buildChatSessionSignMessage({ address: account.address, nonce }),
  });
  const session = await createChatSession({ address: account.address, nonce, signature });
  return session!.token;
}

function post(body: unknown, headers: Record<string, string> = {}): NextRequest {
  return new NextRequest("http://localhost/api/profile", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

function getReq(address: string): NextRequest {
  return new NextRequest(`http://localhost/api/profile?address=${address}`);
}

/** Full first-claim flow: session + fresh signed claim message. */
async function claimProfile(
  account: PrivateKeyAccount,
  extras: Record<string, unknown> = {},
): Promise<{ token: string; res: Response }> {
  const token = await mintSession(account);
  const nonce = await issueChatNonce(account.address);
  const signature = await account.signMessage({
    message: buildProfileClaimMessage({ address: account.address, nonce }),
  });
  const res = await POST(
    post(
      { address: account.address, displayName: "Moon Walker", bio: "gm", nonce, signature, ...extras },
      { [SESSION_HEADER]: token },
    ),
  );
  return { token, res };
}

function nft(contract: string, tokenId: string, imageUrl: string | null): NftItem {
  return {
    contract,
    tokenId,
    standard: "erc721",
    name: "Nest Egg",
    symbol: "EGG",
    tokenUri: null,
    imageUrl,
    acquiredTs: null,
  };
}

describe("GET /api/profile", () => {
  it("returns JSON null for unclaimed wallets", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const res = await GET(getReq(account.address));
    expect(res.status).toBe(200);
    expect(await res.json()).toBeNull();
  });

  it("rejects a missing address", async () => {
    const res = await GET(new NextRequest("http://localhost/api/profile"));
    expect(res.status).toBe(400);
  });
});

describe("POST /api/profile", () => {
  it("repairs a legacy profile lacking proof with a fresh wallet signature", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    await saveProfile({ address: account.address, displayName: "Moon Walker", bio: "old", avatar: null, claimedAt: 1000, updatedAt: 1000 });
    const token = await mintSession(account);
    const nonce = await issueChatNonce(account.address);
    const signature = await account.signMessage({ message: buildProfileClaimMessage({ address: account.address, nonce }) });
    const res = await POST(post({ address: account.address, displayName: "Moon Walker", nonce, signature }, { [SESSION_HEADER]: token }));
    expect(res.status).toBe(200);
    const profile = await res.json() as ProfileWithClaim;
    expect(profile.claim?.signature).toBe(signature);
    expect(profile.claimedAt).toBe(1000);
  });

  it("does not refresh an omitted avatar's ownership age on a biography edit", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const avatar = { contract: "0x00000000000000000000000000000000000000aa", tokenId: "7", imageUrl: "https://x/7.png" };
    await saveProfile({ address: account.address, displayName: "Moon Walker", bio: "old", avatar, claimedAt: 1000, updatedAt: 1000 });
    const token = await mintSession(account);
    const res = await POST(post({ address: account.address, displayName: "Moon Walker", bio: "new" }, { [SESSION_HEADER]: token }));
    expect(res.status).toBe(200);
    expect((await getProfile(account.address))?.avatar?.recheckedAt).toBe(1000);
  });

  it("rejects requests without a wallet session", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const res = await POST(post({ address: account.address, displayName: "Moon Walker" }));
    expect(res.status).toBe(401);
  });

  it("rejects an oversized body before parsing (4KB cap)", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const token = await mintSession(account);
    // Over the byte cap but under nothing else: without the cap this would be
    // a zod 400 (bio too long) instead of the 413 the guard must produce.
    const res = await POST(
      post(
        { address: account.address, displayName: "Moon Walker", bio: "x".repeat(5000) },
        { [SESSION_HEADER]: token },
      ),
    );
    expect(res.status).toBe(413);
  });

  it("rejects a session that does not match the profile address", async () => {
    const walletA = privateKeyToAccount(generatePrivateKey());
    const walletB = privateKeyToAccount(generatePrivateKey());
    const token = await mintSession(walletA);
    const res = await POST(
      post(
        { address: walletB.address, displayName: "Moon Walker" },
        { [SESSION_HEADER]: token },
      ),
    );
    expect(res.status).toBe(403);
  });

  it("first claim requires a signed claim message", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const token = await mintSession(account);
    const res = await POST(
      post({ address: account.address, displayName: "Moon Walker" }, { [SESSION_HEADER]: token }),
    );
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/signed claim/i);
  });

  it("claims with a valid signature and stores a publicly verifiable proof", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const { res } = await claimProfile(account);
    expect(res.status).toBe(201);

    const body = (await res.json()) as ProfileWithClaim;
    expect(body.displayName).toBe("Moon Walker");
    expect(body.bio).toBe("gm");
    expect(body.address.toLowerCase()).toBe(account.address.toLowerCase());
    expect(body.claim).not.toBeNull();

    // Anyone can re-verify the stored claim without trusting our server.
    expect(
      await verifyMessage({
        address: account.address,
        message: body.claim!.message,
        signature: body.claim!.signature as `0x${string}`,
      }),
    ).toBe(true);

    const fetched = (await (await GET(getReq(account.address))).json()) as ProfileWithClaim;
    expect(fetched.displayName).toBe("Moon Walker");
    expect(fetched.claim?.signature).toBe(body.claim!.signature);
  });

  it("rejects a tampered claim signature", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const imposter = privateKeyToAccount(generatePrivateKey());
    const token = await mintSession(account);
    const nonce = await issueChatNonce(account.address);
    // Signed by the wrong key — verifyMessage must fail for the session wallet.
    const signature = await imposter.signMessage({
      message: buildProfileClaimMessage({ address: account.address, nonce }),
    });
    const res = await POST(
      post(
        { address: account.address, displayName: "Moon Walker", nonce, signature },
        { [SESSION_HEADER]: token },
      ),
    );
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/signature/i);
    // Nothing was stored.
    expect(await (await GET(getReq(account.address))).json()).toBeNull();
  });

  it("rejects a reused nonce", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const token = await mintSession(account);
    const nonce = await issueChatNonce(account.address);
    const signature = await account.signMessage({
      message: buildProfileClaimMessage({ address: account.address, nonce }),
    });
    const body = { address: account.address, displayName: "Moon Walker", nonce, signature };

    const first = await POST(post(body, { [SESSION_HEADER]: token }));
    expect(first.status).toBe(201);

    resetMemoryProfileStore(); // wallet looks unclaimed again → claim path re-runs
    const replay = await POST(post(body, { [SESSION_HEADER]: token }));
    expect(replay.status).toBe(400);
    expect(((await replay.json()) as { error: string }).error).toMatch(/nonce/i);
  });

  it("updates without a new signature once claimed", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const { token, res } = await claimProfile(account);
    expect(res.status).toBe(201);

    const update = await POST(
      post(
        { address: account.address, displayName: "Renamed", bio: "new bio" },
        { [SESSION_HEADER]: token },
      ),
    );
    expect(update.status).toBe(200);
    const body = (await update.json()) as ProfileWithClaim;
    expect(body.displayName).toBe("Renamed");
    // The original claim proof survives edits.
    expect(body.claim).not.toBeNull();
  });

  it("rejects reserved display names", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const { res } = await claimProfile(account, { displayName: "Nest Support" });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/reserved/i);
  });

  it("rejects an avatar the wallet does not own", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const { token, res } = await claimProfile(account);
    expect(res.status).toBe(201);

    findOwnedNftMock.mockResolvedValue(null); // requested token not in the wallet
    const update = await POST(
      post(
        {
          address: account.address,
          displayName: "Moon Walker",
          bio: "gm",
          avatar: { contract: "0x00000000000000000000000000000000000000bb", tokenId: "7" },
        },
        { [SESSION_HEADER]: token },
      ),
    );
    expect(update.status).toBe(403);
    expect(((await update.json()) as { error: string }).error).toMatch(/could not verify/i);
  });

  it("stores the resolved imageUrl from the NFT index for owned avatars", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const contract = "0x00000000000000000000000000000000000000aa";
    findOwnedNftMock.mockResolvedValue(nft(contract, "7", "https://ipfs.io/ipfs/QmEgg/7.png"));

    const { res } = await claimProfile(account, {
      // Casing differs from the index — ownership match is case-insensitive.
      avatar: { contract: contract.toUpperCase().replace("0X", "0x"), tokenId: "7" },
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as ProfileWithClaim;
    expect(body.avatar).toEqual({
      contract,
      tokenId: "7",
      imageUrl: "https://ipfs.io/ipfs/QmEgg/7.png",
      recheckedAt: expect.any(Number),
    });
  });

  it("fails closed (403, no avatar) when the NFT index is unavailable", async () => {
    // findOwnedNft folds "index unreachable" into null by design — the route
    // must never grant an avatar on anything less than verified ownership.
    const account = privateKeyToAccount(generatePrivateKey());
    findOwnedNftMock.mockResolvedValue(null);
    const { res } = await claimProfile(account, {
      avatar: { contract: "0x00000000000000000000000000000000000000aa", tokenId: "1" },
    });
    expect(res.status).toBe(403);
  });

  it("409 with the clean 'name taken' body when another wallet owns the name", async () => {
    const first = privateKeyToAccount(generatePrivateKey());
    const second = privateKeyToAccount(generatePrivateKey());
    expect((await claimProfile(first)).res.status).toBe(201);

    // Same slug, different wallet ("MOON  walker" ≡ "Moon Walker").
    const { res } = await claimProfile(second, { displayName: "MOON  walker" });
    expect(res.status).toBe(409);
    // Exact body — ProfileEditor surfaces this string verbatim.
    expect(await res.json()).toEqual({ error: "That name is taken" });
    expect(await (await GET(getReq(second.address))).json()).toBeNull();
  });

  it("renaming onto another wallet's name is a 409; onto your own is fine", async () => {
    const walletA = privateKeyToAccount(generatePrivateKey());
    const walletB = privateKeyToAccount(generatePrivateKey());
    expect((await claimProfile(walletA)).res.status).toBe(201); // "Moon Walker"
    const { token, res } = await claimProfile(walletB, { displayName: "Night Owl" });
    expect(res.status).toBe(201);

    const clash = await POST(
      post(
        { address: walletB.address, displayName: "moon walker", bio: "gm" },
        { [SESSION_HEADER]: token },
      ),
    );
    expect(clash.status).toBe(409);
    expect(await clash.json()).toEqual({ error: "That name is taken" });

    // Re-saving your own name (any casing) is not a collision.
    const keep = await POST(
      post(
        { address: walletB.address, displayName: "NIGHT OWL", bio: "gm" },
        { [SESSION_HEADER]: token },
      ),
    );
    expect(keep.status).toBe(200);
  });
});

describe("POST /api/profile — owner-declared links", () => {
  it("normalizes @handles and profile URLs to bare handles and serves them on GET", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const { res } = await claimProfile(account, {
      links: { x: "@MoonWalker", telegram: "https://t.me/nest_chat?start=ref" },
    });
    expect(res.status).toBe(201);
    // Only the handles are stored — never the pasted URL.
    expect(((await res.json()) as ProfileWithClaim).links).toEqual({
      x: "MoonWalker",
      telegram: "nest_chat",
    });

    const fetched = (await (await GET(getReq(account.address))).json()) as ProfileWithClaim;
    expect(fetched.links).toEqual({ x: "MoonWalker", telegram: "nest_chat" });
  });

  it("omitted links keep the current handles; null and empty clear them", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const { token, res } = await claimProfile(account, {
      links: { x: "moonwalker", telegram: "nest_chat" },
    });
    expect(res.status).toBe(201);

    // No links field at all → both handles survive the edit.
    const kept = await POST(
      post(
        { address: account.address, displayName: "Moon Walker", bio: "still gm" },
        { [SESSION_HEADER]: token },
      ),
    );
    expect(((await kept.json()) as ProfileWithClaim).links).toEqual({
      x: "moonwalker",
      telegram: "nest_chat",
    });

    // null and "" both clear; with nothing left the field disappears entirely.
    const cleared = await POST(
      post(
        {
          address: account.address,
          displayName: "Moon Walker",
          bio: "still gm",
          links: { x: null, telegram: "" },
        },
        { [SESSION_HEADER]: token },
      ),
    );
    expect(cleared.status).toBe(200);
    expect(((await cleared.json()) as ProfileWithClaim).links).toBeUndefined();
    expect((await getProfile(account.address))?.links).toBeUndefined();
  });

  it("rejects invalid handles with the lib reason and stores nothing", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    // Hostile shapes: a scheme'd string and a URL on a host we don't know —
    // neither may ever be minable into an href.
    const { res } = await claimProfile(account, { links: { x: "javascript:alert(1)" } });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/x profile|handle/i);
    expect(await (await GET(getReq(account.address))).json()).toBeNull();

    const evil = await claimProfile(account, {
      links: { telegram: "https://evil.com/t.me/nest_chat" },
    });
    expect(evil.res.status).toBe(400);
    expect(await (await GET(getReq(account.address))).json()).toBeNull();
  });
});

describe("GET /api/profile — lazy avatar re-check", () => {
  const STALE_AGE = 7 * 60 * 60 * 1000; // > the 6h re-check interval
  const CONTRACT = "0x00000000000000000000000000000000000000aa";

  /** Seeds a claimed profile whose avatar check is `age` ms old. */
  async function seedStale(account: PrivateKeyAccount, age = STALE_AGE): Promise<PublicProfile> {
    const profile: PublicProfile = {
      address: account.address,
      displayName: "Stale Avatar",
      bio: "gm",
      avatar: { contract: CONTRACT, tokenId: "7", imageUrl: "https://x/7.png" },
      claimedAt: Date.now() - age,
      updatedAt: Date.now() - age,
    };
    await saveProfile(profile);
    return profile;
  }

  it("nulls, persists, and serves a stale avatar the wallet no longer owns", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    await seedStale(account);
    // Index reachable, collection paged, token gone — a confirmed sale.
    addressNftsMock.mockResolvedValue({ items: [], total: 0 });

    const res = await GET(getReq(account.address));
    expect(res.status).toBe(200);
    expect(((await res.json()) as ProfileWithClaim).avatar).toBeNull();
    // The nulled avatar was persisted, not just served.
    expect((await getProfile(account.address))?.avatar).toBeNull();
  });

  it("stamps recheckedAt when the avatar is still owned", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    await seedStale(account);
    addressNftsMock.mockResolvedValue({ items: [nft(CONTRACT, "7", "https://x/7.png")], total: 1 });

    const body = (await (await GET(getReq(account.address))).json()) as ProfileWithClaim;
    expect(body.avatar?.contract).toBe(CONTRACT);
    expect(typeof body.avatar?.recheckedAt).toBe("number");
    expect((await getProfile(account.address))?.avatar?.recheckedAt).toBe(body.avatar?.recheckedAt);
  });

  it("keeps the avatar unstamped when the index is down — hygiene, not authorization", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const seeded = await seedStale(account);
    addressNftsMock.mockResolvedValue(null); // index unreachable

    const body = (await (await GET(getReq(account.address))).json()) as ProfileWithClaim;
    expect(body.avatar).toEqual(seeded.avatar); // kept, no recheckedAt stamp
    expect((await getProfile(account.address))?.avatar).toEqual(seeded.avatar);
  });

  it("does not probe fresh avatars at all", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    await seedStale(account, 60_000); // checked a minute ago
    const res = await GET(getReq(account.address));
    expect(res.status).toBe(200);
    expect(addressNftsMock).not.toHaveBeenCalled();
  });
});

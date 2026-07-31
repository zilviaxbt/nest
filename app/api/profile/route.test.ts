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
import { resetMemoryProfileStore } from "@/lib/profile/store";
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

afterEach(() => {
  resetMemoryChatAuth();
  resetMemoryProfileStore();
  findOwnedNftMock.mockReset();
  findOwnedNftMock.mockResolvedValue(null);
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
  it("rejects requests without a wallet session", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const res = await POST(post({ address: account.address, displayName: "Moon Walker" }));
    expect(res.status).toBe(401);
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
});

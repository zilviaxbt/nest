import { describe, expect, it } from "vitest";
import { Interface } from "ethers";

import { fakeClient, makeEnv } from "../test/kit";
import type { StoredNftTransfer } from "../types";
import { ExplorerService, resolveNftUris } from "./ExplorerService";
import { LabelService } from "./LabelService";

const ZERO = "0x0000000000000000000000000000000000000000";
const DEAD = "0x000000000000000000000000000000000000dead";
const WALLET_A = "0x1111111111111111111111111111111111111111";
const WALLET_B = "0x2222222222222222222222222222222222222222";
const NFT = "0x4444444444444444444444444444444444444444";
const BROKEN_NFT = "0x5555555555555555555555555555555555555555";

const ERC721 = new Interface([
  "function tokenURI(uint256 tokenId) view returns (string)",
  "function name() view returns (string)",
  "function symbol() view returns (string)",
]);

function transfer(over: Partial<StoredNftTransfer>): StoredNftTransfer {
  return {
    txHash: "0xtx1",
    logIndex: 0,
    blockNumber: 10,
    ts: 1_000,
    contract: NFT,
    tokenId: "1",
    from: ZERO,
    to: WALLET_A,
    ...over,
  };
}

/**
 * Fake chain client whose eth_call answers tokenURI/name/symbol for NFT and
 * reverts for BROKEN_NFT — counts tokenURI calls to prove lazy caching.
 */
function nftClient(uriByTokenId: Record<string, string>) {
  const base = fakeClient({ head: 100 });
  const calls = { tokenUri: 0 };
  const client = {
    ...base,
    call: async (to: string, data: string) => {
      const selector = data.slice(0, 10);
      if (to === BROKEN_NFT) throw new Error("execution reverted");
      if (selector === ERC721.getFunction("tokenURI")!.selector) {
        calls.tokenUri += 1;
        const [id] = ERC721.decodeFunctionData("tokenURI", data);
        const uri = uriByTokenId[String(id)];
        if (uri === undefined) throw new Error("nonexistent token");
        return ERC721.encodeFunctionResult("tokenURI", [uri]);
      }
      if (selector === ERC721.getFunction("name")!.selector) {
        return ERC721.encodeFunctionResult("name", ["Moon Punks"]);
      }
      if (selector === ERC721.getFunction("symbol")!.selector) {
        return ERC721.encodeFunctionResult("symbol", ["MPUNK"]);
      }
      return "0x";
    },
  };
  return { client, calls };
}

async function setup(opts?: { nft?: boolean; uris?: Record<string, string> }) {
  const env = makeEnv();
  const { client, calls } = nftClient(opts?.uris ?? { "1": "ipfs://QmHash/1.png" });
  const labels = new LabelService(env.explorer, env.repos.tokens, env.repos.pairs, env.repos.launches, 4663);
  const service = new ExplorerService(
    env.explorer,
    env.repos.tokens,
    env.repos.pairs,
    env.repos.launches,
    labels,
    client,
    {
      chainId: 4663,
      nativeSymbol: "ETH",
      maxGraphNodes: 50,
      flags: { explorer: true, nft: opts?.nft ?? true },
    },
    env.logger,
  );
  return { env, service, calls };
}

describe("ExplorerService NFTs", () => {
  it("serves the shared DTO contract with lazily-resolved, cached metadata", async () => {
    const { env, service, calls } = await setup();
    await env.explorer.nft.upsertTransfers([
      transfer({ txHash: "0xa", tokenId: "1", blockNumber: 10, ts: 111 }),
      transfer({ txHash: "0xb", tokenId: "2", blockNumber: 12, ts: 222 }),
    ]);

    const out = await service.addressNfts(WALLET_A, 24);
    expect(out.total).toBe(2);
    // Newest-acquired first.
    expect(out.items.map((i) => i.tokenId)).toEqual(["2", "1"]);

    const item = out.items[1];
    expect(item).toEqual({
      contract: NFT,
      tokenId: "1",
      standard: "erc721",
      name: "Moon Punks",
      symbol: "MPUNK",
      // ipfs:// rewritten to the display-ready gateway URL.
      tokenUri: "https://ipfs.io/ipfs/QmHash/1.png",
      imageUrl: "https://ipfs.io/ipfs/QmHash/1.png",
      acquiredTs: 111,
    });

    // token 2 has no URI on-chain (fake throws) → fail-soft nulls, item intact.
    expect(out.items[0].tokenUri).toBeNull();
    expect(out.items[0].imageUrl).toBeNull();

    // Second view: both attempts are cached in nft_tokens (success AND failure)
    // — zero further tokenURI calls.
    const callsAfterFirst = calls.tokenUri;
    const again = await service.addressNfts(WALLET_A, 24);
    expect(calls.tokenUri).toBe(callsAfterFirst);
    expect(again.items[1].tokenUri).toBe("https://ipfs.io/ipfs/QmHash/1.png");
  });

  it("survives a reverting contract (fail-soft per token)", async () => {
    const { env, service } = await setup();
    await env.explorer.nft.upsertTransfers([
      transfer({ txHash: "0xa", contract: BROKEN_NFT, tokenId: "9" }),
    ]);
    const out = await service.addressNfts(WALLET_A, 24);
    expect(out.total).toBe(1);
    expect(out.items[0].tokenUri).toBeNull();
    expect(out.items[0].imageUrl).toBeNull();
    expect(out.items[0].name).toBeNull(); // name() reverts too — placeholder UI
    // Attempt stamped so views don't hammer the dead contract.
    expect((await env.explorer.nft.getToken(BROKEN_NFT, "9"))?.metadataFetchedTs).not.toBeNull();
  });

  it("is a kill switch: disabled flag serves empty data, never errors", async () => {
    const { env, service } = await setup({ nft: false });
    await env.explorer.nft.upsertTransfers([transfer({})]);
    expect(await service.addressNfts(WALLET_A, 24)).toEqual({ items: [], total: 0 });
    expect(await service.nftCollection(NFT)).toBeNull();
    expect((await service.nftCollectionTransfers(NFT, 10)).items).toEqual([]);
  });

  it("reports collection stats with burn-aware holder counts", async () => {
    const { env, service } = await setup();
    await env.explorer.nft.upsertTransfers([
      transfer({ txHash: "0xa", tokenId: "1", blockNumber: 10, to: WALLET_A }),
      transfer({ txHash: "0xb", tokenId: "1", blockNumber: 11, from: WALLET_A, to: DEAD }),
      transfer({ txHash: "0xc", tokenId: "2", blockNumber: 12, to: WALLET_B }),
    ]);

    const col = await service.nftCollection(NFT);
    expect(col).toEqual({
      contract: NFT,
      name: "Moon Punks",
      symbol: "MPUNK",
      holderCount: 1, // burn address excluded
      tokenCount: 2,
      transferCount: 3,
    });
    expect(await service.nftCollection(WALLET_B)).toBeNull(); // no activity → 404
  });

  it("pages collection transfers newest-first with mint/burn flags", async () => {
    const { env, service } = await setup();
    await env.explorer.nft.upsertTransfers([
      transfer({ txHash: "0xa", tokenId: "1", blockNumber: 10, from: ZERO, to: WALLET_A }),
      transfer({ txHash: "0xb", tokenId: "1", blockNumber: 11, from: WALLET_A, to: DEAD }),
      transfer({ txHash: "0xc", tokenId: "2", blockNumber: 12, from: ZERO, to: WALLET_B }),
    ]);

    const page1 = await service.nftCollectionTransfers(NFT, 2);
    expect(page1.items.map((t) => t.txHash)).toEqual(["0xc", "0xb"]);
    expect(page1.items[0].isMint).toBe(true);
    expect(page1.items[1].isBurn).toBe(true);
    expect(page1.cursor).toBe(11);

    const page2 = await service.nftCollectionTransfers(NFT, 2, page1.cursor);
    expect(page2.items.map((t) => t.txHash)).toEqual(["0xa"]);
    expect(page2.cursor).toBeUndefined();
  });

  it("feeds tokenStandard ERC-721 for contracts with NFT activity", async () => {
    const { env, service } = await setup();
    await env.explorer.nft.upsertTransfers([transfer({})]);

    const contract = await service.getContract(NFT);
    expect(contract?.tokenStandard).toBe("ERC-721");

    // ERC-20 classification is untouched for token-table contracts.
    await env.repos.tokens.upsert({
      address: WALLET_B,
      symbol: "TKN",
      name: "Token",
      decimals: 18,
      totalSupply: "0",
      firstSeenBlock: 1,
    });
    expect((await service.getContract(WALLET_B))?.tokenStandard).toBe("ERC-20");
  });
});

describe("resolveNftUris", () => {
  it("rewrites ipfs:// to the gateway and marks it displayable", () => {
    expect(resolveNftUris("ipfs://QmX/9.json")).toEqual({
      tokenUri: "https://ipfs.io/ipfs/QmX/9.json",
      imageUrl: "https://ipfs.io/ipfs/QmX/9.json",
    });
  });

  it("passes http(s) through; image only when it looks like one", () => {
    expect(resolveNftUris("https://api.x/meta/1")).toEqual({
      tokenUri: "https://api.x/meta/1",
      imageUrl: null,
    });
    expect(resolveNftUris("https://cdn.x/1.png?size=big")).toEqual({
      tokenUri: "https://cdn.x/1.png?size=big",
      imageUrl: "https://cdn.x/1.png?size=big",
    });
  });

  it("stores exotic schemes raw but never as an image; drops oversized URIs", () => {
    expect(resolveNftUris("ar://abc123")).toEqual({ tokenUri: "ar://abc123", imageUrl: null });
    expect(resolveNftUris("")).toEqual({ tokenUri: null, imageUrl: null });
    expect(resolveNftUris("data:application/json;base64," + "A".repeat(4000))).toEqual({
      tokenUri: null,
      imageUrl: null,
    });
  });
});

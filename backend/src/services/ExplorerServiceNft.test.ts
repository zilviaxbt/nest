import { describe, expect, it } from "vitest";
import { Interface } from "ethers";

import { fakeClient, makeEnv } from "../test/kit";
import type { StoredNft1155Transfer, StoredNftTransfer, StoredTokenTransfer } from "../types";
import {
  ExplorerService,
  parseTransferCursor,
  resolveNftUris,
  substitute1155Id,
} from "./ExplorerService";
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
const ERC1155 = new Interface(["function uri(uint256 id) view returns (string)"]);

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

function transfer1155(over: Partial<StoredNft1155Transfer>): StoredNft1155Transfer {
  return {
    txHash: "0x1155tx",
    logIndex: 0,
    transferIndex: 0,
    blockNumber: 10,
    ts: 1_000,
    contract: NFT,
    tokenId: "1",
    from: ZERO,
    to: WALLET_A,
    amount: "5",
    ...over,
  };
}

/**
 * Fake chain client whose eth_call answers tokenURI/uri/name/symbol for NFT and
 * reverts for BROKEN_NFT — counts resolution calls to prove lazy caching.
 */
function nftClient(uriByTokenId: Record<string, string>, uri1155ByTokenId: Record<string, string> = {}) {
  const base = fakeClient({ head: 100 });
  const calls = { tokenUri: 0, uri: 0 };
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
      if (selector === ERC1155.getFunction("uri")!.selector) {
        calls.uri += 1;
        const [id] = ERC1155.decodeFunctionData("uri", data);
        const uri = uri1155ByTokenId[String(id)];
        if (uri === undefined) throw new Error("nonexistent token");
        return ERC1155.encodeFunctionResult("uri", [uri]);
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

async function setup(opts?: { nft?: boolean; uris?: Record<string, string>; uris1155?: Record<string, string> }) {
  const env = makeEnv();
  const { client, calls } = nftClient(opts?.uris ?? { "1": "ipfs://QmHash/1.png" }, opts?.uris1155 ?? {});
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
      standard: "erc721",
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

describe("ExplorerService ERC-1155", () => {
  it("merges 721 ownership and 1155 holdings into one newest-first gallery", async () => {
    const { env, service } = await setup({ uris1155: { "9": "ipfs://Qm1155/9.json" } });
    await env.explorer.nft.upsertTransfers([
      transfer({ txHash: "0xa", tokenId: "1", blockNumber: 10, ts: 111 }),
      transfer({ txHash: "0xb", tokenId: "2", blockNumber: 14, ts: 222 }),
    ]);
    await env.explorer.nft.upsert1155Transfers([
      transfer1155({ txHash: "0xc", tokenId: "9", blockNumber: 12, ts: 333, amount: "25" }),
    ]);

    const out = await service.addressNfts(WALLET_A, 24);
    expect(out.total).toBe(3);
    // Interleaved by lastBlock: 14 (721) > 12 (1155) > 10 (721).
    expect(out.items.map((i) => [i.standard, i.tokenId])).toEqual([
      ["erc721", "2"],
      ["erc1155", "9"],
      ["erc721", "1"],
    ]);

    const item1155 = out.items[1];
    // MERGED LISTING SHAPE: 1155 items carry amount; 721 items omit it.
    expect(item1155).toEqual({
      contract: NFT,
      tokenId: "9",
      standard: "erc1155",
      name: "Moon Punks",
      symbol: "MPUNK",
      tokenUri: "https://ipfs.io/ipfs/Qm1155/9.json",
      imageUrl: "https://ipfs.io/ipfs/Qm1155/9.json",
      acquiredTs: 333,
      amount: "25",
    });
    expect(out.items[0].amount).toBeUndefined();
    expect("amount" in out.items[0]).toBe(false);

    // limit/offset paging slices the MERGED ordering.
    const page2 = await service.addressNfts(WALLET_A, 2, 1);
    expect(page2.items.map((i) => [i.standard, i.tokenId])).toEqual([
      ["erc1155", "9"],
      ["erc721", "1"],
    ]);
    expect(page2.total).toBe(3);
  });

  it("resolves uri(id) lazily with the hex-padded {id} substitution and caches it", async () => {
    const { env, service, calls } = await setup({
      uris1155: { "9": "https://meta.x/{id}.json" },
    });
    await env.explorer.nft.upsert1155Transfers([transfer1155({ tokenId: "9" })]);

    const out = await service.addressNfts(WALLET_A, 24);
    // {id} → 64-char zero-padded lowercase hex of tokenId 9 (the EIP-1155 spec).
    const padded = "9".padStart(64, "0");
    expect(out.items[0].tokenUri).toBe(`https://meta.x/${padded}.json`);

    // Second view: served from the per-token cache — no further uri() calls.
    const callsAfterFirst = calls.uri;
    const again = await service.addressNfts(WALLET_A, 24);
    expect(calls.uri).toBe(callsAfterFirst);
    expect(again.items[0].tokenUri).toBe(`https://meta.x/${padded}.json`);
  });

  it("survives a reverting 1155 contract (fail-soft, attempt stamped)", async () => {
    const { env, service } = await setup();
    await env.explorer.nft.upsert1155Transfers([
      transfer1155({ contract: BROKEN_NFT, tokenId: "3" }),
    ]);
    const out = await service.addressNfts(WALLET_A, 24);
    expect(out.total).toBe(1);
    expect(out.items[0].tokenUri).toBeNull();
    expect(out.items[0].imageUrl).toBeNull();
    // Attempt stamped in the per-token cache so views don't hammer the contract.
    expect(
      (await env.explorer.nft.get1155Balance(BROKEN_NFT, "3", WALLET_A))?.metadataFetchedTs,
    ).not.toBeNull();
  });

  it("reports the collection standard: erc1155 for 1155-only collections", async () => {
    const { env, service } = await setup();
    await env.explorer.nft.upsert1155Transfers([
      transfer1155({ txHash: "0xa", tokenId: "1", to: WALLET_A, amount: "5" }),
      transfer1155({ txHash: "0xb", tokenId: "2", blockNumber: 11, to: WALLET_B, amount: "1" }),
    ]);
    const col = await service.nftCollection(NFT);
    expect(col?.standard).toBe("erc1155");
    expect(col?.holderCount).toBe(2);
    expect(col?.tokenCount).toBe(2);
    expect(col?.transferCount).toBe(2);
  });

  it("feeds tokenStandard ERC-1155 for 1155-only contracts (721 wins when dual)", async () => {
    const { env, service } = await setup();
    await env.explorer.nft.upsert1155Transfers([transfer1155({})]);
    expect((await service.getContract(NFT))?.tokenStandard).toBe("ERC-1155");

    await env.explorer.nft.upsertTransfers([transfer({})]);
    expect((await service.getContract(NFT))?.tokenStandard).toBe("ERC-721");
    expect((await service.nftCollection(NFT))?.standard).toBe("erc721");
  });

  it("is behind the same kill switch as the 721 surfaces", async () => {
    const { env, service } = await setup({ nft: false });
    await env.explorer.nft.upsert1155Transfers([transfer1155({})]);
    expect(await service.addressNfts(WALLET_A, 24)).toEqual({ items: [], total: 0 });
    expect(await service.nftCollection(NFT)).toBeNull();
  });
});

describe("composite transfer cursors", () => {
  function erc20Transfer(over: Partial<StoredTokenTransfer>): StoredTokenTransfer {
    return {
      chainId: 4663,
      txHash: "0xtt",
      logIndex: 0,
      blockNumber: 10,
      ts: 1_000,
      token: NFT,
      from: WALLET_A,
      to: WALLET_B,
      amount: "1",
      decimals: 18,
      symbol: "T",
      name: "T",
      isMint: 0,
      isBurn: 0,
      ...over,
    };
  }

  it("token transfers page through a same-block burst to exhaustion", async () => {
    const { env, service } = await setup();
    // 5 transfers in ONE block (> pageSize 2) + one older row. The legacy
    // bare-block cursor lost the block's remainder here — the mint-burst wart.
    await env.explorer.tokenTransfers.insertMany([
      ...[0, 1, 2, 3, 4].map((i) => erc20Transfer({ txHash: `0xt${i}`, logIndex: i, blockNumber: 10 })),
      erc20Transfer({ txHash: "0xolder", blockNumber: 9 }),
    ]);

    const seen: string[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = await service.tokenTransfers(NFT, 2, cursor);
      seen.push(...page.items.map((t) => t.txHash));
      if (!page.nextCursor) break;
      // Responses carry BOTH shapes: composite preferred, legacy kept.
      expect(page.cursor).toBe(Number(page.nextCursor.split(":")[0]));
      cursor = page.nextCursor;
    }
    expect(seen).toEqual(["0xt4", "0xt3", "0xt2", "0xt1", "0xt0", "0xolder"]);

    // Legacy numeric cursor still honored with its historic semantics.
    const legacy = await service.tokenTransfers(NFT, 10, 10);
    expect(legacy.items.map((t) => t.txHash)).toEqual(["0xolder"]);
  });

  it("nft collection transfers share the same idiom", async () => {
    const { env, service } = await setup();
    await env.explorer.nft.upsertTransfers(
      [0, 1, 2].map((i) =>
        transfer({ txHash: `0xn${i}`, blockNumber: 10, logIndex: i, tokenId: String(i) }),
      ),
    );
    const page1 = await service.nftCollectionTransfers(NFT, 2);
    expect(page1.items.map((t) => t.txHash)).toEqual(["0xn2", "0xn1"]);
    expect(page1.nextCursor).toBe("10:1");
    const page2 = await service.nftCollectionTransfers(NFT, 2, page1.nextCursor);
    expect(page2.items.map((t) => t.txHash)).toEqual(["0xn0"]);
    expect(page2.nextCursor).toBeUndefined();
  });

  it("parses legacy, composite, and garbage cursors safely", () => {
    expect(parseTransferCursor(undefined)).toBeUndefined();
    expect(parseTransferCursor(123)).toEqual({ block: 123, logIndex: 0 });
    expect(parseTransferCursor("123")).toEqual({ block: 123, logIndex: 0 });
    expect(parseTransferCursor("123:45")).toEqual({ block: 123, logIndex: 45 });
    expect(parseTransferCursor("-5")).toBeUndefined();
    expect(parseTransferCursor("12:34:56")).toBeUndefined();
    expect(parseTransferCursor("abc")).toBeUndefined();
    expect(parseTransferCursor(Number.NaN)).toBeUndefined();
  });
});

describe("substitute1155Id", () => {
  it("replaces every {id} with 64-char zero-padded lowercase hex, no 0x", () => {
    const padded255 = "ff".padStart(64, "0");
    expect(substitute1155Id("https://x/{id}.json", "255")).toBe(`https://x/${padded255}.json`);
    expect(substitute1155Id("ipfs://Qm/{id}/{id}", "1")).toBe(
      `ipfs://Qm/${"1".padStart(64, "0")}/${"1".padStart(64, "0")}`,
    );
  });

  it("passes through URIs without {id} and survives bad token ids", () => {
    expect(substitute1155Id("https://x/9.json", "9")).toBe("https://x/9.json");
    expect(substitute1155Id("https://x/{id}", "not-a-number")).toBe("https://x/{id}");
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

describe("ExplorerService.nftHoldingsSummary", () => {
  const NFT2 = "0x6666666666666666666666666666666666666666";

  it("rolls holdings up per collection with registry meta, floors, and est. value", async () => {
    const { env, service } = await setup();
    // WALLET_A: two 721s of NFT, plus a 5-unit 1155 balance of NFT2.
    await env.explorer.nft.upsertTransfers([
      transfer({ txHash: "0xa", tokenId: "1", blockNumber: 10, ts: 111 }),
      transfer({ txHash: "0xb", tokenId: "2", blockNumber: 12, ts: 222 }),
      transfer({ txHash: "0xc", tokenId: "3", to: WALLET_B, blockNumber: 13, ts: 333 }),
    ]);
    await env.explorer.nft.upsert1155Transfers([
      transfer1155({ txHash: "0xd", contract: NFT2, tokenId: "9", amount: "5", blockNumber: 14, ts: 444 }),
    ]);
    // NFT has a registry row (name + cover) and a 24h floor; NFT2 has neither,
    // so it falls back to on-chain name()/symbol() and an unknown floor.
    await env.explorer.nftMarket.upsertCollection({
      contract: NFT,
      name: "Cash Cats",
      symbol: "CASHCAT",
      standard: "erc721",
      holderCount: 2,
      lifetimeSales: 10,
      firstSaleTs: 100,
      lastActivityTs: 500,
      updatedTs: 500,
      coverImage: null, // upsertCollection never writes covers…
    });
    // …the image job does, via the first-sane-image-wins setter.
    await env.explorer.nftMarket.setCollectionCoverIfEmpty(NFT, "https://img/cover.png");
    await env.explorer.nftMarket.upsertCollectionStats([
      {
        contract: NFT,
        windowSec: 86_400,
        saleCount: 3,
        volumeNative: 2,
        ammCount: 0,
        ammVolumeNative: 0,
        uniqueBuyers: 3,
        uniqueSellers: 2,
        medianNative: 0.6,
        floorNative: 0.5,
        floorSource: "last_sale",
        holders: 2,
        top10Share: null,
        washScore: 0,
        washReasons: "[]",
        computedTs: 500,
      },
    ]);

    const out = await service.nftHoldingsSummary(WALLET_A);
    expect(out.holdings.map((h) => h.contract)).toEqual([NFT2, NFT]); // biggest holding first
    const cats = out.holdings.find((h) => h.contract === NFT)!;
    expect(cats.name).toBe("Cash Cats");
    expect(cats.coverImage).toBe("https://img/cover.png");
    expect(cats.heldCount).toBe(2);
    expect(cats.floorNative).toBe(0.5);
    expect(cats.floorSource).toBe("last_sale");
    expect(cats.estValueNative).toBeCloseTo(1, 10); // 0.5 floor × 2 held

    const other = out.holdings.find((h) => h.contract === NFT2)!;
    expect(other.heldCount).toBe(5);
    expect(other.name).toBe("Moon Punks"); // eth_call fallback, no registry row
    expect(other.coverImage).toBeNull();
    expect(other.floorNative).toBeNull();
    expect(other.floorSource).toBeNull();
    expect(other.estValueNative).toBeNull(); // unknown floor → no invented value
  });

  it("drops collections spent back to zero and serves empty when disabled", async () => {
    const { env, service } = await setup();
    await env.explorer.nft.upsert1155Transfers([
      transfer1155({ txHash: "0xe", contract: NFT2, tokenId: "9", amount: "5", blockNumber: 14, ts: 444 }),
      transfer1155({
        txHash: "0xf",
        contract: NFT2,
        tokenId: "9",
        from: WALLET_A,
        to: WALLET_B,
        amount: "5",
        blockNumber: 15,
        ts: 555,
      }),
    ]);
    expect((await service.nftHoldingsSummary(WALLET_A)).holdings).toEqual([]);

    const off = await setup({ nft: false });
    expect(await off.service.nftHoldingsSummary(WALLET_A)).toEqual({ holdings: [] });
  });
});

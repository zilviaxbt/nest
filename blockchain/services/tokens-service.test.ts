import { describe, expect, it, vi } from "vitest";
import { TokensService } from "@/blockchain/services/tokens-service";
import { isStubTokenInfo } from "@/blockchain/adapters/nest-indexer";
import type { BlockchainProvider } from "@/blockchain/interfaces/blockchain-provider";
import type { IndexerPort } from "@/blockchain/interfaces/indexer-port";
import type { TokenInfo } from "@/blockchain/types/token";

const ADDR = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

/** Exactly the shape NestIndexer.fetchTokenMetadata fabricates for unindexed addresses. */
function makeStub(addr: string): TokenInfo {
  return {
    address: addr.toLowerCase(),
    symbol: addr.slice(0, 8),
    name: addr,
    decimals: 18,
    image: "https://img.example/fallback.png",
    priceUsd: null,
  };
}

function makeReal(addr: string): TokenInfo {
  return {
    address: addr,
    symbol: "PEPE",
    name: "Pepe",
    decimals: 18,
    image: "https://img.example/pepe.png",
    priceUsd: 1.5,
    marketCapUsd: 1_000_000,
  };
}

function makeIndexer(meta: Record<string, TokenInfo>) {
  const fetchTokenMetadata = vi.fn(async () => meta);
  return {
    indexer: { fetchTokenMetadata } as unknown as IndexerPort,
    fetchTokenMetadata,
  };
}

function makeProvider(opts?: { configured?: boolean }) {
  const getToken = vi.fn(async (address: string) => ({
    address,
    symbol: "REAL",
    name: "Real Token",
    decimals: 6,
    totalSupply: "123000000",
  }));
  const callContract = vi.fn(async () => 5_000_000n);
  const provider = {
    isConfigured: () => opts?.configured !== false,
    getToken,
    callContract,
  } as unknown as BlockchainProvider;
  return { provider, getToken, callContract };
}

describe("isStubTokenInfo", () => {
  it("recognises the fabricated stub shape", () => {
    expect(isStubTokenInfo(makeStub(ADDR))).toBe(true);
  });

  it("recognises stubs built from checksummed input", () => {
    const mixed = "0xAaAaAaAaAaaaAAaaaaAAAAaaaaAaaaaaaaaaaaaa";
    expect(
      isStubTokenInfo({
        address: mixed.toLowerCase(),
        symbol: mixed.slice(0, 8),
        name: mixed,
      }),
    ).toBe(true);
  });

  it("does not flag real metadata", () => {
    expect(isStubTokenInfo(makeReal(ADDR))).toBe(false);
  });

  it("does not flag a token whose symbol merely starts like an address", () => {
    expect(
      isStubTokenInfo({ address: ADDR, symbol: ADDR.slice(0, 8), name: "0xToken" }),
    ).toBe(false);
  });
});

describe("TokensService.getToken", () => {
  it("prefers real indexer metadata (image/priceUsd) and only reads totalSupply on-chain", async () => {
    const { indexer } = makeIndexer({ [ADDR]: makeReal(ADDR) });
    const { provider, getToken, callContract } = makeProvider();
    const service = new TokensService(provider, indexer);

    const token = await service.getToken(ADDR);

    expect(token).toMatchObject({
      symbol: "PEPE",
      name: "Pepe",
      decimals: 18,
      image: "https://img.example/pepe.png",
      priceUsd: 1.5,
      totalSupply: "5000000",
    });
    // The whole point: no 4-call metadata read when the indexer has the token.
    expect(getToken).not.toHaveBeenCalled();
    expect(callContract).toHaveBeenCalledTimes(1);
    expect(callContract).toHaveBeenCalledWith(
      expect.objectContaining({ functionName: "totalSupply" }),
    );
  });

  it("keeps indexer metadata when the totalSupply read fails", async () => {
    const { indexer } = makeIndexer({ [ADDR]: makeReal(ADDR) });
    const { provider, callContract } = makeProvider();
    callContract.mockRejectedValueOnce(new Error("rpc down"));
    const service = new TokensService(provider, indexer);

    const token = await service.getToken(ADDR);

    expect(token?.symbol).toBe("PEPE");
    expect(token?.totalSupply).toBeUndefined();
  });

  it("falls back to on-chain metadata when the indexer only has a stub", async () => {
    const { indexer } = makeIndexer({ [ADDR]: makeStub(ADDR) });
    const { provider, getToken } = makeProvider();
    const service = new TokensService(provider, indexer);

    const token = await service.getToken(ADDR);

    // Stub symbol/name/decimals must never win over the chain truth…
    expect(token).toMatchObject({
      symbol: "REAL",
      name: "Real Token",
      decimals: 6,
      totalSupply: "123000000",
    });
    // …but the stub's fallback image is kept (chain reads carry no image).
    expect(token?.image).toBe("https://img.example/fallback.png");
    expect(getToken).toHaveBeenCalledTimes(1);
  });

  it("serves the stub as a last resort when no RPC is configured", async () => {
    const { indexer } = makeIndexer({ [ADDR]: makeStub(ADDR) });
    const { provider, getToken } = makeProvider({ configured: false });
    const service = new TokensService(provider, indexer);

    const token = await service.getToken(ADDR);

    expect(token?.symbol).toBe(ADDR.slice(0, 8));
    expect(getToken).not.toHaveBeenCalled();
  });

  it("serves the stub when the chain read also fails", async () => {
    const { indexer } = makeIndexer({ [ADDR]: makeStub(ADDR) });
    const { provider, getToken, callContract } = makeProvider();
    getToken.mockResolvedValueOnce(null as never);
    callContract.mockRejectedValueOnce(new Error("not a token"));
    const service = new TokensService(provider, indexer);

    const token = await service.getToken(ADDR);

    expect(token?.symbol).toBe(ADDR.slice(0, 8));
  });
});

describe("TokensService.getTokenMetadataBatch", () => {
  it("resolves stubs on-chain but leaves real indexer rows untouched", async () => {
    const realAddr = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const { indexer } = makeIndexer({
      [ADDR]: makeStub(ADDR),
      [realAddr]: makeReal(realAddr),
    });
    const { provider, getToken } = makeProvider();
    const service = new TokensService(provider, indexer);

    const batch = await service.getTokenMetadataBatch([ADDR, realAddr]);

    expect(batch[realAddr]?.symbol).toBe("PEPE");
    expect(batch[ADDR]).toMatchObject({ symbol: "REAL", decimals: 6 });
    // Stub's fallback image survives the merge.
    expect(batch[ADDR]?.image).toBe("https://img.example/fallback.png");
    // Only the stub triggered a chain read.
    expect(getToken).toHaveBeenCalledTimes(1);
  });
});

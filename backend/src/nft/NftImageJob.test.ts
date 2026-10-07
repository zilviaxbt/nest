import { beforeEach, describe, expect, it, vi } from "vitest";

import type { IExplorerRepositories } from "../database/repositories/explorer";
import type { IChainClient, ILogger } from "../interfaces";
import type { StoredNftToken } from "../types";

const http = vi.hoisted(() => ({ fetchPublicBytes: vi.fn(), reportPublicHttpFailures: vi.fn() }));
vi.mock("../utils/publicHttp", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/publicHttp")>()),
  fetchPublicBytes: http.fetchPublicBytes,
  reportPublicHttpFailures: http.reportPublicHttpFailures,
}));

import { PublicHttpError } from "../utils/publicHttp";
import { NFT_IMAGE_FETCH_TIMEOUT_MS, NFT_METADATA_JSON_MAX_BYTES } from "./nftImage";
import { NftImageJob } from "./NftImageJob";

/**
 * Phase B's priority lane must serve the board users SEE: the /nft front
 * page renders the 24h window, and a collection hot today can sit outside
 * the 30-day top-48 (2026-08-31: 17 of 30 front-page collections coverless
 * while the lane ground through last month's list).
 */

const noop = () => {};
const logger = {
  child: () => ({ info: noop, warn: noop, error: noop, debug: noop }),
} as unknown as ILogger;

const DAY_HOT = "0xdayhot00000000000000000000000000000000dd";
const MONTH_HOT = "0xmonthhot000000000000000000000000000000mm";

function pendingToken(contract: string, tokenId: string): StoredNftToken {
  return {
    contract,
    tokenId,
    owner: "0xowner00000000000000000000000000000000oo",
    lastBlock: 10,
    lastLogIndex: 0,
    lastTs: 1_000,
    tokenUri: null,
    imageUrl: null,
    metadataFetchedTs: null,
  };
}

function harness() {
  const leaderboardCalls: number[] = [];
  const sortCalls: string[] = [];
  const perContractCalls: string[] = [];
  const explorer = {
    nft: {
      listUriPendingForContract: async (contract: string, _now: number, _retry: number, limit: number) => {
        perContractCalls.push(contract);
        // Both boards' collections have pending tokens; budget decides.
        return [pendingToken(contract, "1")].slice(0, limit);
      },
      listUriPending: async () => [],
    },
    nftMarket: {
      leaderboard: async (windowSec: number, sort: string) => {
        leaderboardCalls.push(windowSec);
        sortCalls.push(sort);
        const contract = windowSec === 86_400 ? DAY_HOT : MONTH_HOT;
        return [
          { stats: { contract }, collection: { contract } },
        ] as never;
      },
    },
  } as unknown as IExplorerRepositories;
  const job = new NftImageJob(explorer, {} as IChainClient, logger);
  return { job, leaderboardCalls, sortCalls, perContractCalls };
}

describe("NftImageJob.pickUriPending", () => {
  it("consults the 24h board FIRST, then 30d, deduped", async () => {
    const { job, leaderboardCalls, sortCalls, perContractCalls } = harness();
    const picked = await (
      job as unknown as { pickUriPending(now: number, budget: number): Promise<StoredNftToken[]> }
    ).pickUriPending(2_000, 8);

    expect(leaderboardCalls).toContain(86_400);
    expect(leaderboardCalls).toContain(30 * 86_400);
    // The page's own sort (unique buyers) must be among the consulted boards —
    // the 08-31 coverless page was a volume-only lane missing buyer-sorted rows.
    expect(sortCalls).toContain("unique_buyers");
    // The front page's collection is served before last month's.
    expect(perContractCalls[0]).toBe(DAY_HOT);
    expect(picked.map((t) => t.contract)).toEqual([DAY_HOT, MONTH_HOT]);
  });

  it("a tight budget goes entirely to the 24h board's collections", async () => {
    const { job } = harness();
    const picked = await (
      job as unknown as { pickUriPending(now: number, budget: number): Promise<StoredNftToken[]> }
    ).pickUriPending(2_000, 1);
    expect(picked.map((t) => t.contract)).toEqual([DAY_HOT]);
  });
});

describe("NftImageJob.pickUriPending breadth-first", () => {
  it("gives every board collection one attempt before any collection gets two", async () => {
    const C1 = "0xc1c1000000000000000000000000000000000001";
    const C2 = "0xc2c2000000000000000000000000000000000002";
    const explorer = {
      nft: {
        listUriPendingForContract: async (contract: string, _n: number, _r: number, limit: number) =>
          ["1", "2", "3"].slice(0, limit).map((id) => pendingToken(contract, id)),
        listUriPending: async () => [],
      },
      nftMarket: {
        leaderboard: async (windowSec: number) =>
          (windowSec === 86_400
            ? [{ stats: { contract: C1 } }, { stats: { contract: C2 } }]
            : []) as never,
      },
    } as unknown as IExplorerRepositories;
    const job = new NftImageJob(explorer, {} as IChainClient, logger);
    const picked = await (
      job as unknown as { pickUriPending(now: number, budget: number): Promise<StoredNftToken[]> }
    ).pickUriPending(2_000, 3);

    expect(picked.map((t) => `${t.contract}#${t.tokenId}`)).toEqual([
      `${C1}#1`, // breadth: one each first
      `${C2}#1`,
      `${C1}#2`, // then depth with what remains
    ]);
  });
});

describe("NftImageJob.resolveImage", () => {
  const resolveImage = (uri: string) =>
    (new NftImageJob({} as IExplorerRepositories, {} as IChainClient, logger) as unknown as {
      resolveImage(tokenUri: string | null): Promise<string | null>;
    }).resolveImage(uri);
  const answer = (status: number, body: string) => ({
    status,
    headers: { "content-type": "application/json" },
    body: Buffer.from(body, "utf8"),
  });

  beforeEach(() => {
    http.fetchPublicBytes.mockReset();
  });

  it("parses BOM-prefixed metadata fetched through the public-address fetcher", async () => {
    // The #37 fix lives on this line; #87's version of it dropped stripBom.
    http.fetchPublicBytes.mockResolvedValueOnce(
      answer(200, `\uFEFF${JSON.stringify({ image: "https://img.example/1.png" })}`),
    );
    expect(await resolveImage("https://meta.example/1.json")).toBe("https://img.example/1.png");
    expect(http.fetchPublicBytes).toHaveBeenCalledWith("https://meta.example/1.json", {
      timeoutMs: NFT_IMAGE_FETCH_TIMEOUT_MS,
      maxBytes: NFT_METADATA_JSON_MAX_BYTES,
      headers: { Accept: "application/json" },
    });
  });

  it("returns null for a non-2xx answer, unparseable JSON and any refusal, never throwing", async () => {
    http.fetchPublicBytes
      .mockResolvedValueOnce(answer(404, JSON.stringify({ image: "https://img.example/1.png" })))
      .mockResolvedValueOnce(answer(200, "{not json"))
      .mockRejectedValueOnce(new PublicHttpError("destination", "Metadata destination must be public"));
    for (let i = 0; i < 3; i++) expect(await resolveImage("https://meta.example/1.json")).toBeNull();
  });

  it("decodes on-chain data URIs locally and skips non-http schemes without fetching", async () => {
    const doc = Buffer.from(`\uFEFF${JSON.stringify({ image: "https://img.example/2.png" })}`).toString("base64");
    expect(await resolveImage(`data:application/json;base64,${doc}`)).toBe("https://img.example/2.png");
    expect(await resolveImage("ftp://meta.example/1.json")).toBeNull();
    expect(http.fetchPublicBytes).not.toHaveBeenCalled();
  });
});

describe("NftImageJob pass", () => {
  it("reports fetch failures on a pass that stored nothing, the case the counts exist for", async () => {
    http.fetchPublicBytes.mockReset();
    http.reportPublicHttpFailures.mockReset();
    http.fetchPublicBytes.mockRejectedValue(new PublicHttpError("port", "Unsupported metadata port"));
    const jobLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const contract = "0xc1c1000000000000000000000000000000000001";
    const explorer = {
      nft: {
        listImagePending: async () => [{ ...pendingToken(contract, "1"), tokenUri: "http://meta.example:8080/1.json" }],
        setImage: vi.fn(async () => {}),
        listUriPendingForContract: async () => [],
        listUriPending: async () => [],
      },
      nftMarket: { leaderboard: async () => [], setCollectionCoverIfEmpty: vi.fn() },
    };
    const job = new NftImageJob(
      explorer as unknown as IExplorerRepositories,
      {} as IChainClient,
      { child: () => jobLogger } as unknown as ILogger,
    );
    await (job as unknown as { tick(): Promise<void> }).tick();
    expect(explorer.nft.setImage).toHaveBeenCalledWith(contract, "1", null, expect.any(Number));
    expect(http.reportPublicHttpFailures).toHaveBeenCalledWith(jobLogger);
  });
});

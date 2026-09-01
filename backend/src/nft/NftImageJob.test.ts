import { describe, expect, it } from "vitest";

import type { IExplorerRepositories } from "../database/repositories/explorer";
import type { IChainClient, ILogger } from "../interfaces";
import type { StoredNftToken } from "../types";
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

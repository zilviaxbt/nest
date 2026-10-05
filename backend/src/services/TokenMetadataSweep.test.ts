import { describe, expect, it } from "vitest";

import type { TokenMetadata } from "../chain/Contracts";
import type { ITokenRepository } from "../interfaces";
import { makeEnv, NoopLogger } from "../test/kit";
import type { Token } from "../types";
import {
  META_TOKEN_SWEEP_CURSOR,
  META_TOKEN_SWEEP_DONE,
  TOKEN_SWEEP_MAX_PAGE_OUTAGES,
  TokenMetadataSweep,
} from "./TokenMetadataSweep";

/**
 * The whole-table reset path for substituted token values. SupplyBackfiller
 * and TokenMetadataRefresher read only the newest rows by first_seen_block,
 * and first_seen_block is the sighting event's block, so a row first resolved
 * by gap replay sits below both windows. These run over the real SQLite token
 * and meta repositories.
 */

const TRANSIENT = new Error('RPC "call" failed after 3 attempt(s): JSON-RPC error -32005: limit exceeded');

function addr(prefix: string, n: number): string {
  return `0x${prefix}${n.toString(16).padStart(40 - prefix.length, "0")}`;
}

function shortForm(address: string): string {
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}

function realRow(address: string, over: Partial<Token> = {}): Token {
  return {
    address,
    symbol: "REAL",
    name: "Real Token",
    decimals: 6,
    totalSupply: "5",
    firstSeenBlock: 50_000,
    logoUrl: "",
    ...over,
  };
}

interface Answer {
  decimals?: number | Error;
  supply?: string | Error;
  meta?: TokenMetadata | Error;
}

function answerOf<T>(value: T | Error | undefined, otherwise: T): T {
  if (value instanceof Error) throw value;
  return value ?? otherwise;
}

/** Contracts as the post-fix client sees it: unknown addresses answer with the substitutes. */
function fakeContracts(answers: Map<string, Answer>, onCall?: () => void) {
  const calls: string[] = [];
  const contracts = {
    getDecimals: async (a: string) => {
      calls.push(`decimals:${a}`);
      onCall?.();
      return answerOf(answers.get(a)?.decimals, 18);
    },
    getTotalSupply: async (a: string) => {
      calls.push(`supply:${a}`);
      onCall?.();
      return answerOf(answers.get(a)?.supply, "0");
    },
    getTokenMetadata: async (a: string) => {
      calls.push(`meta:${a}`);
      onCall?.();
      return answerOf(answers.get(a)?.meta, {
        symbol: shortForm(a),
        name: shortForm(a),
        decimals: 18,
        totalSupply: "0",
      });
    },
  };
  return { contracts, calls };
}

async function harness(rows: Token[], answers: Map<string, Answer>) {
  const { repos } = makeEnv();
  for (const row of rows) await repos.tokens.upsert(row);
  const upserts: string[] = [];
  let pages = 0;
  const tokens: ITokenRepository = {
    ...repos.tokens,
    upsert: async (t) => {
      upserts.push(t.address);
      await repos.tokens.upsert(t);
    },
    listAfter: async (after, limit) => {
      pages++;
      return repos.tokens.listAfter(after, limit);
    },
  };
  const stopHook: { onCall?: () => void } = {};
  const { contracts, calls } = fakeContracts(answers, () => stopHook.onCall?.());
  const sweep = new TokenMetadataSweep(
    tokens,
    contracts as never,
    { getBlockNumber: async () => 1_000 } as never,
    repos.meta,
    new NoopLogger(),
  );
  return {
    sweep,
    repos,
    calls,
    upserts,
    stopHook,
    pages: () => pages,
  };
}

describe("TokenMetadataSweep", () => {
  it("corrects a row that sits below the newest-row windows, walking every page by address", async () => {
    const healthy = Array.from({ length: 1_100 }, (_, i) =>
      realRow(addr("1", i), { firstSeenBlock: 10_000 + i }),
    );
    // First sighted in a replayed range: the oldest first_seen_block, the last address.
    const replayed = addr("ff", 1);
    const h = await harness(
      [...healthy, realRow(replayed, { decimals: 18, firstSeenBlock: 1 })],
      new Map([[replayed, { decimals: 6 }]]),
    );
    expect((await h.repos.tokens.list(1_100)).map((t) => t.address)).not.toContain(replayed);

    expect(await h.sweep.run()).toBe("done");

    const healed = await h.repos.tokens.get(replayed);
    expect(healed?.decimals).toBe(6);
    expect(healed?.firstSeenBlock).toBe(1);
    // The healthy rows carry no substitute, so only the replayed row costs RPC.
    expect(h.calls).toEqual([`decimals:${replayed}`]);
    expect(h.pages()).toBe(4);
    expect(await h.repos.meta.get(META_TOKEN_SWEEP_CURSOR)).toBe(replayed);
    expect(await h.repos.meta.get(META_TOKEN_SWEEP_DONE)).toBeDefined();
  });

  it("replaces only substituted fields, and only with a real answer", async () => {
    const decOnly = addr("a", 1);
    const zeroSupply = addr("a", 2);
    const labels = addr("a", 3);
    const mixed = addr("a", 4);
    const honest18 = addr("a", 5);
    const h = await harness(
      [
        realRow(decOnly, { decimals: 18 }),
        realRow(zeroSupply, { totalSupply: "0" }),
        realRow(labels, { symbol: labels.slice(0, 8), name: labels, decimals: 18, totalSupply: "0" }),
        realRow(mixed, { name: mixed }),
        realRow(honest18, { decimals: 18 }),
      ],
      new Map<string, Answer>([
        [decOnly, { decimals: 6 }],
        [zeroSupply, { supply: "1000" }],
        [labels, { meta: { symbol: "USDC", name: "USD Coin", decimals: 6, totalSupply: "1000" } }],
        // symbol() and decimals() now fail deterministically, totalSupply() answers 0.
        [mixed, { meta: { symbol: shortForm(mixed), name: "Mixed Token", decimals: 18, totalSupply: "0" } }],
        [honest18, { decimals: 18 }],
      ]),
    );

    expect(await h.sweep.run()).toBe("done");

    expect(await h.repos.tokens.get(decOnly)).toMatchObject({ decimals: 6, totalSupply: "5", symbol: "REAL" });
    expect(await h.repos.tokens.get(zeroSupply)).toMatchObject({ decimals: 6, totalSupply: "1000" });
    expect(await h.repos.tokens.get(labels)).toMatchObject({
      symbol: "USDC",
      name: "USD Coin",
      decimals: 6,
      totalSupply: "1000",
    });
    expect(await h.repos.tokens.get(mixed)).toMatchObject({
      symbol: "REAL",
      name: "Mixed Token",
      decimals: 6,
      totalSupply: "5",
    });
    expect(h.upserts.sort()).toEqual([decOnly, zeroSupply, labels, mixed].sort());
    // Real labels: only the substitutable reads are made.
    expect(h.calls.filter((c) => c.endsWith(decOnly))).toEqual([`decimals:${decOnly}`]);
    expect(h.calls.filter((c) => c.endsWith(zeroSupply))).toEqual([`supply:${zeroSupply}`]);
  });

  it("leaves a row whose read failed untouched and moves on when the rest of the page answered", async () => {
    const ok = addr("b", 1);
    const dark = addr("b", 2);
    const h = await harness(
      [realRow(ok, { decimals: 18 }), realRow(dark, { decimals: 18, totalSupply: "0" })],
      new Map<string, Answer>([
        [ok, { decimals: 6 }],
        [dark, { decimals: TRANSIENT, supply: TRANSIENT }],
      ]),
    );

    expect(await h.sweep.run()).toBe("done");

    expect((await h.repos.tokens.get(ok))?.decimals).toBe(6);
    expect(await h.repos.tokens.get(dark)).toMatchObject({ decimals: 18, totalSupply: "0" });
    expect(h.upserts).toEqual([ok]);
  });

  it("retries a page where every read failed instead of stepping past it", async () => {
    const first = addr("c", 1);
    const second = addr("c", 2);
    const answers = new Map<string, Answer>([
      [first, { decimals: TRANSIENT }],
      [second, { decimals: TRANSIENT }],
    ]);
    const h = await harness([realRow(first, { decimals: 18 }), realRow(second, { decimals: 18 })], answers);

    expect(await h.sweep.run()).toBe("retry");
    expect(await h.repos.meta.get(META_TOKEN_SWEEP_CURSOR)).toBeUndefined();
    expect(await h.repos.meta.get(META_TOKEN_SWEEP_DONE)).toBeUndefined();

    answers.set(first, { decimals: 6 });
    answers.set(second, { decimals: 8 });
    expect(await h.sweep.run()).toBe("done");
    expect((await h.repos.tokens.get(first))?.decimals).toBe(6);
    expect((await h.repos.tokens.get(second))?.decimals).toBe(8);
  });

  it("steps past an always-failing page only after the bounded number of attempts", async () => {
    const stuck = addr("d", 1);
    const h = await harness(
      [realRow(stuck, { decimals: 18 })],
      new Map<string, Answer>([[stuck, { decimals: TRANSIENT }]]),
    );

    for (let i = 1; i < TOKEN_SWEEP_MAX_PAGE_OUTAGES; i++) {
      expect(await h.sweep.run()).toBe("retry");
    }
    expect(await h.sweep.run()).toBe("done");
    expect((await h.repos.tokens.get(stuck))?.decimals).toBe(18);
    expect(h.upserts).toEqual([]);
  });

  it("resumes after the stored cursor, and does nothing once the done key is set", async () => {
    const before = addr("e", 1);
    const after = addr("e", 2);
    const h = await harness(
      [realRow(before, { decimals: 18 }), realRow(after, { decimals: 18 })],
      new Map<string, Answer>([
        [before, { decimals: 6 }],
        [after, { decimals: 6 }],
      ]),
    );
    await h.repos.meta.set(META_TOKEN_SWEEP_CURSOR, before);

    expect(await h.sweep.run()).toBe("done");
    expect(h.calls).toEqual([`decimals:${after}`]);
    expect((await h.repos.tokens.get(before))?.decimals).toBe(18);

    const pagesBefore = h.pages();
    expect(await h.sweep.run()).toBe("done");
    expect(h.pages()).toBe(pagesBefore);
    expect(h.calls).toEqual([`decimals:${after}`]);
  });

  it("does not checkpoint a page it was stopped inside", async () => {
    const rows = Array.from({ length: 15 }, (_, i) => realRow(addr("f", i), { decimals: 18 }));
    const h = await harness(rows, new Map(rows.map((r) => [r.address, { decimals: 6 }])));
    h.stopHook.onCall = () => void h.sweep.stop();

    expect(await h.sweep.run()).toBe("stopped");
    expect(await h.repos.meta.get(META_TOKEN_SWEEP_CURSOR)).toBeUndefined();
    expect(await h.repos.meta.get(META_TOKEN_SWEEP_DONE)).toBeUndefined();
    // The first batch finished; the page's remaining candidates were never read.
    expect(h.calls).toHaveLength(10);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseUnits } from "viem";
import { NestHoldingsService } from "./nest-holdings-service";
import { resetSwapConfigCache } from "../config/swap-config";

/**
 * Characterization tests for the on-chain $NEST valuation behind the fee
 * discount. Money-path invariant: any failure (no RPC, revert, price API down,
 * bad price) must produce `usdValue: null`, which callers treat as "does not
 * qualify" — a fault can cost a holder their discount but can never grant one.
 * The RPC client and the analytics fetch are stubbed; tests never touch the
 * network.
 */

const WALLET = "0x1111111111111111111111111111111111111111";
// A wallet with letters so lowercase vs checksummed casing actually differs.
const WALLET_MIXED = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
const NEST_TOKEN = "0x020bfc650a365f8bb26819deaabf3e21291018b4";
// getSwapConfig checksums the token; the service lowercases it for the URL.
const PRICE_URL = `http://analytics.test/api/tokens/${NEST_TOKEN}?lite=1`;

const rpc = vi.hoisted(() => ({
  getRpcClient: vi.fn<(chainId: number) => unknown>(),
}));

vi.mock("../rpc/rpc-clients", () => ({
  getRpcClient: rpc.getRpcClient,
}));

interface ReadArgs {
  functionName: string;
}

/** viem PublicClient stand-in whose decimals/balanceOf reads are scripted. */
function fakeClient(
  opts: {
    decimals?: number | (() => number | Promise<number>);
    balanceOf?: bigint | (() => bigint | Promise<bigint>);
  } = {}
) {
  const readContract = vi.fn(async (args: ReadArgs) => {
    if (args.functionName === "decimals") {
      const d = opts.decimals ?? 18;
      return typeof d === "function" ? await d() : d;
    }
    if (args.functionName === "balanceOf") {
      const b = opts.balanceOf ?? parseUnits("0", 18);
      return typeof b === "function" ? await b() : b;
    }
    throw new Error(`unexpected contract read: ${args.functionName}`);
  });
  return { readContract };
}

function callsTo(client: { readContract: ReturnType<typeof vi.fn> }, fn: string): number {
  return client.readContract.mock.calls.filter((c) => (c[0] as ReadArgs).functionName === fn).length;
}

/** Scripted global fetch. Returns the mock so URLs/options can be asserted. */
function stubFetch(impl: (url: string, init?: RequestInit) => unknown) {
  const mock = vi.fn(async (url: string, init?: RequestInit) => impl(url, init));
  vi.stubGlobal("fetch", mock);
  return mock;
}

function priceResponse(priceUsd: unknown, ok = true) {
  return { ok, status: ok ? 200 : 502, json: async () => ({ priceUsd }) };
}

describe("NestHoldingsService", () => {
  beforeEach(() => {
    resetSwapConfigCache();
    process.env.NEST_TOKEN_ADDRESS = NEST_TOKEN;
    process.env.NEST_API_URL = "http://analytics.test/api";
    process.env.NEST_FEE_HOLDINGS_TTL_SECONDS = "30";
    rpc.getRpcClient.mockReset();
  });

  afterEach(() => {
    resetSwapConfigCache();
    delete process.env.NEST_TOKEN_ADDRESS;
    delete process.env.NEST_API_URL;
    delete process.env.NEST_FEE_HOLDINGS_TTL_SECONDS;
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  describe("valuation", () => {
    it("returns the empty holding when no $NEST token is configured (no RPC, no fetch)", async () => {
      delete process.env.NEST_TOKEN_ADDRESS;
      resetSwapConfigCache();
      const fetchMock = stubFetch(() => priceResponse(1));

      const res = await new NestHoldingsService().getHoldingUsd(WALLET);

      expect(res).toEqual({ balance: 0, priceUsd: null, usdValue: null });
      expect(rpc.getRpcClient).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("returns the empty holding for a malformed wallet without touching the chain", async () => {
      stubFetch(() => priceResponse(1));

      const res = await new NestHoldingsService().getHoldingUsd("not-a-wallet");

      expect(res).toEqual({ balance: 0, priceUsd: null, usdValue: null });
      expect(rpc.getRpcClient).not.toHaveBeenCalled();
    });

    it("values balance × price from the analytics backend, with the abort signal wired", async () => {
      const client = fakeClient({ decimals: 18, balanceOf: parseUnits("100", 18) });
      rpc.getRpcClient.mockReturnValue(client);
      const fetchMock = stubFetch(() => priceResponse(2.5));

      const res = await new NestHoldingsService().getHoldingUsd(WALLET);

      expect(res).toEqual({ balance: 100, priceUsd: 2.5, usdValue: 250 });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0]!;
      expect(url).toBe(PRICE_URL);
      expect(init?.cache).toBe("no-store");
      // The 2.5s timeout path exists: the request carries an abortable signal.
      expect(init?.signal).toBeInstanceOf(AbortSignal);
    });

    it("scales the raw balance by the token's on-chain decimals", async () => {
      const client = fakeClient({ decimals: 6, balanceOf: parseUnits("5", 6) });
      rpc.getRpcClient.mockReturnValue(client);
      stubFetch(() => priceResponse(1));

      const res = await new NestHoldingsService().getHoldingUsd(WALLET);

      expect(res.balance).toBe(5);
      expect(res.usdValue).toBe(5);
    });

    it("falls back to 18 decimals when the decimals read fails", async () => {
      const client = fakeClient({
        decimals: () => {
          throw new Error("decimals revert");
        },
        balanceOf: parseUnits("1", 18),
      });
      rpc.getRpcClient.mockReturnValue(client);
      stubFetch(() => priceResponse(1));

      const res = await new NestHoldingsService().getHoldingUsd(WALLET);

      // A failed decimals read does not fail the valuation; 18 is assumed.
      expect(res.balance).toBe(1);
      expect(res.usdValue).toBe(1);
    });
  });

  describe("TTL cache", () => {
    it("serves a repeat lookup within the TTL from cache (no re-read, no re-fetch)", async () => {
      const client = fakeClient({ balanceOf: parseUnits("10", 18) });
      rpc.getRpcClient.mockReturnValue(client);
      const fetchMock = stubFetch(() => priceResponse(2));
      const svc = new NestHoldingsService();

      const first = await svc.getHoldingUsd(WALLET);
      const second = await svc.getHoldingUsd(WALLET);

      expect(second).toEqual(first);
      expect(callsTo(client, "balanceOf")).toBe(1);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("re-reads the balance once the TTL expires; decimals stay cached for the service lifetime", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const client = fakeClient({ balanceOf: parseUnits("10", 18) });
      rpc.getRpcClient.mockReturnValue(client);
      stubFetch(() => priceResponse(2));
      const svc = new NestHoldingsService();

      await svc.getHoldingUsd(WALLET);
      // NEST_FEE_HOLDINGS_TTL_SECONDS=30 → one second past expiry.
      vi.setSystemTime(Date.now() + 31_000);
      await svc.getHoldingUsd(WALLET);

      expect(callsTo(client, "balanceOf")).toBe(2);
      // CHARACTERIZATION: decimals are cached forever on the instance (a token
      // cannot change its decimals), so only the first lookup reads them.
      expect(callsTo(client, "decimals")).toBe(1);
    });

    it("keys the cache case-insensitively — one read for lowercase and checksummed forms", async () => {
      const client = fakeClient({ balanceOf: parseUnits("10", 18) });
      rpc.getRpcClient.mockReturnValue(client);
      stubFetch(() => priceResponse(2));
      const svc = new NestHoldingsService();

      await svc.getHoldingUsd(WALLET_MIXED.toLowerCase());
      await svc.getHoldingUsd(WALLET_MIXED);

      expect(callsTo(client, "balanceOf")).toBe(1);
    });

    it("reads each wallet separately but shares one cached price across wallets", async () => {
      const client = fakeClient({ balanceOf: parseUnits("10", 18) });
      rpc.getRpcClient.mockReturnValue(client);
      const fetchMock = stubFetch(() => priceResponse(2));
      const svc = new NestHoldingsService();

      await svc.getHoldingUsd(WALLET);
      await svc.getHoldingUsd(WALLET_MIXED);

      expect(callsTo(client, "balanceOf")).toBe(2);
      // The $NEST price is not per-wallet; the second lookup reuses it.
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  describe("failure → null (caller falls back to the standard fee)", () => {
    it("returns the empty holding when no RPC client is configured", async () => {
      rpc.getRpcClient.mockReturnValue(null);
      const fetchMock = stubFetch(() => priceResponse(1));

      const res = await new NestHoldingsService().getHoldingUsd(WALLET);

      expect(res).toEqual({ balance: 0, priceUsd: null, usdValue: null });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("returns the empty holding on a balance-read failure and never fetches a price", async () => {
      const client = fakeClient({
        balanceOf: () => {
          throw new Error("execution reverted");
        },
      });
      rpc.getRpcClient.mockReturnValue(client);
      const fetchMock = stubFetch(() => priceResponse(1));

      const res = await new NestHoldingsService().getHoldingUsd(WALLET);

      expect(res).toEqual({ balance: 0, priceUsd: null, usdValue: null });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("negative-caches a failed read for the full TTL", async () => {
      // CHARACTERIZATION: the EMPTY result of a failed read is cached exactly
      // like a success, so an RPC blip removes this wallet's discount for up to
      // NEST_FEE_HOLDINGS_TTL_SECONDS even after the RPC recovers. Fails in the
      // safe direction (standard fee, never an unearned discount) and keeps a
      // dead RPC from being hammered on every quote — but a holder can be
      // briefly overcharged relative to their tier.
      const broken = fakeClient({
        balanceOf: () => {
          throw new Error("rpc down");
        },
      });
      rpc.getRpcClient.mockReturnValue(broken);
      stubFetch(() => priceResponse(2));
      const svc = new NestHoldingsService();

      const first = await svc.getHoldingUsd(WALLET);
      expect(first.usdValue).toBeNull();

      // RPC comes back healthy within the TTL — the cached failure still wins.
      const healthy = fakeClient({ balanceOf: parseUnits("10", 18) });
      rpc.getRpcClient.mockReturnValue(healthy);
      const second = await svc.getHoldingUsd(WALLET);

      expect(second.usdValue).toBeNull();
      expect(callsTo(healthy, "balanceOf")).toBe(0);
    });

    it("reports the balance but a null valuation when the price endpoint answers non-OK", async () => {
      const client = fakeClient({ balanceOf: parseUnits("100", 18) });
      rpc.getRpcClient.mockReturnValue(client);
      stubFetch(() => priceResponse(2.5, false));

      const res = await new NestHoldingsService().getHoldingUsd(WALLET);

      expect(res.balance).toBe(100);
      expect(res.priceUsd).toBeNull();
      // No price → no USD value → the caller charges the standard fee.
      expect(res.usdValue).toBeNull();
    });

    it("rejects zero, negative, non-finite and non-number priceUsd values", async () => {
      const badPrices: unknown[] = [0, -1, Number.NaN, Infinity, "2.5", null, undefined];
      for (const priceUsd of badPrices) {
        rpc.getRpcClient.mockReturnValue(fakeClient({ balanceOf: parseUnits("100", 18) }));
        stubFetch(() => priceResponse(priceUsd));
        // Fresh service per case: the price cache would otherwise pin the first
        // answer for the TTL.
        const res = await new NestHoldingsService().getHoldingUsd(WALLET);
        expect(res.priceUsd, `priceUsd=${String(priceUsd)}`).toBeNull();
        expect(res.usdValue, `priceUsd=${String(priceUsd)}`).toBeNull();
      }
    });

    it("treats a rejected/aborted price fetch as no price", async () => {
      const client = fakeClient({ balanceOf: parseUnits("100", 18) });
      rpc.getRpcClient.mockReturnValue(client);
      // Same shape fetch produces when the 2.5s AbortController timeout fires.
      stubFetch(() => {
        throw new DOMException("The operation was aborted.", "AbortError");
      });

      const res = await new NestHoldingsService().getHoldingUsd(WALLET);

      expect(res.balance).toBe(100);
      expect(res.priceUsd).toBeNull();
      expect(res.usdValue).toBeNull();
    });

    it("negative-caches a null price for the TTL across ALL wallets", async () => {
      // CHARACTERIZATION: the price cache is instance-global, and a null price
      // is stored just like a real one. One failed analytics response therefore
      // disables the fee discount for every wallet quoted in the next
      // NEST_FEE_HOLDINGS_TTL_SECONDS. Deliberate per the service comment
      // ("Cached with the holdings TTL ... Returns null on any failure"), but
      // worth knowing: a 30s analytics blip is a 30s discount outage.
      const client = fakeClient({ balanceOf: parseUnits("100", 18) });
      rpc.getRpcClient.mockReturnValue(client);
      const fetchMock = stubFetch(() => priceResponse(2.5, false));
      const svc = new NestHoldingsService();

      const first = await svc.getHoldingUsd(WALLET);
      const second = await svc.getHoldingUsd(WALLET_MIXED);

      expect(first.usdValue).toBeNull();
      expect(second.usdValue).toBeNull();
      // The second wallet did not retry the price endpoint.
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });
});

import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { GET } from "@/app/api/wallet-balances/route";
import { getServices } from "@/blockchain";
import { resetMemoryCache } from "@/lib/indexer/cache";
import { resetMemoryRateLimits } from "@/lib/rate-limit";

// getBalances is the heaviest BFF fan-out (token list + per-token backfills);
// tests must never run it. One shared instance so call counts are observable.
vi.mock("@/blockchain", () => {
  const services = { wallet: { getBalances: vi.fn() } };
  return { getServices: () => services };
});
const getBalancesMock = vi.mocked(getServices().wallet.getBalances);

function req(address: string): NextRequest {
  return new NextRequest(`http://localhost/api/wallet-balances?address=${address}`);
}

function balances(address: string) {
  return { address, balances: [] };
}

beforeEach(() => {
  getBalancesMock.mockReset();
  resetMemoryCache();
  resetMemoryRateLimits();
});

describe("GET /api/wallet-balances", () => {
  it("collapses the wallet page's duplicate concurrent fetches into one pipeline run", async () => {
    const addr = "0x00000000000000000000000000000000000000aa";
    getBalancesMock.mockResolvedValue(balances(addr));

    const [a, b] = await Promise.all([GET(req(addr)), GET(req(addr))]);
    expect(a.status).toBe(200);
    expect(await a.json()).toEqual(balances(addr));
    expect(await b.json()).toEqual(balances(addr));
    // The server cache is shared, but the response stays private toward browsers.
    expect(a.headers.get("cache-control")).toBe("private, no-store");
    expect(getBalancesMock).toHaveBeenCalledTimes(1);
  });

  it("caches per wallet (case-insensitive), not across wallets", async () => {
    const a = "0x00000000000000000000000000000000000000aa";
    const b = "0x00000000000000000000000000000000000000bb";
    getBalancesMock.mockResolvedValueOnce(balances(a));
    getBalancesMock.mockResolvedValueOnce(balances(b));

    expect(await (await GET(req(a))).json()).toEqual(balances(a));
    expect(await (await GET(req(a.toUpperCase().replace("0X", "0x")))).json()).toEqual(balances(a));
    expect(await (await GET(req(b))).json()).toEqual(balances(b));
    expect(getBalancesMock).toHaveBeenCalledTimes(2);
  });
});

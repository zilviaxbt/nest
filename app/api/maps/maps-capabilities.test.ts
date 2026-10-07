import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GET as wallet } from "./wallet/[address]/route";
import { GET as token } from "./token/[address]/route";
import { POST as expand } from "./graph/route";
import { indexerExpandGraph, indexerTokenMap, indexerWalletMap } from "@/lib/maps/nest-explorer-data";
import { DEFAULT_SETTINGS, TIME_RANGE_OPTIONS } from "@/lib/maps/constants";
vi.mock("@/lib/http/enforce-rate-limit", () => ({ enforceRateLimit: vi.fn(async () => null) }));
vi.mock("@/lib/maps/resolve-source", () => ({ resolveMapsSource: vi.fn(() => "indexer") }));
vi.mock("@/lib/maps/nest-explorer-data", () => ({ indexerExpandGraph: vi.fn(async () => ({})), indexerWalletMap: vi.fn(async () => ({})), indexerTokenMap: vi.fn(async () => ({})) }));
const address = `0x${"ab".repeat(20)}`;
const context = () => ({ params: Promise.resolve({ address }) });
beforeEach(() => vi.clearAllMocks());

describe("Maps supported capabilities", () => {
  it("offers all-time history only", () => {
    expect(DEFAULT_SETTINGS.timeRange).toBe("all");
    expect(TIME_RANGE_OPTIONS.map(o => o.value)).toEqual(["all"]);
  });
  it.each([wallet, token])("rejects unsupported time windows before reading a map", async handler => {
    const response = await handler(new NextRequest("http://localhost/api/maps/test?timeRange=30d"), context());
    expect(response.status).toBe(400);
    expect(indexerWalletMap).not.toHaveBeenCalled();
    expect(indexerTokenMap).not.toHaveBeenCalled();
  });
  it("accepts all-time wallet maps", async () => {
    const response = await wallet(new NextRequest("http://localhost/api/maps/test?timeRange=all"), context());
    expect(response.status).toBe(200);
    expect(indexerWalletMap).toHaveBeenCalledWith(address);
  });
  it("rejects timed or multi-hop graph expansion and expands one hop", async () => {
    const request = (timeRange: string, depth: number) => new NextRequest("http://localhost/api/maps/graph", { method: "POST",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify({ address, viewMode: "wallet", depth, timeRange }) });
    expect((await expand(request("7d", 1))).status).toBe(400);
    expect((await expand(request("all", 2))).status).toBe(400);
    expect(indexerExpandGraph).not.toHaveBeenCalled();
    expect((await expand(request("all", 1))).status).toBe(200);
    expect(indexerExpandGraph).toHaveBeenCalledWith(address, "wallet");
  });
});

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
const expandRequest = (body: Record<string, unknown>) => new NextRequest("http://localhost/api/maps/graph", { method: "POST",
  headers: { "Content-Type": "application/json" }, body: JSON.stringify({ address, viewMode: "wallet", ...body }) });
beforeEach(() => vi.clearAllMocks());

describe("Maps supported capabilities", () => {
  it("offers all-time history only", () => {
    expect(DEFAULT_SETTINGS.timeRange).toBe("all");
    expect(TIME_RANGE_OPTIONS.map(o => o.value)).toEqual(["all"]);
  });

  // A tab opened before a deploy keeps its old bundle, which sends timeRange=30d on
  // every load and expand. No window was ever applied, so the value is ignored.
  it.each([
    ["wallet", wallet, indexerWalletMap],
    ["token", token, indexerTokenMap],
  ] as const)("serves a %s map to an old bundle's legacy time window", async (kind, handler, reader) => {
    const response = await handler(new NextRequest(`http://localhost/api/maps/${kind}/${address}?timeRange=30d`), context());
    expect(response.status).toBe(200);
    expect(reader).toHaveBeenCalledWith(address);
  });

  it("expands one hop for an old bundle's legacy time window", async () => {
    expect((await expand(expandRequest({ timeRange: "30d" }))).status).toBe(200);
    expect(indexerExpandGraph).toHaveBeenCalledWith(address, "wallet");
  });

  it("rejects multi-hop expansion before reading a graph", async () => {
    expect((await expand(expandRequest({ depth: 2 }))).status).toBe(400);
    expect(indexerExpandGraph).not.toHaveBeenCalled();
    expect((await expand(expandRequest({ depth: 1, timeRange: "all" }))).status).toBe(200);
    expect(indexerExpandGraph).toHaveBeenCalledWith(address, "wallet");
  });
});

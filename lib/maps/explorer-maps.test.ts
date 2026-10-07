import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchExplorerTokenTransfers } from "./explorer-maps";

vi.mock("@/lib/env", () => ({ env: { NEST_API_URL: "http://backend.test" } }));
vi.mock("@/lib/http/nest-api", () => ({ nestApiHeaders: () => ({}) }));

afterEach(() => vi.unstubAllGlobals());

describe("wallet transfer pagination", () => {
  it.each([
    { cursor: 100, nextCursor: "100:7", expected: "100:7" },
    { cursor: 0, expected: "0" },
  ])("preserves chain position and uses cursor $expected", async ({ cursor, nextCursor, expected }) => {
    const item = (hash: string, logIndex: number) => ({ txHash: hash,
      from: "0x4444444444444444444444444444444444444444",
      to: "0x9999999999999999999999999999999999999999",
      token: "0x1111111111111111111111111111111111111111",
      amount: "1200", decimals: 2, ts: 100, blockNumber: 10, logIndex });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ items: [item("0xfirst", 7)], cursor, nextCursor }))
      .mockResolvedValueOnce(Response.json({ items: [item("0xsecond", 0)], cursor: null }));
    vi.stubGlobal("fetch", fetchMock);

    const transfers = await fetchExplorerTokenTransfers("0x4444444444444444444444444444444444444444", 51);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const secondUrl = new URL(fetchMock.mock.calls[1]![0] as string);
    expect(secondUrl.searchParams.get("cursor")).toBe(expected);
    expect(transfers).toHaveLength(2);
    expect(transfers[0]).toMatchObject({ hash: "0xfirst", quantity: 12, timestamp: 100_000, blockNumber: 10, logIndex: 7 });
    expect(transfers[1]).toMatchObject({ hash: "0xsecond", blockNumber: 10, logIndex: 0 });
  });
});

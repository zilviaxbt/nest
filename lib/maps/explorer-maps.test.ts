import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/env", () => ({ env: { NEST_API_URL: "http://nest.test/api" } }));

import { fetchExplorerTokenTransfers } from "./explorer-maps";

const WALLET = "0x1111111111111111111111111111111111111111";
const POOL = "0x2222222222222222222222222222222222222222";
const TOKEN = "0x3333333333333333333333333333333333333333";

interface Row {
  block: number;
  logIndex: number;
  txHash: string;
}

/**
 * Newest first: 49 single-transfer blocks, then one swap whose two legs share
 * block 1500 (log 5, then log 4) across the 50-row page boundary, then 9
 * older blocks. 60 transfers in all.
 */
function history(): Row[] {
  const rows: Row[] = [];
  for (let i = 0; i < 49; i++) rows.push({ block: 2000 - i, logIndex: 0, txHash: `0xnew${i}` });
  rows.push({ block: 1500, logIndex: 5, txHash: "0xswap" }, { block: 1500, logIndex: 4, txHash: "0xswap" });
  for (let i = 0; i < 9; i++) rows.push({ block: 1400 - i, logIndex: 0, txHash: `0xold${i}` });
  return rows;
}

/**
 * The backend's /explorer/addresses/:a/transfers paging: rows strictly before
 * the cursor's (block, logIndex), where a bare block reads as (block, 0). The
 * legacy `cursor` is the last row's block; `nextCursor` (the composite) only
 * when `composite` is on, as an older backend omits it.
 */
function backend(rows: Row[], composite: boolean) {
  return vi.fn(async (url: string | URL) => {
    const u = new URL(String(url));
    const limit = Number(u.searchParams.get("limit"));
    const raw = u.searchParams.get("cursor");
    const [block, logIndex = 0] = raw ? raw.split(":").map(Number) : [Number.MAX_SAFE_INTEGER];
    const rest = rows.filter((r) => r.block < block || (r.block === block && r.logIndex < logIndex));
    const page = rest.slice(0, limit);
    const last = rest.length > limit ? page[page.length - 1] : undefined;
    const body = {
      items: page.map((r) => ({
        txHash: r.txHash,
        logIndex: r.logIndex,
        blockNumber: r.block,
        from: WALLET,
        to: POOL,
        token: TOKEN,
        amount: "1000000000000000000",
        decimals: 18,
        ts: 1_700_000_000 + r.block,
      })),
      cursor: last?.block,
      ...(composite && last ? { nextCursor: `${last.block}:${last.logIndex}` } : {}),
    };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("fetchExplorerTokenTransfers paging", () => {
  it("follows the composite nextCursor, so a page boundary inside a block keeps both legs of a swap", async () => {
    const fetchMock = backend(history(), true);
    vi.stubGlobal("fetch", fetchMock);

    const transfers = await fetchExplorerTokenTransfers(WALLET, 60);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(new URL(String(fetchMock.mock.calls[0][0])).searchParams.get("cursor")).toBeNull();
    expect(new URL(String(fetchMock.mock.calls[1][0])).searchParams.get("cursor")).toBe("1500:5");
    expect(transfers).toHaveLength(60);
    expect(transfers.filter((t) => t.hash === "0xswap")).toHaveLength(2);
    expect(transfers.at(-1)?.hash).toBe("0xold8");
  });

  it("keeps paging an older backend that sends only the legacy block cursor", async () => {
    const fetchMock = backend(history(), false);
    vi.stubGlobal("fetch", fetchMock);

    const transfers = await fetchExplorerTokenTransfers(WALLET, 60);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    // The numeric cursor is sent back as text; that backend then skips the
    // rest of block 1500, which is why the composite cursor wins when present.
    expect(new URL(String(fetchMock.mock.calls[1][0])).searchParams.get("cursor")).toBe("1500");
    expect(transfers.filter((t) => t.hash === "0xswap")).toHaveLength(1);
    expect(transfers.at(-1)?.hash).toBe("0xold8");
  });
});

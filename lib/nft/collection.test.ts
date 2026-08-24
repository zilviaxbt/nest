import { describe, expect, it } from "vitest";

import {
  displayImageUrl,
  parseCollectionDetail,
  parseTapePage,
  venueSlices,
  windowByLabel,
} from "./collection";

describe("displayImageUrl — nothing hostile reaches an <img src>", () => {
  it("allows https and bounded data:image", () => {
    expect(displayImageUrl("https://ipfs.io/ipfs/Qm/1.png")).toBe("https://ipfs.io/ipfs/Qm/1.png");
    const tiny = "data:image/png;base64,iVBORw0KGgo=";
    expect(displayImageUrl(tiny)).toBe(tiny);
  });

  it("rejects http, javascript:, data:text, over-long, and empties", () => {
    for (const bad of [
      "http://insecure.example/a.png",
      "javascript:alert(1)",
      "data:text/html;base64,PHNjcmlwdD4=",
      `https://x/${"a".repeat(2_100)}`,
      "",
      null,
      undefined,
    ]) {
      expect(displayImageUrl(bad)).toBeNull();
    }
  });
});

describe("parseTapePage", () => {
  const sale = (over: Record<string, unknown> = {}) => ({
    txHash: "0xabc", logIndex: 1, fillIndex: 0, blockNumber: 10, ts: 1000,
    tokenId: "7", standard: "erc721", amount: "1", buyer: "0xb", seller: "0xs",
    venue: "seaport", kind: "sale", priceNative: 1.5, image: null, ...over,
  });

  it("keeps well-formed rows (image included) and counts dropped ones", () => {
    const page = parseTapePage({
      items: [sale(), sale({ image: "https://x/a.png" }), { garbage: true }],
      nextCursor: "10:1:0",
    });
    expect(page.items).toHaveLength(2);
    expect(page.items[1].image).toBe("https://x/a.png");
    expect(page.dropped).toBe(1);
    expect(page.nextCursor).toBe("10:1:0");
  });

  it("degrades to an empty page on garbage payloads", () => {
    expect(parseTapePage(null)).toEqual({ items: [], nextCursor: null, dropped: 0 });
    expect(parseTapePage({ items: "nope" })).toEqual({ items: [], nextCursor: null, dropped: 0 });
  });
});

describe("venueSlices — the unattributed slice is stated, never hidden", () => {
  it("names known venues, pools unknown/empty into Unattributed, sorts by count", () => {
    const slices = venueSlices([
      { venue: "seaport", count: 70 },
      { venue: "unknown", count: 20 },
      { venue: "", count: 10 },
    ]);
    expect(slices[0]).toMatchObject({ label: "Seaport", count: 70, unattributed: false });
    expect(slices[1]).toMatchObject({ label: "Unattributed", count: 30, unattributed: true });
    expect(slices[1].share).toBeCloseTo(0.3);
  });

  it("empty input renders no slices", () => {
    expect(venueSlices([])).toEqual([]);
  });
});

describe("detail parsing + window lookup", () => {
  it("accepts the served shape and finds windows by label", () => {
    const detail = parseCollectionDetail({
      contract: "0xc", name: "Cats", symbol: "CAT", standard: "erc721",
      holderCount: 5, lifetimeSales: 9, firstSaleTs: 1, lastActivityTs: 2,
      coverImage: "https://x/cover.png",
      venues: [{ venue: "seaport", count: 9 }],
      windows: [{ windowSec: 86_400, saleCount: 3, washScore: 0.1 }],
    });
    expect(detail).not.toBeNull();
    expect(detail!.coverImage).toBe("https://x/cover.png");
    expect(windowByLabel(detail!, "24h")?.saleCount).toBe(3);
    expect(windowByLabel(detail!, "7d")).toBeNull();
  });

  it("returns null on malformed payloads — the page renders its error state", () => {
    expect(parseCollectionDetail({ nope: true })).toBeNull();
    expect(parseCollectionDetail(null)).toBeNull();
  });
});

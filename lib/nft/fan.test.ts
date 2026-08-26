import { describe, expect, it } from "vitest";

import { heroFanRows, nftRowToFanPair } from "./fan";
import type { NftCollectionRow } from "@/lib/nft/leaderboard";

const row = (over: Partial<NftCollectionRow>): NftCollectionRow => ({
  contract: "0xabc",
  name: "Stonk Brokers",
  symbol: "STONK",
  standard: "erc721",
  imageUrl: "https://img.example/x.png",
  floor_native: 0.5,
  floor_source: "listing",
  sale_count: 1234,
  amm_swap_count: null,
  unique_buyers: 400,
  unique_sellers: 300,
  median_native: 0.6,
  mean_native: 0.7,
  volume_native: 812.5,
  amm_volume_native: null,
  holders: 480,
  top10_share: 0.2,
  wash_score: null,
  wash_reasons: null,
  ...over,
});

describe("nftRowToFanPair", () => {
  it("maps identity, art, and the four foot slots", () => {
    const p = nftRowToFanPair(row({}));
    expect(p.key).toBe("0xabc");
    expect(p.href).toBe("/nft/0xabc");
    expect(p.symbol).toBe("Stonk Brokers");
    expect(p.image).toBe("https://img.example/x.png");
    expect(p.chip).toEqual({ text: "ERC-721" });
    expect(p.foot?.map(([l]) => l)).toEqual(["Floor ETH", "Vol ETH", "Sales", "Hodl"]);
    expect(p.foot?.[0][1]).toBe("0.500");
    // No DEX numbers invented: header price stays an em dash, no % line.
    expect(p.priceUsd).toBeNull();
    expect(p.change24h).toBeNull();
  });

  it("em-dashes missing numbers instead of showing zeros", () => {
    const p = nftRowToFanPair(row({ floor_native: null, holders: null }));
    expect(p.foot?.[0][1]).toBe("—");
    expect(p.foot?.[3][1]).toBe("—");
  });

  it("flags a washy collection on the badge slot, exactly at the table's threshold", () => {
    expect(nftRowToFanPair(row({ wash_score: 0.49 })).badge).toBeUndefined();
    expect(nftRowToFanPair(row({ wash_score: 0.5 })).badge?.text).toBe("wash?");
  });
});

describe("heroFanRows", () => {
  it("leads with artwork while preserving rank order within each group", () => {
    const rows = [
      row({ contract: "0x1", imageUrl: null }),
      row({ contract: "0x2" }),
      row({ contract: "0x3", imageUrl: null }),
      row({ contract: "0x4" }),
    ];
    expect(heroFanRows(rows, 4).map((r) => r.contract)).toEqual(["0x2", "0x4", "0x1", "0x3"]);
  });

  it("fills from the artless tail only when art runs short", () => {
    const rows = [
      row({ contract: "0x1", imageUrl: null }),
      row({ contract: "0x2" }),
    ];
    expect(heroFanRows(rows, 1).map((r) => r.contract)).toEqual(["0x2"]);
    expect(heroFanRows(rows, 2).map((r) => r.contract)).toEqual(["0x2", "0x1"]);
  });

  it("rejects junk image urls the same way the card renderer will", () => {
    // displayImageUrl drops non-https schemes — such a row must not lead the fan.
    const rows = [
      row({ contract: "0x1", imageUrl: "javascript:alert(1)" }),
      row({ contract: "0x2" }),
    ];
    expect(heroFanRows(rows, 2).map((r) => r.contract)).toEqual(["0x2", "0x1"]);
  });
});

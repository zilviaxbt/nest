import { describe, expect, it } from "vitest";

import { miniCardSlots } from "./MiniCardGrid";
import type { FanPair } from "@/components/home/HotPairsFan";

/**
 * The slot split is a contract, not decoration: the NFT gallery hands its
 * Floor/Vol/Sales/Holders through FanPair.foot and relies on all four landing
 * on the card with the DEX vol/24h line suppressed — those numbers do not
 * exist for a collection and rendering them would show $0 vol on everything.
 */

const base: FanPair = {
  key: "k",
  href: "/pair/x",
  symbol: "EGG",
  quote: "WRH",
  image: null,
  volume24h: 1234,
  change24h: 2.5,
  priceUsd: 0.01,
  marketCap: 50_000,
};

describe("miniCardSlots", () => {
  it("defaults to Price/Mcap over the vol line", () => {
    const s = miniCardSlots(base);
    expect(s.top.map(([l]) => l)).toEqual(["Price", "Mcap"]);
    expect(s.bottom).toEqual([]);
    expect(s.showsVolLine).toBe(true);
  });

  it("em-dashes missing price and mcap instead of inventing zeros", () => {
    const s = miniCardSlots({ ...base, priceUsd: null, marketCap: null });
    expect(s.top[0][1]).toBe("—");
    expect(s.top[1][1]).toBe("—");
  });

  it("a foot override fills 2+2 and suppresses the vol line", () => {
    const s = miniCardSlots({
      ...base,
      foot: [
        ["Floor", "0.5 ETH"],
        ["Vol", "12 ETH"],
        ["Sales", "1.2K"],
        ["Holders", "480"],
      ],
    });
    expect(s.top).toEqual([
      ["Floor", "0.5 ETH"],
      ["Vol", "12 ETH"],
    ]);
    expect(s.bottom).toEqual([
      ["Sales", "1.2K"],
      ["Holders", "480"],
    ]);
    expect(s.showsVolLine).toBe(false);
  });

  it("a short override still suppresses the vol line rather than mixing decks", () => {
    const s = miniCardSlots({ ...base, foot: [["Floor", "0.5 ETH"]] });
    expect(s.top).toEqual([["Floor", "0.5 ETH"]]);
    expect(s.bottom).toEqual([]);
    expect(s.showsVolLine).toBe(false);
  });
});

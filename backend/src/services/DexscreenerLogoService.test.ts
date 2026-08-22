import { describe, expect, it } from "vitest";

import { pickLogoFromPairs, type DsPairLite } from "./DexscreenerLogoService";

const CHAIN = "robinhood";

function pair(over: Partial<DsPairLite>): DsPairLite {
  return { chainId: CHAIN, ...over };
}

describe("pickLogoFromPairs", () => {
  it("returns the base-side image of the best-liquidity pair", () => {
    const pairs = [
      pair({
        baseToken: { address: "0xaa" },
        info: { imageUrl: "https://img/low.png" },
        liquidity: { usd: 10 },
      }),
      pair({
        baseToken: { address: "0xAA" },
        info: { imageUrl: "https://img/high.png" },
        liquidity: { usd: 1000 },
      }),
    ];
    expect(pickLogoFromPairs(CHAIN, "0xaa", pairs)).toBe("https://img/high.png");
  });

  it("falls through to a smaller base-side pair when the top pair has the token as QUOTE", () => {
    // The regression: WETH-style tokens whose deepest pair carries them as
    // quote were stamped "no logo" even though a smaller pair had the image.
    const pairs = [
      pair({
        baseToken: { address: "0xother" },
        info: { imageUrl: "https://img/other.png" },
        liquidity: { usd: 1_000_000 },
      }),
      pair({
        baseToken: { address: "0xaa" },
        info: { imageUrl: "https://img/mine.png" },
        liquidity: { usd: 50 },
      }),
    ];
    expect(pickLogoFromPairs(CHAIN, "0xaa", pairs)).toBe("https://img/mine.png");
  });

  it("ignores pairs from other chains", () => {
    const pairs = [
      pair({
        chainId: "ethereum",
        baseToken: { address: "0xaa" },
        info: { imageUrl: "https://img/eth.png" },
        liquidity: { usd: 9_999_999 },
      }),
    ];
    expect(pickLogoFromPairs(CHAIN, "0xaa", pairs)).toBeNull();
  });

  it("returns null for an empty pair list or quote-only presence", () => {
    expect(pickLogoFromPairs(CHAIN, "0xaa", [])).toBeNull();
    expect(
      pickLogoFromPairs(CHAIN, "0xaa", [
        pair({
          baseToken: { address: "0xother" },
          info: { imageUrl: "https://img/other.png" },
          liquidity: { usd: 5 },
        }),
      ]),
    ).toBeNull();
  });

  it("skips base-side pairs that carry no image", () => {
    const pairs = [
      pair({
        baseToken: { address: "0xaa" },
        liquidity: { usd: 1000 },
      }),
      pair({
        baseToken: { address: "0xaa" },
        info: { imageUrl: "https://img/fallback.png" },
        liquidity: { usd: 10 },
      }),
    ];
    expect(pickLogoFromPairs(CHAIN, "0xaa", pairs)).toBe("https://img/fallback.png");
  });
});

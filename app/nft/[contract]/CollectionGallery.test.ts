import { describe, expect, it } from "vitest";

import { tokenIdFromCardKey } from "./CollectionGallery";

/**
 * The popup opens by parsing the token id back out of a card key — a wrong
 * parse opens the wrong token's history, which is worse than not opening.
 */
describe("tokenIdFromCardKey", () => {
  it("reads both surfaces' key shapes", () => {
    expect(tokenIdFromCardKey("tok-7")).toBe("7");
    expect(tokenIdFromCardKey("top-6661")).toBe("6661");
  });

  it("rejects keys that are not gallery/fan token cards", () => {
    expect(tokenIdFromCardKey("curated-CASHCAT")).toBeNull();
    expect(tokenIdFromCardKey("tok-")).toBeNull();
    expect(tokenIdFromCardKey("tok-0x12")).toBeNull();
    expect(tokenIdFromCardKey("7")).toBeNull();
  });

  it("accepts uint256-scale decimal ids and nothing longer", () => {
    expect(tokenIdFromCardKey(`tok-${"9".repeat(78)}`)).toBe("9".repeat(78));
    expect(tokenIdFromCardKey(`tok-${"9".repeat(79)}`)).toBeNull();
  });
});

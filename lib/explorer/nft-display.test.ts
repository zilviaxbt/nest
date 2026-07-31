import { describe, expect, it } from "vitest";
import {
  formatTokenId,
  isNextImageAllowed,
  nftDisplayName,
  nftMonogram,
  placeholderGradient,
} from "./nft-display";

describe("nftDisplayName", () => {
  it("prefers the collection name", () => {
    expect(nftDisplayName({ name: "Cool Cats", symbol: "COOL", tokenId: "12" })).toBe("Cool Cats #12");
  });

  it("falls back to symbol, then bare tokenId", () => {
    expect(nftDisplayName({ name: null, symbol: "COOL", tokenId: "12" })).toBe("COOL #12");
    expect(nftDisplayName({ name: null, symbol: null, tokenId: "12" })).toBe("#12");
  });

  it("treats whitespace-only name as absent", () => {
    expect(nftDisplayName({ name: "  ", symbol: "C", tokenId: "1" })).toBe("C #1");
  });
});

describe("formatTokenId", () => {
  it("keeps short ids verbatim", () => {
    expect(formatTokenId("1234567890")).toBe("1234567890");
  });

  it("middle-truncates uint256-scale ids", () => {
    const huge = "9".repeat(70);
    const out = formatTokenId(huge);
    expect(out).toBe("9999…9999");
    expect(out.length).toBeLessThan(12);
  });
});

describe("nftMonogram", () => {
  it("uses the symbol capped at four chars", () => {
    expect(nftMonogram({ name: "Whatever", symbol: "coolcats" })).toBe("COOL");
  });

  it("falls back to name initials, then NFT", () => {
    expect(nftMonogram({ name: "Cool Cats Club", symbol: null })).toBe("CC");
    expect(nftMonogram({ name: "punk", symbol: null })).toBe("P");
    expect(nftMonogram({ name: null, symbol: null })).toBe("NFT");
    expect(nftMonogram({ name: "   ", symbol: "  " })).toBe("NFT");
  });
});

describe("placeholderGradient", () => {
  it("is deterministic per contract+tokenId and case-insensitive on contract", () => {
    const a = placeholderGradient("0xAbC", "1");
    expect(placeholderGradient("0xabc", "1")).toBe(a);
    expect(placeholderGradient("0xAbC", "1")).toBe(a);
  });

  it("always returns a gradient class pair", () => {
    for (const id of ["0", "1", "2", "99999999999999999999"]) {
      expect(placeholderGradient("0x1234", id)).toMatch(/^from-.+ via-.+ to-.+$/);
    }
  });
});

describe("isNextImageAllowed", () => {
  it("allows allowlisted https hosts", () => {
    expect(isNextImageAllowed("https://ipfs.io/ipfs/Qm123")).toBe(true);
    expect(isNextImageAllowed("https://gateway.pinata.cloud/ipfs/Qm123")).toBe(true);
  });

  it("allows wildcard subdomains but not lookalike hosts", () => {
    expect(isNextImageAllowed("https://sub.ipfs.io/x.png")).toBe(true);
    expect(isNextImageAllowed("https://eth.blockscout.com/x.png")).toBe(true);
    expect(isNextImageAllowed("https://evil-ipfs.io/x.png")).toBe(false);
    expect(isNextImageAllowed("https://ipfs.io.evil.com/x.png")).toBe(false);
  });

  it("rejects non-https and unparseable URLs", () => {
    expect(isNextImageAllowed("http://ipfs.io/x.png")).toBe(false);
    expect(isNextImageAllowed("data:image/png;base64,AAAA")).toBe(false);
    expect(isNextImageAllowed("not a url")).toBe(false);
  });

  it("rejects arbitrary https hosts (they use the plain img fallback)", () => {
    expect(isNextImageAllowed("https://example.com/nft.png")).toBe(false);
  });
});

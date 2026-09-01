import { describe, expect, it } from "vitest";

import {
  decodeDataJsonUri,
  extractImageUrl,
  stripBom,
  imageFromRawTokenUri,
  NFT_DATA_IMAGE_MAX_CHARS,
  safeImageUrl,
} from "./nftImage";

describe("safeImageUrl — hostile until proven boring", () => {
  it("passes https through and rewrites ipfs:// and ar:// to gateways", () => {
    expect(safeImageUrl("https://example.com/a.png")).toBe("https://example.com/a.png");
    expect(safeImageUrl("ipfs://QmZZZa1234567890123456789012345678901234567890/1.png")).toBe(
      "https://ipfs.io/ipfs/QmZZZa1234567890123456789012345678901234567890/1.png",
    );
    expect(safeImageUrl("ar://abcdefghijklmnopqrst_-12345/img.png")).toBe(
      "https://arweave.net/abcdefghijklmnopqrst_-12345/img.png",
    );
  });

  it("rejects every non-allowlisted scheme", () => {
    for (const bad of [
      "javascript:alert(1)",
      "file:///etc/passwd",
      "blob:https://x/abc",
      "vbscript:x",
      "chrome://settings",
      "//example.com/protocol-relative.png",
      "ftp://x/a.png",
    ]) {
      expect(safeImageUrl(bad)).toBeNull();
    }
  });

  it("allows only bounded data:image URIs — never data:text/html, never huge blobs", () => {
    const tinyPng = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==";
    expect(safeImageUrl(tinyPng)).toBe(tinyPng);
    expect(safeImageUrl("data:text/html;base64,PHNjcmlwdD4=")).toBeNull();
    const huge = `data:image/png;base64,${"A".repeat(NFT_DATA_IMAGE_MAX_CHARS)}`;
    expect(safeImageUrl(huge)).toBeNull();
  });

  it("rejects non-strings, empties, and over-long URLs", () => {
    expect(safeImageUrl(null)).toBeNull();
    expect(safeImageUrl(42)).toBeNull();
    expect(safeImageUrl("  ")).toBeNull();
    expect(safeImageUrl(`https://x/${"a".repeat(2_100)}`)).toBeNull();
  });
});

describe("extractImageUrl", () => {
  it("reads the common keys in order and sanitizes what it finds", () => {
    expect(extractImageUrl({ image: "ipfs://QmAAAa123456789012345678901234567890123456/x.png" })).toContain(
      "https://ipfs.io/ipfs/",
    );
    expect(extractImageUrl({ image_url: "https://x/a.webp" })).toBe("https://x/a.webp");
    expect(extractImageUrl({ imageUrl: "https://x/b.gif" })).toBe("https://x/b.gif");
    expect(extractImageUrl({ properties: { image: { description: "https://x/c.png" } } })).toBe("https://x/c.png");
  });

  it("a hostile image field yields null, not a fallback to a hostile sibling", () => {
    expect(extractImageUrl({ image: "javascript:alert(1)" })).toBeNull();
  });

  it("ignores image_data (inline SVG markup) entirely — tier-2 territory", () => {
    expect(extractImageUrl({ image_data: "<svg onload=alert(1)/>" })).toBeNull();
  });

  it("null/garbage documents yield null", () => {
    expect(extractImageUrl(null)).toBeNull();
    expect(extractImageUrl("string")).toBeNull();
    expect(extractImageUrl({})).toBeNull();
  });
});

describe("decodeDataJsonUri — on-chain metadata without a network hop", () => {
  it("decodes base64 and percent-encoded JSON data URIs", () => {
    const doc = { image: "https://x/a.png" };
    const b64 = `data:application/json;base64,${Buffer.from(JSON.stringify(doc)).toString("base64")}`;
    expect(decodeDataJsonUri(b64)).toEqual(doc);
    const plain = `data:application/json,${encodeURIComponent(JSON.stringify(doc))}`;
    expect(decodeDataJsonUri(plain)).toEqual(doc);
  });

  it("returns null for other data types, malformed JSON, and non-data URIs", () => {
    expect(decodeDataJsonUri("data:text/plain,hello")).toBeNull();
    expect(decodeDataJsonUri("data:application/json;base64,%%%%")).toBeNull();
    expect(decodeDataJsonUri("https://x/meta.json")).toBeNull();
  });
});

describe("imageFromRawTokenUri — salvage over the 2KB never-persist cap", () => {
  it("recovers the bounded image from an oversize on-chain data-JSON URI", () => {
    // Pad the doc past resolveNftUris' 2,048-char drop threshold, the shape
    // fully-on-chain collections (StonkBrokers et al.) actually return.
    const svg = `data:image/svg+xml;base64,${Buffer.from("<svg/>").toString("base64")}`;
    const doc = { name: "x", description: "y".repeat(2_500), image: svg };
    const raw = `data:application/json;base64,${Buffer.from(JSON.stringify(doc)).toString("base64")}`;
    expect(raw.length).toBeGreaterThan(2_048);
    expect(imageFromRawTokenUri(raw)).toBe(svg);
  });

  it("an oversize doc whose image busts the data:image cap still yields null", () => {
    const fat = `data:image/svg+xml;base64,${"A".repeat(NFT_DATA_IMAGE_MAX_CHARS)}`;
    const raw = `data:application/json;base64,${Buffer.from(
      JSON.stringify({ image: fat }),
    ).toString("base64")}`;
    expect(imageFromRawTokenUri(raw)).toBeNull();
  });

  it("non-data-JSON raws yield null", () => {
    expect(imageFromRawTokenUri(`https://x/${"a".repeat(3_000)}`)).toBeNull();
  });
});

describe("stripBom", () => {
  it("lets BOM-prefixed metadata JSON parse (the HASHRIG failure)", () => {
    const body = "\uFEFF" + JSON.stringify({ image: "https://x/1.png" });
    expect(() => JSON.parse(body)).toThrow();
    expect(JSON.parse(stripBom(body))).toEqual({ image: "https://x/1.png" });
    expect(stripBom("plain")).toBe("plain");
  });
});

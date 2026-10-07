import { describe, expect, it } from "vitest";
import { getSharp, imageOptimizer, isAvifDecodeSafe } from "next/dist/server/image-optimizer";

const config = {
  images: { dangerouslyAllowSVG: false, minimumCacheTTL: 60 },
  experimental: { imgOptConcurrency: 1, imgOptMaxInputPixels: 10000,
    imgOptSequentialRead: true, imgOptTimeoutInSeconds: 5 },
};
const params = { href: "/local-test-image", width: 8, quality: 75, mimeType: "image/webp" };

describe("image optimizer native decoder security", () => {
  it("recognizes the previously vulnerable decoder and rejects unknown version safety", () => {
    expect(isAvifDecodeSafe("1.20.2")).toBe(false);
    expect(isAvifDecodeSafe(null)).toBe(false);
    expect(isAvifDecodeSafe("1.23.2")).toBe(true);
  });
  it("loads a patched native decoder and optimizes a benign local AVIF", async () => {
    const sharp = getSharp(1);
    expect(isAvifDecodeSafe(sharp.versions.heif ?? null)).toBe(true);
    const buffer = await sharp({ create: { width: 8, height: 8, channels: 3, background: "#abcdef" } }).avif().toBuffer();
    const result = await imageOptimizer({ buffer, contentType: "image/avif", cacheControl: null, etag: "local" }, params, config, { silent: true });
    expect(result.contentType).toBe("image/webp");
    expect(result.buffer.subarray(8, 12).toString()).toBe("WEBP");
  });
  it("preserves ordinary raster optimization and SVG rejection", async () => {
    const buffer = await getSharp(1)({ create: { width: 8, height: 8, channels: 3, background: "#abcdef" } }).png().toBuffer();
    const result = await imageOptimizer({ buffer, contentType: "image/png", cacheControl: null, etag: "local" }, params, config, { silent: true });
    expect(result.contentType).toBe("image/webp");
    await expect(imageOptimizer({ buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'),
      contentType: "image/svg+xml", cacheControl: null, etag: "local" }, params, config, { silent: true })).rejects.toThrow(/not allowed/);
  });
});

// Decoder-floor tripwire for the /_next/image optimizer.
//
// This file deliberately imports Next internals (next/dist/server/
// image-optimizer): it drives the optimizer Next actually ships against the
// sharp that npm actually installed, so it fails when the installed libheif is
// below the floor of Next's own AVIF guard (1.23.2; GHSA-2xp9-vwfh-vxw4 and
// sharp's GHSA-rgj7-g3m4-5g8c). That happens if package.json loses its
// "overrides.sharp" pin or a lockfile rewrite brings back sharp 0.34.x.
// It covers node_modules only; lib/image-optimizer-standalone.test.ts checks
// that the traced .next/standalone bundle the droplets run keeps sharp's
// libheif version. If tsc says isAvifDecodeSafe is not exported, node_modules
// predates this lockfile: reinstall it from the checkout that owns it, never
// by running npm ci in a worktree whose node_modules links to another
// checkout's, because npm ci empties the link target first.
//
// When a Next upgrade (the Next 16 migration, say) moves or renames these
// exports, do not delete or skip this file: find where the new Next keeps the
// optimizer's decoder-safety check, re-point the import, and keep all three
// assertions (old libheif refused, installed libheif accepted with AVIF still
// converting, SVG still rejected). The override can go once Next's own
// optional sharp range stops admitting unpatched releases; today it is
// "^0.34.3 || ^0.35.4", while 0.35.5 is the first sharp with all three
// published decoder fixes (libvips, libheif, librsvg).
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

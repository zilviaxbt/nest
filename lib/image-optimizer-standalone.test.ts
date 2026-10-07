// Output-tracing tripwire for the sharp that /_next/image runs on the droplets.
//
// The droplets run .next/standalone, which holds only the files Next's output
// tracing (@vercel/nft) follows from require() calls, plus next.config's
// outputFileTracingIncludes. sharp 0.35 loads its libvips/libheif version
// manifest (versions.json) through a template-literal require that nft cannot
// follow, and nft's copy-every-@img-file special case only fires for sharp's
// pre-0.35 entry (sharp/lib/index.js). Without the manifest the bundled sharp
// reports no libheif version, Next's AVIF guard fails closed, and every AVIF is
// served at its original size and format. This runs Next's own tracer over the
// sharp Next loads, adds the includes the way `next build` does, and checks
// that the manifest sharp read here would be in the bundle. CI runs it on the
// same ubuntu image the deploy workflows build on. Like its sibling
// image-optimizer-safety.test.ts it leans on Next internals on purpose: when a
// Next upgrade moves them, re-point the requires and keep the check.
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { isAvifDecodeSafe } from "next/dist/server/image-optimizer";
import { normalizeAppPath } from "next/dist/shared/lib/router/utils/app-paths";
import nextConfig from "../next.config";

type Trace = (entries: string[], options: { base: string; processCwd: string; mixedModules: boolean }) =>
  Promise<{ fileList: Set<string> }>;
type Glob = (pattern: string, options: { cwd: string; nodir: boolean; dot: boolean },
  done: (err: Error | null, files: string[]) => void) => void;
type Matcher = (pattern: string, options: { dot: boolean; contains: boolean }) => (input: string) => boolean;

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const fromRoot = createRequire(path.join(ROOT, "package.json"));
// Resolving from Next's optimizer gives the sharp copy /_next/image loads.
const fromNext = createRequire(fromRoot.resolve("next/dist/server/image-optimizer"));
// Real paths, so a node_modules junction or symlink cannot fake a mismatch.
const real = (file: string) => realpathSync(path.resolve(ROOT, file));

describe("standalone bundle and sharp's version manifest", () => {
  it("ships the versions.json the bundled sharp reads, with a libheif Next accepts", async () => {
    const sharpEntry = fromNext.resolve("sharp");
    const sharp = fromNext("sharp") as { versions: { heif?: string } };
    // sharp exposes the required manifest object itself as sharp.versions.
    const manifest = Object.keys(fromNext.cache).find((file) => fromNext.cache[file]?.exports === sharp.versions);
    if (!manifest) throw new Error("sharp.versions did not come from a prebuilt versions.json");
    expect(isAvifDecodeSafe(sharp.versions.heif ?? null)).toBe(true);

    const { nodeFileTrace } = fromRoot("next/dist/compiled/@vercel/nft") as { nodeFileTrace: Trace };
    const { fileList } = await nodeFileTrace([sharpEntry], { base: ROOT, processCwd: ROOT, mixedModules: true });

    // next build applies each include key to every traced route, named the way
    // collect-build-traces names it; /api/health is traced in every build.
    const picomatch = fromRoot("next/dist/compiled/picomatch") as Matcher;
    const route = normalizeAppPath("app/api/health/route");
    const patterns = Object.entries(nextConfig.outputFileTracingIncludes ?? {})
      .filter(([key]) => picomatch(key, { dot: true, contains: true })(route))
      .flatMap(([, globs]) => globs);
    const glob = fromRoot("next/dist/compiled/glob") as Glob;
    const included = await Promise.all(patterns.map((pattern) => new Promise<string[]>((resolve, reject) => {
      glob(pattern, { cwd: ROOT, nodir: true, dot: true }, (err, files) => (err ? reject(err) : resolve(files)));
    })));

    const bundle = new Set([...fileList, ...included.flat()].map(real));
    const shown = manifest.slice(manifest.lastIndexOf("node_modules"));
    expect(bundle.has(real(manifest)), `${shown} would be left out of .next/standalone`).toBe(true);
  }, 30_000);
});

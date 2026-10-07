import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * T-G1: the region block's server-only modules stay out of the browser bundle.
 *
 * swap/config/swap-config.ts IS in the client graph (lib/liquidity/actions.ts →
 * swap/rpc/rpc-clients.ts → swap-config.ts, and client components import
 * lib/liquidity/actions.ts). Had the region config been added there, the
 * restricted-country list and the registry would ship to every visitor and the
 * "no secret configured" warning would print in their consoles. So the region
 * code lives in its own modules, and this pins it.
 */

const ROOT = path.resolve(__dirname, "..", "..");

const SERVER_ONLY = [
  "swap/config/region-config.ts",
  "swap/config/stock-tokens.json",
  "swap/domain/stock-tokens.ts",
  "swap/domain/region-policy.ts",
  "lib/http/edge-country.ts",
  "app/api/swap/_lib/region.ts",
];

const rel = (abs: string) => path.relative(ROOT, abs).split(path.sep).join("/");

/** Runtime imports only: `import type` / `export type` are erased and ship nothing. */
function runtimeSpecifiers(source: string): string[] {
  const out: string[] = [];
  const patterns = [
    /^\s*import\s+(type\s+)?(?:[\w*{}\s,$]+?\s+from\s+)?["']([^"']+)["']/gm,
    /^\s*export\s+(type\s+)?(?:\*(?:\s+as\s+\w+)?|\{[^}]*\})\s+from\s+["']([^"']+)["']/gm,
  ];
  for (const re of patterns) {
    for (const m of source.matchAll(re)) if (!m[1]) out.push(m[2]!);
  }
  for (const m of source.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)) out.push(m[1]!);
  return out;
}

const EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".json"];

function resolveSpecifier(fromFile: string, spec: string): string | null {
  let base: string;
  if (spec.startsWith("@/")) base = path.join(ROOT, spec.slice(2));
  else if (spec.startsWith("./") || spec.startsWith("../")) base = path.resolve(path.dirname(fromFile), spec);
  else return null; // a package: not this repo's code
  const candidates = [
    base,
    ...EXTENSIONS.map((e) => base + e),
    ...EXTENSIONS.map((e) => path.join(base, `index${e}`)),
  ];
  return candidates.find((c) => existsSync(c) && statSync(c).isFile()) ?? null;
}

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(abs));
    else if (/\.(tsx?|jsx?|mjs)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) out.push(abs);
  }
  return out;
}

const USE_CLIENT = /^(?:\s*(?:\/\/[^\n]*\n|\/\*[\s\S]*?\*\/))*\s*["']use client["']/;

describe("T-G1: region code stays out of the client bundle", () => {
  it("the modules already in the client graph never import the region modules (spec D14)", () => {
    for (const file of ["swap/config/swap-config.ts", "swap/rpc/rpc-clients.ts", "lib/liquidity/actions.ts"]) {
      const imports = readFileSync(path.join(ROOT, file), "utf8")
        .split("\n")
        .filter((line) => /^\s*(import|export)\b.*\bfrom\b|^\s*import\s*\(|^\s*}\s*from\b/.test(line));
      expect(imports.length, file).toBeGreaterThan(0);
      for (const line of imports) {
        expect(line, `${file}: ${line}`).not.toMatch(/region-config|stock-tokens|region-policy|edge-country/);
      }
    }
  });

  it("no module reachable from a \"use client\" file is server-only region code", () => {
    const entries = ["app", "components", "lib"]
      .flatMap((d) => sourceFiles(path.join(ROOT, d)))
      .filter((f) => USE_CLIENT.test(readFileSync(f, "utf8")));
    expect(entries.length).toBeGreaterThan(50); // the walk really started from the client components

    const parent = new Map<string, string | null>(entries.map((e) => [e, null]));
    const queue = [...entries];
    while (queue.length > 0) {
      const file = queue.shift()!;
      if (file.endsWith(".json")) continue;
      for (const spec of runtimeSpecifiers(readFileSync(file, "utf8"))) {
        const target = resolveSpecifier(file, spec);
        if (!target || parent.has(target)) continue;
        parent.set(target, file);
        queue.push(target);
      }
    }

    const reachable = new Set([...parent.keys()].map(rel));
    // The walk does reach the swap package's client-visible corner, so it would see a leak.
    expect(reachable.has("swap/config/swap-config.ts")).toBe(true);

    for (const forbidden of SERVER_ONLY) {
      if (!reachable.has(forbidden)) continue;
      const chain: string[] = [];
      for (let at: string | null | undefined = path.join(ROOT, forbidden); at; at = parent.get(at)) chain.unshift(rel(at));
      expect.fail(`${forbidden} is reachable from the client graph: ${chain.join(" → ")}`);
    }
  });
});

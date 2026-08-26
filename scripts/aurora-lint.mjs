#!/usr/bin/env node
/**
 * Aurora CI lint — the five grep gates from docs/AURORA.md
 * ("Grafted ideas" → Obsidian migration enforcement; Token constitution §6).
 *
 * Gates:
 *   1. raw-color      — raw hex / hsl(NNN literals in components/**
 *   2. theme-markers  — @theme marker integrity in app/globals.css
 *                       (hand-written [data-theme] blocks are a lint error)
 *   3. pulse          — animate-pulse / animate-ping (numbers get em-dashes,
 *                       liveness gets data-age ticks; pulsing is banned)
 *   4. shadow         — shadow-* utilities outside the elevation spec
 *                       (only L3, the heat edge, and landing-cta-primary cast)
 *   5. font-display   — Clash Display outside the leash's enumerated surfaces
 *
 * Wave 0 contract: allowlists are seeded so the CURRENT codebase passes;
 * every entry names the wave that burns it down. NEW violations fail CI now.
 * Exit 1 with file:line listings on any non-allowlisted hit.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/* ── Allowlists (path → the wave that removes the entry) ─────────────── */

// Gate 1 — raw hex/hsl color literals in components/**.
// Spec-sanctioned forever: tokenAvatarHue's inline style (lives in lib/format,
// outside this gate's scope) and the BUY/SELL ink constants (Wave 2, not yet
// built). Everything below is pre-Aurora debt.
const RAW_COLOR_ALLOW = new Set([
  "components/palette/palette-data.test.ts", // SANCTIONED: test fixture mirroring lib/themes.ts swatches — the registry stores hex BY SPEC (generator §4 "swatch = {bg: hex(bg)…}"); nothing renders it as component color
  "components/swap/TokenLogoWithChainBadge.tsx", // SANCTIONED (Wave 3 ruling): chain BRAND glyph fills (Ethereum blue, Robinhood green) are market objects like token logos, not themeable chrome
  "components/maps/edges/TransferEdge.tsx", // SANCTIONED (Wave 4 ruling): graph EDGE mechanics — per-category flow colors are the map's data voice, kept verbatim per "maps keep all graph mechanics"
  "components/maps/nodes/BaseMapNode.tsx", // SANCTIONED (Wave 4 ruling): graph NODE mechanics — entity-category palette (NODE_COLORS) is data-viz identity, not themeable chrome
  // (Wave 6 Daybreak light audit burned down the LatestTradeWidget and
  // NewLaunchesSection entries: their raw ambers now speak tokens.)
]);

// Gate 3 — animate-pulse/ping usage (motion-safe: gated in Wave 0; the class
// itself is removed when each surface migrates: skeletons → two-step opacity,
// numbers → em-dash, status dots → egg instruments).
const PULSE_ALLOW = new Set([]);

// Gate 4 — shadow-* utilities. Sanctioned forever (never allowlist-needed):
// the L3 modal shadow literal below, the heat edge (inset box-shadow in CSS,
// not a shadow- class), and .landing-cta-primary (CSS class, not a utility).
const SHADOW_SANCTIONED = new Set([
  "shadow-[0_24px_48px_-24px_rgba(0,0,0,0.6)]", // L3 — the system's only drop shadow
  "shadow-none", // removal is always allowed
]);
const SHADOW_ALLOW = new Set([
  // (Program close burned the last scheduled entries: card.tsx dropped its
  // shadow-sm, dialog.tsx adopted the sanctioned L3 literal, and
  // LatestTradeWidget's hover glow became the border-sharpen grammar.)
  "components/maps/edges/TransferEdge.tsx", // SANCTIONED (Wave 4 ruling): graph edge mechanics (hover glow underlay), kept per "maps keep all graph mechanics"
  "components/maps/nodes/BaseMapNode.tsx", // SANCTIONED (Wave 4 ruling): graph node mechanics, kept per "maps keep all graph mechanics"
  "components/landing/CommandDeckHero.tsx", // SANCTIONED (Wave 6 ruling): the headline panel's ambient primary wash — showroom register, same marketing-only exception family as .landing-cta-primary; sections outside the four surgical moves stay byte-stable (acceptance #11)
  "components/landing/TabGraveyard.tsx", // SANCTIONED (Wave 6 ruling): the live Nest tab's underglow — showroom register, same marketing-only exception family as .landing-cta-primary
]);

// Gate 5 — font-display (Clash leash). Only the leash's enumerated surfaces
// may register here as they ship: Roost ranks (Wave 5), landing hero
// (Wave 6), mastheads + EMPTY-STATE HEADLINES (their route's wave).
const FONT_DISPLAY_ALLOW = new Set([
  "components/swap/ActivityPanel.tsx", // Wave 3 — empty-state headline (20px, leash-permitted surface)
  "app/notifications/AlertsCenterClient.tsx", // Wave 3 — empty-state headline (20px, leash-permitted surface)
  "components/palette/CommandPalette.tsx", // Wave 3 — palette zero-result empty-state headline (20px, leash-permitted surface)
  "app/favorites/WatchlistClient.tsx", // Wave 3 — favorites bowl empty-state headline (20px, leash-permitted surface); path moved with the /watchlist → /favorites rename 2026-08-26
  "components/explorer/ui/primitives.tsx", // Wave 4 — explorer bowl empty-state headline (20px, leash-permitted surface)
  "app/search/page.tsx", // Wave 5 — zero-result-search bowl empty-state headline (20px, leash-permitted surface)
  "app/leaderboards/RoostClient.tsx", // SANCTIONED (Wave 5): Roost rank numerals — the leash's enumerated leaderboard-rank surface (Clash at 22px, ≥20px floor)
  "components/landing/CommandDeckHero.tsx", // SANCTIONED (Wave 6): landing hero headline — Clash 600 at 40/64px, the leash's enumerated landing surface
  "components/landing/RoostStrip.tsx", // SANCTIONED (Wave 6): ProofRow Roost-strip rank numerals — the leaderboard-rank surface at 22px, mirroring RoostClient's PerchRank
  "components/pair/ShareCardDialog.tsx", // SANCTIONED (Wave 6): share-card featured numerals — the P2 spec's "Clash numerals" surface (52/24px, ≥20px floor)
  "app/trader/[address]/page.tsx", // SANCTIONED (2026-08-26): trader-dossier page MASTHEAD — the leash's enumerated masthead surface (24px, ≥20px floor)
  "app/trader/[address]/replay/[token]/page.tsx", // SANCTIONED (2026-08-26): trade-replay page MASTHEAD — same enumerated surface (20px, at the floor)
]);

/* ── Helpers ─────────────────────────────────────────────────────────── */

const violations = [];
const staleEntries = [];

function report(gate, file, lineNo, text) {
  violations.push({ gate, file, lineNo, text: text.trim().slice(0, 120) });
}

function* walk(dir) {
  for (const name of readdirSync(path.join(ROOT, dir))) {
    const rel = `${dir}/${name}`;
    const st = statSync(path.join(ROOT, rel));
    if (st.isDirectory()) yield* walk(rel);
    else if (/\.(ts|tsx)$/.test(name)) yield rel;
  }
}

// Comment-only lines (docs referencing utilities/colors) never fail a gate.
function isCommentLine(line) {
  const t = line.trim();
  return t.startsWith("//") || t.startsWith("/*") || t.startsWith("*");
}

function scanFiles(dirs, allowSet, gate, matcher) {
  const hitFiles = new Set();
  for (const dir of dirs) {
    for (const file of walk(dir)) {
      const lines = readFileSync(path.join(ROOT, file), "utf8").split("\n");
      lines.forEach((line, i) => {
        if (isCommentLine(line)) return;
        const hit = matcher(line);
        if (!hit) return;
        hitFiles.add(file);
        if (!allowSet.has(file)) report(gate, file, i + 1, line);
      });
    }
  }
  for (const entry of allowSet) {
    if (!hitFiles.has(entry)) staleEntries.push({ gate, entry });
  }
}

/* ── Gate 1: raw colors in components/** ─────────────────────────────── */

const HEX_RE = /#[0-9a-fA-F]{3,8}\b/;
// No \b — arbitrary-value utilities glue hsl( to underscores (…18px_hsl(45,…).
const HSL_RE = /(?<![A-Za-z-])hsla?\(\s*[\d.]/;
scanFiles(["components"], RAW_COLOR_ALLOW, "raw-color", (line) =>
  HEX_RE.test(line) || HSL_RE.test(line)
);

/* ── Gate 2: theme-block marker integrity in app/globals.css ─────────── */

{
  const cssPath = "app/globals.css";
  const lines = readFileSync(path.join(ROOT, cssPath), "utf8").split("\n");
  const MARKER_RE = /\/\*\s*@theme:([\w-]+):(begin|end)\s*\*\//;
  let open = null;
  const seen = new Set();
  lines.forEach((line, i) => {
    const m = line.match(MARKER_RE);
    if (m) {
      const [, id, kind] = m;
      if (kind === "begin") {
        if (open) report("theme-markers", cssPath, i + 1, `begin ${id} while ${open} still open`);
        if (seen.has(id)) report("theme-markers", cssPath, i + 1, `duplicate marker block for ${id}`);
        seen.add(id);
        open = id;
        // Generated header must sit on the line right after begin.
        const next = lines[i + 1] ?? "";
        if (!next.includes(`GENERATED from themes/seeds/${id}.json`)) {
          report("theme-markers", cssPath, i + 2, `block ${id} missing its GENERATED header`);
        }
      } else {
        if (open !== id) report("theme-markers", cssPath, i + 1, `end ${id} without matching begin (open: ${open ?? "none"})`);
        open = null;
      }
      return;
    }
    // A [data-theme] selector outside markers is a hand-written theme block.
    if (/\[data-theme=/.test(line) && !open && !isCommentLine(line)) {
      report("theme-markers", cssPath, i + 1, line);
    }
  });
  if (open) report("theme-markers", cssPath, lines.length, `unterminated block ${open}`);
}

/* ── Gate 3: pulse on surfaces ───────────────────────────────────────── */

const PULSE_RE = /\banimate-(pulse|ping)\b/;
scanFiles(["app", "components"], PULSE_ALLOW, "pulse", (line) => PULSE_RE.test(line));

/* ── Gate 4: shadow utilities outside the elevation spec ─────────────── */

// Tokens like "shadow-2xl", "hover:shadow-primary/40", "shadow-[...]".
// "drop-shadow-*" is out of scope (filter, not box-shadow); the elevation
// spec governs box-shadow.
const SHADOW_TOKEN_RE = /(?<![\w-])(?:[\w-]+:)*shadow-(?:\[[^\]]+\]|[\w/.]+)/g;
scanFiles(["app", "components"], SHADOW_ALLOW, "shadow", (line) => {
  for (const raw of line.matchAll(SHADOW_TOKEN_RE)) {
    const bare = raw[0].replace(/^(?:[\w-]+:)+/, "");
    if (!SHADOW_SANCTIONED.has(bare)) return true;
  }
  return false;
});

/* ── Gate 5: font-display outside the Clash leash ────────────────────── */

const FONT_DISPLAY_RE = /\bfont-display\b/;
scanFiles(["app", "components"], FONT_DISPLAY_ALLOW, "font-display", (line) =>
  FONT_DISPLAY_RE.test(line)
);

/* ── Report ──────────────────────────────────────────────────────────── */

if (staleEntries.length) {
  console.log(`aurora-lint: ${staleEntries.length} stale allowlist entr${staleEntries.length === 1 ? "y" : "ies"} (clean — remove them):`);
  for (const { gate, entry } of staleEntries) console.log(`  [${gate}] ${entry}`);
  console.log("");
}

if (violations.length) {
  console.error(`aurora-lint: ${violations.length} violation(s)\n`);
  for (const gate of ["raw-color", "theme-markers", "pulse", "shadow", "font-display"]) {
    const hits = violations.filter((v) => v.gate === gate);
    if (!hits.length) continue;
    console.error(`── ${gate} (${hits.length}) ──`);
    for (const v of hits) console.error(`  ${v.file}:${v.lineNo}: ${v.text}`);
    console.error("");
  }
  console.error("Fix the violation or (pre-migration surfaces only) extend the gate's allowlist with a burn-down wave comment. See docs/AURORA.md.");
  process.exit(1);
}

console.log("aurora-lint: all five gates green");

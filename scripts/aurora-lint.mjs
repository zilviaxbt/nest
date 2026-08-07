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
  "components/pairs/PairTable.tsx", // Wave 1 — reference table organism rebuild
  "components/chart/PriceChart.tsx", // Wave 2 — chart chrome conventions
  "components/mynest/NestfolioHoldingsWidget.tsx", // Wave 3 — WidgetFrame v2 pass
  "components/swap/FeatherDropAnimation.tsx", // Wave 3 — swap grammar pass
  "components/swap/TokenLogoWithChainBadge.tsx", // Wave 3 — swap grammar pass
  "components/explorer/graph/MiniGraph.tsx", // Wave 4 — explorer long tail
  "components/explorer/graph/TxFlowEdge.tsx", // Wave 4 — explorer long tail
  "components/explorer/graph/TxFlowGraph.tsx", // Wave 4 — explorer long tail
  "components/maps/FilterPanel.tsx", // Wave 4 — nestmaps re-read tokens
  "components/maps/GraphCanvas.tsx", // Wave 4 — nestmaps re-read tokens
  "components/maps/InspectorPanel.tsx", // Wave 4 — nestmaps re-read tokens
  "components/maps/Legend.tsx", // Wave 4 — nestmaps re-read tokens
  "components/maps/NestMapsLayout.tsx", // Wave 4 — nestmaps re-read tokens
  "components/maps/SearchBar.tsx", // Wave 4 — nestmaps re-read tokens
  "components/maps/TimelinePanel.tsx", // Wave 4 — nestmaps re-read tokens
  "components/maps/Toolbar.tsx", // Wave 4 — nestmaps re-read tokens
  "components/maps/edges/TransferEdge.tsx", // Wave 4 — nestmaps re-read tokens
  "components/maps/nodes/BaseMapNode.tsx", // Wave 4 — nestmaps re-read tokens
  "components/home/LatestTradeWidget.tsx", // Wave 6 — landing/home close
  "components/home/NewLaunchesSection.tsx", // Wave 6 — landing/home close
]);

// Gate 3 — animate-pulse/ping usage (motion-safe: gated in Wave 0; the class
// itself is removed when each surface migrates: skeletons → two-step opacity,
// numbers → em-dash, status dots → egg instruments).
const PULSE_ALLOW = new Set([
  "app/gainers-losers/GainersLosersClient.tsx", // Wave 1 — markets core
  "app/launches/LaunchesClient.tsx", // Wave 1 — markets core
  "app/screener/loading.tsx", // Wave 1 — markets core
  "app/trending/TrendingClient.tsx", // Wave 1 — markets core
  "components/pairs/PairList.tsx", // Wave 1 — markets core
  "app/multichart/MultiChartClient.tsx", // Wave 2 — pair/token detail
  "app/pair/[pairAddress]/PairDetailClient.tsx", // Wave 2 — pair/token detail
  "app/pair/[pairAddress]/PairDetailShell.tsx", // Wave 2 — pair/token detail
  "app/token/[tokenAddress]/TokenDetailClient.tsx", // Wave 2 — pair/token detail
  "app/notifications/page.tsx", // Wave 3 — Alerts Center rebuild
  "app/swap/MyNestClient.tsx", // Wave 3 — desk
  "app/wallet/WalletClient.tsx", // Wave 3 — desk
  "components/mynest/ChartInsightsPanel.tsx", // Wave 3 — desk widgets
  "components/mynest/ChartWidget.tsx", // Wave 3 — desk widgets
  "components/mynest/LiquidityWidget.tsx", // Wave 3 — desk widgets
  "components/mynest/MultiChartGrid.tsx", // Wave 3 — desk widgets
  "components/mynest/NestfolioHoldingsWidget.tsx", // Wave 3 — desk widgets
  "components/mynest/NewsWidget.tsx", // Wave 3 — desk widgets
  "components/swap/SwapAmountInput.tsx", // Wave 3 — swap grammar
  "components/swap/TokenList.tsx", // Wave 3 — swap grammar
  "components/watchlist/WatchlistBubbleList.tsx", // Wave 3 — desk
  "app/bridge-monitor/BridgeMonitorClient.tsx", // Wave 4 — intel long tail
  "app/defi/DefiClient.tsx", // Wave 4 — intel long tail
  "app/live-feed/LiveFeedClient.tsx", // Wave 4 — intel long tail
  "app/nestmaps/NestMapsClient.tsx", // Wave 4 — intel long tail
  "app/sniper/page.tsx", // Wave 4 — intel long tail
  "components/defi/lp-shared.tsx", // Wave 4 — intel long tail
  "components/explorer/LiveActivity.tsx", // Wave 4 — explorer long tail
  "components/explorer/ui/IndexerStatusBanner.tsx", // Wave 4 — explorer long tail
  "components/explorer/ui/badges.tsx", // Wave 4 — explorer long tail
  "components/explorer/ui/primitives.tsx", // Wave 4 — explorer long tail
  "app/airdrop/AirdropPhases.tsx", // Wave 5 — earn surfaces
  "app/airdrop/page.tsx", // Wave 5 — earn surfaces
  "app/dex-boost/page.tsx", // Wave 5 — earn surfaces
  "app/search/page.tsx", // Wave 5 — system surfaces
  "app/staking/page.tsx", // Wave 5 — earn surfaces
  "components/layout/RouteLoading.tsx", // Wave 5 — shell restructure
  "components/layout/SearchBox.tsx", // Wave 5 — replaced by ⌘K trigger
  "components/home/HotPairsSection.tsx", // Wave 6 — landing/home close
  "components/home/LazySwapClient.tsx", // Wave 6 — landing/home close
  "components/home/LiveDexSkeleton.tsx", // Wave 6 — landing/home close
  "components/home/NewLaunchesSection.tsx", // Wave 6 — landing/home close
  "components/home/ScreenerSectionFallbacks.tsx", // Wave 6 — landing/home close
  "components/home/TopGainersSection.tsx", // Wave 6 — landing/home close
  "components/landing/CommandDeckHero.tsx", // Wave 6 — landing close
]);

// Gate 4 — shadow-* utilities. Sanctioned forever (never allowlist-needed):
// the L3 modal shadow literal below, the heat edge (inset box-shadow in CSS,
// not a shadow- class), and .landing-cta-primary (CSS class, not a utility).
const SHADOW_SANCTIONED = new Set([
  "shadow-[0_24px_48px_-24px_rgba(0,0,0,0.6)]", // L3 — the system's only drop shadow
  "shadow-none", // removal is always allowed
]);
const SHADOW_ALLOW = new Set([
  "components/ui/card.tsx", // Wave 1 — primitive recipe rewrite
  "app/multichart/MultiChartClient.tsx", // Wave 2 — pair/token detail
  "app/notifications/page.tsx", // Wave 3 — Alerts Center rebuild
  "app/wallet/WalletClient.tsx", // Wave 3 — desk
  "components/mynest/MultiChartGrid.tsx", // Wave 3 — desk widgets
  "components/mynest/WidgetTokenPicker.tsx", // Wave 3 — desk widgets
  "components/swap/SwapSettingsPopover.tsx", // Wave 3 — swap grammar
  "components/ui/dialog.tsx", // Wave 3 — modal L3 adoption
  "app/defi/DefiClient.tsx", // Wave 4 — intel long tail
  "app/sniper/page.tsx", // Wave 4 — intel long tail
  "components/defi/LiquidityModal.tsx", // Wave 4 — intel long tail
  "components/defi/NewPositionFlow.tsx", // Wave 4 — intel long tail
  "components/defi/lp-shared.tsx", // Wave 4 — intel long tail
  "components/explorer/ExplorerSearch.tsx", // Wave 4 — explorer long tail
  "components/explorer/graph/TxFlowEdge.tsx", // Wave 4 — explorer long tail
  "components/explorer/graph/TxFlowGraph.tsx", // Wave 4 — explorer long tail
  "components/explorer/ui/AddressActionMenu.tsx", // Wave 4 — explorer long tail
  "components/explorer/ui/TokenSymbolMenu.tsx", // Wave 4 — explorer long tail
  "components/maps/DataSourceToggle.tsx", // Wave 4 — nestmaps
  "components/maps/FilterPanel.tsx", // Wave 4 — nestmaps
  "components/maps/GraphCanvas.tsx", // Wave 4 — nestmaps
  "components/maps/Legend.tsx", // Wave 4 — nestmaps
  "components/maps/SearchBar.tsx", // Wave 4 — nestmaps
  "components/maps/TimelinePanel.tsx", // Wave 4 — nestmaps
  "components/maps/Toolbar.tsx", // Wave 4 — nestmaps
  "components/maps/edges/TransferEdge.tsx", // Wave 4 — nestmaps
  "components/maps/nodes/BaseMapNode.tsx", // Wave 4 — nestmaps
  "app/airdrop/page.tsx", // Wave 5 — earn surfaces
  "app/dex-boost/page.tsx", // Wave 5 — earn surfaces
  "app/staking/page.tsx", // Wave 5 — earn surfaces
  "components/PremiumGate.tsx", // Wave 5 — account surfaces
  "components/chat/GlobalChatWidget.tsx", // Wave 5 — social surfaces
  "components/layout/AppSettingsPanel.tsx", // Wave 5 — shell restructure
  "components/layout/Header.tsx", // Wave 5 — shell restructure
  "components/layout/SearchBox.tsx", // Wave 5 — replaced by ⌘K trigger
  "components/layout/WatchlistPanel.tsx", // Wave 5 — shell restructure
  "components/legal/WelcomeTermsModal.tsx", // Wave 5 — system surfaces
  "components/home/BuildYourNestBanner.tsx", // Wave 6 — landing/home close
  "components/home/LatestTradeWidget.tsx", // Wave 6 — landing/home close
  "components/landing/CommandDeckHero.tsx", // Wave 6 — landing close
  "components/landing/TabGraveyard.tsx", // Wave 6 — landing close
]);

// Gate 5 — font-display (Clash leash). No surface is sanctioned until the
// enumerated ones ship: Roost ranks (Wave 5), landing hero (Wave 6),
// mastheads + empty states (their route's wave). Seed stays empty.
const FONT_DISPLAY_ALLOW = new Set([]);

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

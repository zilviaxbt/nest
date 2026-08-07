/**
 * palette-data — the Command Palette's pure grammar (docs/AURORA.md →
 * "Navigation shell" COMMAND PALETTE and "New features" P1).
 *
 * Everything here is DOM-free and node-testable (palette-data.test.ts):
 *   - the prefix grammar parser ("> " actions · "# " tokens · "@ " wallets ·
 *     "/" routes · plain = fuzzy search)
 *   - the 0x paste heuristics (40 hex = address, 64 hex = tx)
 *   - the fuzzy scorer used by every local list (routes, actions, "#" hits)
 *   - the route jump list, mirroring the shell's MARKETS/DESK/INTEL/EARN zones
 *   - the action registry builder (themes + densities are injected from their
 *     registries so the palette always offers every registered entry)
 *   - the "#" mode matcher over the shared pools cache
 *
 * The window-event names for the My Nest / Multi Charts board actions live
 * here (not in MyNestGrid) so the header bundle never has to import the
 * react-grid-layout tree just for two constants.
 */

import { toFiniteNumber } from "@/lib/format";
import { NAV_ZONES, SYSTEM_ZONE, type NavZoneTitle } from "@/lib/nav-zones";
import { encodePoolNameForUrl, tokenDisplayName } from "@/lib/utils";
import type { Pool, Token } from "@/lib/types";

/* ── Grid-board action bridge ────────────────────────────────────────── */

/** Toggles arrange mode on the mounted MyNestGrid (My Nest / Multi Charts). */
export const GRID_LOCK_TOGGLE_EVENT = "nest:grid-lock-toggle";
/** Resets the mounted MyNestGrid to its default layout. */
export const GRID_RESET_VIEW_EVENT = "nest:grid-reset-view";
/** Opens the Command Palette from anywhere in the shell (the mobile tab
 * bar's More tab); PaletteTrigger owns the palette and listens. */
export const PALETTE_OPEN_EVENT = "nest:palette-open";

/** Routes that mount a MyNestGrid — the only places the board actions are real. */
export const GRID_ROUTES = ["/my-nest", "/multichart"] as const;

export function isGridRoute(pathname: string | null | undefined): boolean {
  if (!pathname) return false;
  const clean = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  return (GRID_ROUTES as readonly string[]).includes(clean);
}

/* ── Prefix grammar ──────────────────────────────────────────────────── */

export type PaletteMode = "search" | "actions" | "tokens" | "wallets" | "routes";

export interface ParsedPaletteQuery {
  mode: PaletteMode;
  /** The query with the sigil stripped and whitespace trimmed. */
  body: string;
}

const SIGILS: Record<string, PaletteMode> = {
  ">": "actions",
  "#": "tokens",
  "@": "wallets",
  "/": "routes",
};

export function parsePaletteQuery(raw: string): ParsedPaletteQuery {
  const mode = SIGILS[raw.slice(0, 1)];
  if (mode) return { mode, body: raw.slice(1).trim() };
  return { mode: "search", body: raw.trim() };
}

/* ── 0x paste auto-resolve (length heuristics) ───────────────────────── */

export interface HexResolution {
  kind: "address" | "tx";
  value: string;
  href: string;
}

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const TX_RE = /^0x[0-9a-fA-F]{64}$/;

export function isWalletAddress(input: string): boolean {
  return ADDRESS_RE.test(input.trim());
}

/** 40-hex → explorer address · 64-hex → explorer tx · anything else → null. */
export function resolveHexPaste(input: string): HexResolution | null {
  const v = input.trim();
  if (ADDRESS_RE.test(v)) {
    return { kind: "address", value: v, href: `/explorer/address/${v}` };
  }
  if (TX_RE.test(v)) {
    return { kind: "tx", value: v, href: `/explorer/tx/${v}` };
  }
  return null;
}

/** Mono middle-ellipsis per the address grammar: 0x1234…abcd. */
export function shortHex(value: string | null | undefined, head = 6, tail = 4): string {
  if (!value) return "";
  if (value.length <= head + tail + 1) return value;
  return `${value.slice(0, head)}…${value.slice(-tail)}`;
}

/* ── Fuzzy scoring ───────────────────────────────────────────────────── */

/**
 * Deterministic 0–100 relevance score; 0 = no match. Bands: exact (100) >
 * prefix (~90) > word prefix (70) > substring (≤55, earlier is better) >
 * subsequence (20). Ties keep the caller's original order (stable sorts).
 */
export function fuzzyScore(query: string, target: string): number {
  const q = query.trim().toLowerCase();
  if (!q) return 1;
  const t = target.toLowerCase();
  if (!t) return 0;
  if (t === q) return 100;
  if (t.startsWith(q)) return 90 - Math.min(20, (t.length - q.length) * 0.5);
  if (t.includes(` ${q}`)) return 70;
  const idx = t.indexOf(q);
  if (idx >= 0) return 55 - Math.min(20, idx);
  if (q.length < 2) return 0;
  let from = 0;
  for (const ch of q) {
    const found = t.indexOf(ch, from);
    if (found === -1) return 0;
    from = found + 1;
  }
  return 20;
}

/* ── Route jump list (shell zones, shared registry) ──────────────────── */

export const PALETTE_ZONES: readonly NavZoneTitle[] = [
  "Markets",
  "Desk",
  "Intel",
  "Earn",
  "System",
] as const;
export type PaletteZone = NavZoneTitle;

export interface PaletteRoute {
  href: string;
  label: string;
  zone: PaletteZone;
  /** Extra fuzzy fodder (aliases, old names). */
  keywords: string;
}

/**
 * Derived from the shell's zone registry (lib/nav-zones) — Sidebar, AppShell
 * Tape scoping, and this jump list share one source of truth, so a nav entry
 * can never exist in one and not the other (a jump list entry for an
 * unshipped route would be a dead control).
 */
export const PALETTE_ROUTES: PaletteRoute[] = [...NAV_ZONES, SYSTEM_ZONE].flatMap(
  (zone) =>
    zone.items.map((item) => ({
      href: item.href,
      label: item.label,
      zone: zone.title,
      keywords: item.keywords,
    }))
);

/** Ranked route hits for a query; empty query returns the list as-is. */
export function rankRoutes(query: string, limit = PALETTE_ROUTES.length): PaletteRoute[] {
  const q = query.trim();
  if (!q) return PALETTE_ROUTES.slice(0, limit);
  return PALETTE_ROUTES.map((route) => ({
    route,
    score: fuzzyScore(q, `${route.label} ${route.keywords} ${route.href}`),
  }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((x) => x.route);
}

/* ── Action registry ("> ") ──────────────────────────────────────────── */

export type PaletteActionKind =
  | "grid-lock"
  | "grid-reset"
  | "focus-chart"
  | "open-feed"
  | "theme"
  | "density";

export interface PaletteAction {
  kind: PaletteActionKind;
  /** Globally unique row id, e.g. "theme:phosphor". */
  id: string;
  label: string;
  /** Secondary line / right-side context (kept honest: real targets only). */
  sub?: string;
  /** Fuzzy fodder — matched together with the label. */
  keywords: string;
  /** True when the action's state is already active (theme/density). */
  current?: boolean;
  /** Registry argument (theme id, density id). */
  arg?: string;
  /** Theme swatch for the leading dot (theme actions only). */
  swatch?: { bg: string; accent: string };
}

export interface PaletteActionContext {
  themes: ReadonlyArray<{
    id: string;
    label: string;
    retired?: boolean;
    swatch: { bg: string; accent: string };
  }>;
  /**
   * The active theme PREFERENCE: a concrete theme id, or "system" — the
   * sentinel marks the System action as current instead of any theme row.
   */
  activeThemeId: string;
  /**
   * prefers-color-scheme pairing from the theme registry. The System action
   * renders only when this exists ("every control is real or absent").
   */
  systemPair?: { light: string; dark: string } | null;
  densities: ReadonlyArray<{ id: string; label: string }>;
  activeDensity: string;
  /** Whether the current route mounts a widget board (lock/reset are real there). */
  onGridRoute: boolean;
  /**
   * Chart widgets the mounted board exposes to focus (lib/pair-broadcast
   * registry). "> focus chart N" rows exist for exactly these — a board
   * with no charts (or no board at all) offers none.
   */
  focusableCharts?: number;
}

/**
 * The full "> " action list. Board actions appear only where a board exists
 * ("every control is real or absent"); theme actions cover every registered,
 * non-retired theme; density actions cover every registered level.
 */
export function buildPaletteActions(ctx: PaletteActionContext): PaletteAction[] {
  const actions: PaletteAction[] = [];
  if (ctx.onGridRoute) {
    actions.push({
      kind: "grid-lock",
      id: "grid-lock",
      label: "Toggle layout lock",
      sub: "arrange widgets on this board",
      keywords: "toggle layout lock unlock arrange widgets grid board",
    });
    actions.push({
      kind: "grid-reset",
      id: "grid-reset",
      label: "Reset view",
      sub: "restore the default widget layout",
      keywords: "reset view layout default widgets board",
    });
    // Focused-pair broadcast (Wave 6): one row per chart the board actually
    // mounts — the palette mirror of ⌘1–9.
    const charts = Math.max(0, Math.min(ctx.focusableCharts ?? 0, 9));
    for (let n = 1; n <= charts; n++) {
      actions.push({
        kind: "focus-chart",
        id: `focus-chart:${n}`,
        label: `Focus chart ${n}`,
        sub: "broadcast its pair to sibling widgets",
        keywords: `focus chart ${n} broadcast pair desk widgets ⌘${n}`,
        arg: String(n),
      });
    }
  }
  actions.push({
    kind: "open-feed",
    id: "open-feed",
    label: "Open full feed",
    sub: "/live-feed",
    keywords: "open full feed live trades tape",
  });
  if (ctx.systemPair) {
    const labelOf = (id: string) =>
      ctx.themes.find((t) => t.id === id)?.label ?? id;
    actions.push({
      kind: "theme",
      id: "theme:system",
      label: "Theme: System",
      sub: `${labelOf(ctx.systemPair.light)} ⇄ ${labelOf(ctx.systemPair.dark)} with your OS`,
      keywords: "theme system auto os light dark prefers-color-scheme",
      current: ctx.activeThemeId === "system",
      arg: "system",
    });
  }
  for (const t of ctx.themes) {
    if (t.retired) continue;
    actions.push({
      kind: "theme",
      id: `theme:${t.id}`,
      label: `Theme: ${t.label}`,
      keywords: `theme ${t.label} ${t.id}`,
      current: t.id === ctx.activeThemeId,
      arg: t.id,
      swatch: t.swatch,
    });
  }
  for (const d of ctx.densities) {
    actions.push({
      kind: "density",
      id: `density:${d.id}`,
      label: `Density: ${d.label}`,
      keywords: `density ${d.label} rows tables`,
      current: d.id === ctx.activeDensity,
      arg: d.id,
    });
  }
  return actions;
}

/** Ranked action hits; empty query returns everything in registry order. */
export function rankActions(actions: PaletteAction[], query: string): PaletteAction[] {
  const q = query.trim();
  if (!q) return actions;
  return actions
    .map((action) => ({ action, score: fuzzyScore(q, `${action.label} ${action.keywords}`) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((x) => x.action);
}

/* ── "#" token search over the shared pools cache ────────────────────── */

/** Rollup rows carry these via the schema's passthrough. */
export type PoolExt = Pool & {
  price_usd?: number | string | null;
  price_change_24h?: number | null;
};

export interface PoolTokenHit {
  pool: Pool;
  /** Base (token0) display symbol — the side the cached price belongs to. */
  symbol: string;
  /** "BASE/QUOTE" mono pair meta. */
  pairLabel: string;
  assetId: string | null;
  image: string | null;
  priceUsd: number | string | null;
  change24h: number | null;
  tvlUsd: number | null;
}

/**
 * Match the live pools cache by either side's display symbol, deduped to one
 * row per base token (best score, then deepest TVL). Empty query = the cache
 * ranked by TVL — "the market right now".
 */
export function poolTokenHits(pools: Pool[], query: string, limit = 8): PoolTokenHit[] {
  const q = query.trim();
  const best = new Map<string, { hit: PoolTokenHit; score: number }>();
  for (const pool of pools) {
    const ext = pool as PoolExt;
    const s0 = tokenDisplayName(pool.token0);
    const s1 = tokenDisplayName(pool.token1);
    const score = q
      ? Math.max(fuzzyScore(q, s0), fuzzyScore(q, s1) * 0.85)
      : 1;
    if (score <= 0) continue;
    const tvl = toFiniteNumber(pool.tvl_usd);
    const key = (pool.token0_asset_id ?? pool.pool_name).toLowerCase();
    const existing = best.get(key);
    if (
      existing &&
      (existing.score > score ||
        (existing.score === score && (existing.hit.tvlUsd ?? -1) >= (tvl ?? -1)))
    ) {
      continue;
    }
    const change = ext.price_change_24h;
    best.set(key, {
      score,
      hit: {
        pool,
        symbol: s0,
        pairLabel: `${s0}/${s1}`,
        assetId: pool.token0_asset_id ?? null,
        image: pool.token0_image ?? null,
        priceUsd: ext.price_usd ?? null,
        change24h: change != null && Number.isFinite(Number(change)) ? Number(change) : null,
        tvlUsd: tvl,
      },
    });
  }
  return Array.from(best.values())
    .sort(
      (a, b) => b.score - a.score || (b.hit.tvlUsd ?? -1) - (a.hit.tvlUsd ?? -1)
    )
    .slice(0, limit)
    .map((x) => x.hit);
}

/* ── Plain-search token helpers (SearchBox parity) ───────────────────── */

export type SearchToken = Token & {
  price_usd?: number | string | null;
  market_cap_usd?: number | string | null;
};

/** Display name/symbol pair for an /api/search token row (SearchBox rules). */
export function resolveTokenName(token: SearchToken): { name: string; symbol: string } {
  const symbol =
    (token.asset_type && token.asset_type.length <= 20 ? token.asset_type : null) ||
    tokenDisplayName(token.asset_id);
  const name =
    (token.asset_collection &&
    !["token", "asset", "none", "null", ""].includes(token.asset_collection.toLowerCase())
      ? token.asset_collection
      : null) || symbol;
  return { name, symbol };
}

/**
 * Destination for an /api/search token row: its deepest known pair page when
 * one of the returned pools carries it, else the token page (SearchBox rules).
 */
export function tokenSearchHref(token: SearchToken, pools: Pool[]): string {
  const id = (token.asset_id || token.asset_address || "").toLowerCase();
  if (id) {
    const match = pools.find(
      (p) =>
        (p.token0_asset_id ?? "").toLowerCase() === id ||
        (p.token1_asset_id ?? "").toLowerCase() === id
    );
    if (match?.pool_name) {
      return `/pair/${encodePoolNameForUrl(match.pool_name)}`;
    }
    return `/token/${encodeURIComponent(token.asset_id || token.asset_address || "")}`;
  }
  return "/search";
}

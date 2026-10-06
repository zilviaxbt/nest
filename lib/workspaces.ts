/**
 * workspaces — named My Nest layout presets (docs/AURORA.md → "New features"
 * P2 WORKSPACES; Aerie graft: "named, shareable layout presets with
 * export/import URL").
 *
 * A workspace = one saved board: the react-grid-layout placements (per
 * breakpoint) plus the widget prefs the board client owns (hidden widgets,
 * extra chart instances, Live Feed row count). Everything here is DOM-light
 * and node-testable (workspaces.test.ts):
 *
 *   - versioned localStorage store ("nest-workspaces-v1"; unknown versions
 *     are rejected wholesale, invalid entries are dropped individually)
 *   - save / list / delete with upsert-by-name semantics
 *   - export/import via URL fragment: #ws=<base64url payload>, size-guarded
 *     and structurally validated on import — malformed input yields a typed
 *     rejection for the UI to toast, never a throw
 *   - three starter presets (Trader / Researcher / LP) built from the CURRENT
 *     default layout vocabulary — real widget ids only; unknown ids would be
 *     silently dropped by the grid's reconciler, so the test suite pins them
 *     to WORKSPACE_WIDGET_IDS
 *
 * The board client (app/swap/MyNestClient.tsx) stays the owner of live state:
 * it captures snapshots into this store and applies workspaces back by
 * writing the grid's storage key and remounting the grid. This module never
 * touches component state.
 */

/* ── Storage contract ────────────────────────────────────────────────── */

/** The workspace store's own localStorage key (versioned payload inside). */
export const WORKSPACES_STORAGE_KEY = "nest-workspaces-v1";
export const WORKSPACES_VERSION = 1 as const;

/**
 * The My Nest grid's layout key (MyNestGrid's default). Named here so the
 * board client can pass ONE constant to both the grid (storageKey prop) and
 * the capture/apply helpers below — the grid module itself is dynamic-only
 * (react-grid-layout stays out of eager bundles), so its default cannot be
 * imported statically without dragging the whole tree along.
 */
export const MYNEST_LAYOUT_STORAGE_KEY = "mynest-layout-v4";

/** URL-fragment parameter carrying an exported workspace. */
export const WORKSPACE_HASH_PARAM = "ws";

/* ── Types ───────────────────────────────────────────────────────────── */

export type WorkspaceLiveFeedRows = 10 | 20 | 30;
const LIVE_FEED_ROWS: readonly WorkspaceLiveFeedRows[] = [10, 20, 30];

export interface WorkspaceWidgetPrefs {
  /** Built-in widget ids the board hides. */
  hidden: string[];
  /** Extra chart instance ids ("chart-2"…), in add order. */
  extraCharts: string[];
  /** Live Feed rows preference (drives that widget's exact-fit height). */
  liveFeedRows: WorkspaceLiveFeedRows;
}

/** One grid placement. Constraints (min/max) are NOT stored — the grid's
 * reconciler re-attaches them from the live default layout on apply. */
export interface WorkspaceLayoutItem {
  i: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Placements per breakpoint ("lg" | "md" | "sm" today; validated loosely so
 * future breakpoints survive a round-trip). */
export type WorkspaceLayouts = Record<string, WorkspaceLayoutItem[]>;

export interface WorkspaceSnapshot {
  layouts: WorkspaceLayouts;
  widgets: WorkspaceWidgetPrefs;
}

export interface Workspace extends WorkspaceSnapshot {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
}

/* ── Limits (size guards; import is all-or-nothing) ──────────────────── */

export const WORKSPACE_NAME_MAX = 40;
const ID_MAX = 64;
const WIDGET_ID_MAX = 64;
const MAX_LIST_ITEMS = 40;
const MAX_BREAKPOINTS = 6;
const MAX_LAYOUT_ITEMS = 60;
const MAX_GRID_UNITS = 500;
/** Hard cap on an incoming #ws= payload (chars). A real board is < 3k. */
export const WORKSPACE_PAYLOAD_MAX_CHARS = 24_000;
/** Cap on stored user workspaces (starters excluded). */
export const WORKSPACE_STORE_MAX = 24;

/* ── Widget vocabulary (the CURRENT default board) ───────────────────── */

/**
 * Every real widget id the default My Nest board can render. Mirrors the
 * board client's catalog; the starter presets below and the preset test are
 * pinned to this list. Drift is non-fatal by design — the grid reconciler
 * drops unknown ids and appends defaults for missing ones.
 */
export const WORKSPACE_WIDGET_IDS = [
  "news",
  "chart",
  "swap",
  "nestfolio",
  "nest-tier",
  "live-feed",
  "hottest-pairs",
  "liquidity",
  "guild", // the Social widget; a storage key that outlived Guilds (removed 2026-10-06)
  "chat",
  "live-dex-tokens",
] as const;

/** Extra chart instances the board client can add ("Add chart"). */
export const WORKSPACE_EXTRA_CHART_IDS = ["chart-2", "chart-3", "chart-4"] as const;

const KNOWN_WIDGET_IDS = new Set<string>([
  ...WORKSPACE_WIDGET_IDS,
  ...WORKSPACE_EXTRA_CHART_IDS,
]);

/* ── Validation (structural; never throws) ───────────────────────────── */

/** Trimmed, space-collapsed workspace name, or null when unusable. */
export function sanitizeWorkspaceName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = value.replace(/\s+/g, " ").trim();
  if (!name || name.length > WORKSPACE_NAME_MAX) return null;
  return name;
}

function isStringArray(value: unknown, itemMax: number, listMax: number): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= listMax &&
    value.every((x) => typeof x === "string" && x.length > 0 && x.length <= itemMax)
  );
}

function toGridUnit(value: unknown, min: number): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const n = Math.round(value);
  if (n < min || n > MAX_GRID_UNITS) return null;
  return n;
}

function validateLayoutItem(value: unknown): WorkspaceLayoutItem | null {
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;
  if (typeof v.i !== "string" || !v.i || v.i.length > WIDGET_ID_MAX) return null;
  const x = toGridUnit(v.x, 0);
  const y = toGridUnit(v.y, 0);
  const w = toGridUnit(v.w, 1);
  const h = toGridUnit(v.h, 1);
  if (x == null || y == null || w == null || h == null) return null;
  return { i: v.i, x, y, w, h };
}

/** Prototype-ish keys are never legitimate breakpoint names; assigning
 * "__proto__" on a plain object would silently re-parent it instead of
 * storing data, so a payload carrying one is rejected as malformed. */
const FORBIDDEN_BP_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** Whole-layouts validation: any malformed breakpoint or item rejects. */
export function validateWorkspaceLayouts(value: unknown): WorkspaceLayouts | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > MAX_BREAKPOINTS) return null;
  const out: WorkspaceLayouts = {};
  for (const [bp, items] of entries) {
    if (!bp || bp.length > 16 || FORBIDDEN_BP_KEYS.has(bp)) return null;
    if (!Array.isArray(items) || items.length > MAX_LAYOUT_ITEMS) return null;
    const clean: WorkspaceLayoutItem[] = [];
    for (const item of items) {
      const v = validateLayoutItem(item);
      if (v == null) return null;
      clean.push(v);
    }
    out[bp] = clean;
  }
  return out;
}

export function validateWorkspacePrefs(value: unknown): WorkspaceWidgetPrefs | null {
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;
  if (!isStringArray(v.hidden, WIDGET_ID_MAX, MAX_LIST_ITEMS)) return null;
  if (!isStringArray(v.extraCharts, WIDGET_ID_MAX, MAX_LIST_ITEMS)) return null;
  if (!LIVE_FEED_ROWS.includes(v.liveFeedRows as WorkspaceLiveFeedRows)) return null;
  // extraCharts entries MOUNT chart widgets when a workspace is applied —
  // unlike layout ids (dropped by the grid reconciler) and hidden ids (they
  // merely match nothing), a foreign or duplicated id here would mount
  // arbitrary or colliding chart instances. Constrain to the known chart
  // vocabulary, deduped, order preserved (reconciler philosophy: drift is
  // dropped, never fatal).
  const extraCharts = [...new Set(v.extraCharts as string[])].filter((id) =>
    (WORKSPACE_EXTRA_CHART_IDS as readonly string[]).includes(id)
  );
  return {
    hidden: [...(v.hidden as string[])],
    extraCharts,
    liveFeedRows: v.liveFeedRows as WorkspaceLiveFeedRows,
  };
}

export function validateWorkspaceSnapshot(value: unknown): WorkspaceSnapshot | null {
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;
  const layouts = validateWorkspaceLayouts(v.layouts);
  const widgets = validateWorkspacePrefs(v.widgets);
  if (layouts == null || widgets == null) return null;
  return { layouts, widgets };
}

/** Full stored-workspace validation (store reads drop invalid entries). */
export function validateWorkspace(value: unknown): Workspace | null {
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;
  const snapshot = validateWorkspaceSnapshot(value);
  const name = sanitizeWorkspaceName(v.name);
  if (snapshot == null || name == null) return null;
  if (typeof v.id !== "string" || !v.id || v.id.length > ID_MAX) return null;
  const createdAt = typeof v.createdAt === "number" && Number.isFinite(v.createdAt) ? v.createdAt : 0;
  const updatedAt = typeof v.updatedAt === "number" && Number.isFinite(v.updatedAt) ? v.updatedAt : createdAt;
  return { id: v.id, name, createdAt, updatedAt, ...snapshot };
}

/* ── Starter presets (real widget ids only) ──────────────────────────── */

const STARTER_ID_PREFIX = "starter:";

export function isStarterWorkspace(ws: Pick<Workspace, "id">): boolean {
  return ws.id.startsWith(STARTER_ID_PREFIX);
}

function starter(
  slug: string,
  name: string,
  layout: WorkspaceLayoutItem[],
  widgets: WorkspaceWidgetPrefs
): Workspace {
  return {
    id: `${STARTER_ID_PREFIX}${slug}`,
    name,
    createdAt: 0,
    updatedAt: 0,
    layouts: { lg: layout },
    widgets,
  };
}

/**
 * The three shipped presets, composed strictly from the current default
 * layout vocabulary (sizes respect each widget's min/max constraints, which
 * the grid re-attaches on apply; the Live Feed height of 8 rows matches the
 * 10-row preference each preset carries).
 */
export const STARTER_WORKSPACES: readonly Workspace[] = [
  starter(
    "trader",
    "Trader",
    [
      { i: "chart", x: 0, y: 0, w: 8, h: 16 },
      { i: "swap", x: 8, y: 0, w: 4, h: 11 },
      { i: "live-feed", x: 8, y: 11, w: 4, h: 8 },
      { i: "hottest-pairs", x: 0, y: 16, w: 8, h: 9 },
      { i: "live-dex-tokens", x: 0, y: 25, w: 12, h: 13 },
    ],
    {
      hidden: ["news", "nestfolio", "nest-tier", "liquidity", "guild", "chat"],
      extraCharts: [],
      liveFeedRows: 10,
    }
  ),
  starter(
    "researcher",
    "Researcher",
    [
      { i: "news", x: 0, y: 0, w: 12, h: 1 },
      { i: "chart", x: 0, y: 1, w: 6, h: 14 },
      { i: "chart-2", x: 6, y: 1, w: 6, h: 14 },
      { i: "hottest-pairs", x: 0, y: 15, w: 6, h: 9 },
      { i: "chat", x: 6, y: 15, w: 6, h: 9 },
      { i: "live-dex-tokens", x: 0, y: 24, w: 12, h: 13 },
    ],
    {
      hidden: ["swap", "nestfolio", "nest-tier", "live-feed", "liquidity", "guild"],
      extraCharts: ["chart-2"],
      liveFeedRows: 10,
    }
  ),
  starter(
    "lp",
    "LP",
    [
      { i: "liquidity", x: 0, y: 0, w: 8, h: 10 },
      { i: "nestfolio", x: 8, y: 0, w: 4, h: 9 },
      { i: "swap", x: 8, y: 9, w: 4, h: 11 },
      { i: "chart", x: 0, y: 10, w: 8, h: 14 },
      { i: "nest-tier", x: 8, y: 20, w: 4, h: 6 },
    ],
    {
      hidden: ["news", "live-feed", "hottest-pairs", "guild", "chat", "live-dex-tokens"],
      extraCharts: [],
      liveFeedRows: 10,
    }
  ),
];

/** Every id a starter preset references — the preset test pins these to the
 * known vocabulary so a preset can never point at a widget that doesn't exist. */
export function starterWidgetIdsInUse(): string[] {
  const ids = new Set<string>();
  for (const ws of STARTER_WORKSPACES) {
    for (const items of Object.values(ws.layouts)) for (const it of items) ids.add(it.i);
    for (const id of ws.widgets.hidden) ids.add(id);
    for (const id of ws.widgets.extraCharts) ids.add(id);
  }
  return [...ids];
}

export function isKnownWidgetId(id: string): boolean {
  return KNOWN_WIDGET_IDS.has(id);
}

/* ── Store (module cache + localStorage; reactive snapshot) ──────────── */

let userCache: Workspace[] | null = null;
let listSnapshot: Workspace[] | null = null;
const listeners = new Set<() => void>();

function storage(): Storage | null {
  try {
    if (typeof window === "undefined") return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

function readUserWorkspaces(): Workspace[] {
  const store = storage();
  if (!store) return [];
  try {
    const raw = store.getItem(WORKSPACES_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as { version?: unknown; workspaces?: unknown };
    // Versioned store: an unknown (future/corrupt) version is left untouched
    // on disk and treated as empty here — never partially migrated.
    if (parsed?.version !== WORKSPACES_VERSION || !Array.isArray(parsed.workspaces)) return [];
    const out: Workspace[] = [];
    for (const entry of parsed.workspaces) {
      const ws = validateWorkspace(entry);
      if (ws && !isStarterWorkspace(ws)) out.push(ws);
      if (out.length >= WORKSPACE_STORE_MAX) break;
    }
    return out;
  } catch {
    return [];
  }
}

function writeUserWorkspaces(next: Workspace[]): void {
  userCache = next;
  listSnapshot = null;
  const store = storage();
  if (store) {
    try {
      store.setItem(
        WORKSPACES_STORAGE_KEY,
        JSON.stringify({ version: WORKSPACES_VERSION, workspaces: next })
      );
    } catch {
      /* storage may be unavailable/full — the in-memory list still works */
    }
  }
  for (const fn of listeners) fn();
}

function userWorkspaces(): Workspace[] {
  if (userCache == null) userCache = readUserWorkspaces();
  return userCache;
}

const SERVER_SNAPSHOT: readonly Workspace[] = STARTER_WORKSPACES;

/** Starters first, then saved workspaces (stable identity between writes —
 * useSyncExternalStore-safe). */
export function getWorkspacesSnapshot(): readonly Workspace[] {
  if (listSnapshot == null) listSnapshot = [...STARTER_WORKSPACES, ...userWorkspaces()];
  return listSnapshot;
}

export function getWorkspacesServerSnapshot(): readonly Workspace[] {
  return SERVER_SNAPSHOT;
}

export function subscribeWorkspaces(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Test/HMR hatch — drops the module cache so the next read hits storage. */
export function resetWorkspacesCache(): void {
  userCache = null;
  listSnapshot = null;
}

function newWorkspaceId(now: number): string {
  return `ws_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

/** Case-insensitive name match against a list. */
function findByName(list: Workspace[], name: string): number {
  const key = name.toLowerCase();
  return list.findIndex((ws) => ws.name.toLowerCase() === key);
}

/** "Name", "Name (2)", "Name (3)"… against every visible workspace. */
export function uniqueWorkspaceName(base: string, existing: readonly Workspace[]): string {
  const taken = new Set(existing.map((ws) => ws.name.toLowerCase()));
  if (!taken.has(base.toLowerCase())) return base;
  for (let n = 2; n < 100; n++) {
    const candidate = `${base} (${n})`.slice(0, WORKSPACE_NAME_MAX);
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  return base;
}

/**
 * Save the current board under a name. Same name (case-insensitive, user
 * workspaces only) overwrites — preset semantics. Returns the stored
 * workspace, or null when the name/snapshot doesn't validate.
 */
export function saveWorkspace(name: unknown, snapshot: unknown, now = Date.now()): Workspace | null {
  const cleanName = sanitizeWorkspaceName(name);
  const cleanSnapshot = validateWorkspaceSnapshot(snapshot);
  if (cleanName == null || cleanSnapshot == null) return null;
  const list = [...userWorkspaces()];
  const existing = findByName(list, cleanName);
  if (existing >= 0) {
    const prev = list[existing];
    const ws: Workspace = { ...prev, name: cleanName, updatedAt: now, ...cleanSnapshot };
    list[existing] = ws;
    writeUserWorkspaces(list);
    return ws;
  }
  if (list.length >= WORKSPACE_STORE_MAX) return null;
  const ws: Workspace = {
    id: newWorkspaceId(now),
    name: cleanName,
    createdAt: now,
    updatedAt: now,
    ...cleanSnapshot,
  };
  writeUserWorkspaces([...list, ws]);
  return ws;
}

/** Delete a saved workspace by id. Starters refuse. */
export function deleteWorkspace(id: string): Workspace | null {
  if (id.startsWith(STARTER_ID_PREFIX)) return null;
  const list = userWorkspaces();
  const idx = list.findIndex((ws) => ws.id === id);
  if (idx < 0) return null;
  const removed = list[idx];
  writeUserWorkspaces([...list.slice(0, idx), ...list.slice(idx + 1)]);
  return removed;
}

/* ── Board-layout capture/apply (the grid's own storage shape) ───────── */

/**
 * Read the grid's persisted layouts (MyNestGrid stores { layouts, locked }).
 * An untouched board (no key yet) captures as {} — applying such a workspace
 * simply lands every visible widget on its default placement, which is the
 * correct meaning of "the layout I'm looking at".
 */
export function readStoredLayouts(layoutKey: string): WorkspaceLayouts {
  const store = storage();
  if (!store) return {};
  try {
    const raw = store.getItem(layoutKey);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as { layouts?: unknown };
    return validateWorkspaceLayouts(parsed?.layouts) ?? {};
  } catch {
    return {};
  }
}

/**
 * Write a workspace's layouts into the grid's storage key, preserving the
 * user's current lock state. The caller remounts the grid to make it re-read.
 */
export function applyWorkspaceLayouts(layoutKey: string, ws: WorkspaceSnapshot): void {
  const store = storage();
  if (!store) return;
  let locked = true;
  try {
    const raw = store.getItem(layoutKey);
    if (raw) {
      const parsed = JSON.parse(raw) as { locked?: unknown };
      if (typeof parsed?.locked === "boolean") locked = parsed.locked;
    }
  } catch {
    /* fall through with the safe default */
  }
  try {
    store.setItem(layoutKey, JSON.stringify({ layouts: ws.layouts, locked }));
  } catch {
    /* storage unavailable — apply still updates widget prefs via state */
  }
}

/* ── Export / import via URL fragment ────────────────────────────────── */

const B64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/** URL-safe base64 (no padding), dependency-free and env-agnostic. */
export function encodeBase64Url(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : null;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : null;
    out += B64URL[b0 >> 2];
    out += B64URL[((b0 & 3) << 4) | ((b1 ?? 0) >> 4)];
    if (b1 == null) break;
    out += B64URL[((b1 & 15) << 2) | ((b2 ?? 0) >> 6)];
    if (b2 == null) break;
    out += B64URL[b2 & 63];
  }
  return out;
}

export function decodeBase64Url(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) return null;
  const out = new Uint8Array(Math.floor((text.length * 3) / 4));
  let acc = 0;
  let bits = 0;
  let p = 0;
  for (const ch of text) {
    acc = (acc << 6) | B64URL.indexOf(ch);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[p++] = (acc >> bits) & 0xff;
    }
  }
  return out.subarray(0, p);
}

interface WirePayload {
  v: number;
  name: string;
  layouts: WorkspaceLayouts;
  widgets: WorkspaceWidgetPrefs;
}

/** Compact wire form: name + snapshot only (ids/timestamps are local). */
export function encodeWorkspacePayload(ws: Pick<Workspace, "name" | "layouts" | "widgets">): string {
  const wire: WirePayload = {
    v: WORKSPACES_VERSION,
    name: ws.name,
    layouts: ws.layouts,
    widgets: ws.widgets,
  };
  return encodeBase64Url(new TextEncoder().encode(JSON.stringify(wire)));
}

/** The share fragment for a workspace: "#ws=<payload>". */
export function buildWorkspaceShareHash(
  ws: Pick<Workspace, "name" | "layouts" | "widgets">
): string {
  return `#${WORKSPACE_HASH_PARAM}=${encodeWorkspacePayload(ws)}`;
}

export type WorkspaceImportReason = "too-large" | "encoding" | "version" | "shape" | "full";

export type WorkspaceImportResult =
  | { ok: true; workspace: { name: string } & WorkspaceSnapshot }
  | { ok: false; reason: WorkspaceImportReason };

/**
 * Decode + validate an exported payload. Every failure mode is a typed
 * rejection — oversized input, bad base64/UTF-8/JSON, wrong version, or a
 * shape that doesn't validate. Never throws.
 */
export function decodeWorkspacePayload(payload: string): WorkspaceImportResult {
  if (payload.length > WORKSPACE_PAYLOAD_MAX_CHARS) return { ok: false, reason: "too-large" };
  const bytes = decodeBase64Url(payload);
  if (bytes == null) return { ok: false, reason: "encoding" };
  let wire: unknown;
  try {
    wire = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return { ok: false, reason: "encoding" };
  }
  if (typeof wire !== "object" || wire === null) return { ok: false, reason: "shape" };
  const w = wire as Record<string, unknown>;
  if (w.v !== WORKSPACES_VERSION) return { ok: false, reason: "version" };
  const name = sanitizeWorkspaceName(w.name);
  const snapshot = validateWorkspaceSnapshot(w);
  if (name == null || snapshot == null) return { ok: false, reason: "shape" };
  return { ok: true, workspace: { name, ...snapshot } };
}

/**
 * Parse a location.hash for a workspace payload. Returns null when the hash
 * carries no #ws= parameter at all (the common case), else the typed result.
 */
export function parseWorkspaceHash(hash: string): WorkspaceImportResult | null {
  const m = hash.match(/^#ws=(.*)$/);
  if (!m) return null;
  return decodeWorkspacePayload(m[1]);
}

/**
 * Import from a location.hash: validate, de-collide the name against every
 * visible workspace, store, notify subscribers. Returns null when the hash
 * has no payload; otherwise the import result (with the workspace as saved).
 */
export function importWorkspaceFromHash(
  hash: string,
  now = Date.now()
): ({ ok: true; workspace: Workspace } | { ok: false; reason: WorkspaceImportReason }) | null {
  const parsed = parseWorkspaceHash(hash);
  if (parsed == null) return null;
  if (!parsed.ok) return parsed;
  const name = uniqueWorkspaceName(parsed.workspace.name, getWorkspacesSnapshot());
  const saved = saveWorkspace(
    name,
    { layouts: parsed.workspace.layouts, widgets: parsed.workspace.widgets },
    now
  );
  // The payload already validated — the only remaining refusal is a full store.
  if (saved == null) return { ok: false, reason: "full" };
  return { ok: true, workspace: saved };
}

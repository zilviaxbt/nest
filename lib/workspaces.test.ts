import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  STARTER_WORKSPACES,
  WORKSPACES_STORAGE_KEY,
  WORKSPACES_VERSION,
  WORKSPACE_NAME_MAX,
  WORKSPACE_PAYLOAD_MAX_CHARS,
  WORKSPACE_STORE_MAX,
  buildWorkspaceShareHash,
  decodeBase64Url,
  decodeWorkspacePayload,
  deleteWorkspace,
  encodeBase64Url,
  encodeWorkspacePayload,
  getWorkspacesSnapshot,
  importWorkspaceFromHash,
  isKnownWidgetId,
  isStarterWorkspace,
  parseWorkspaceHash,
  readStoredLayouts,
  applyWorkspaceLayouts,
  resetWorkspacesCache,
  sanitizeWorkspaceName,
  saveWorkspace,
  starterWidgetIdsInUse,
  subscribeWorkspaces,
  uniqueWorkspaceName,
  validateWorkspace,
  validateWorkspaceLayouts,
  validateWorkspaceSnapshot,
  type WorkspaceSnapshot,
} from "./workspaces";

/* ── localStorage stub (node env) ────────────────────────────────────── */

function makeStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (k: string) => (map.has(k) ? (map.get(k) as string) : null),
    key: (i: number) => [...map.keys()][i] ?? null,
    removeItem: (k: string) => void map.delete(k),
    setItem: (k: string, v: string) => void map.set(k, String(v)),
  } as Storage;
}

let store: Storage;

beforeEach(() => {
  store = makeStorage();
  (globalThis as { window?: unknown }).window = { localStorage: store };
  resetWorkspacesCache();
});

afterEach(() => {
  delete (globalThis as { window?: unknown }).window;
  resetWorkspacesCache();
});

const SNAPSHOT: WorkspaceSnapshot = {
  layouts: {
    lg: [
      { i: "chart", x: 0, y: 0, w: 8, h: 16 },
      { i: "swap", x: 8, y: 0, w: 4, h: 11 },
    ],
  },
  widgets: { hidden: ["news"], extraCharts: ["chart-2"], liveFeedRows: 20 },
};

/* ── Validation ──────────────────────────────────────────────────────── */

describe("validation", () => {
  it("sanitizes names: trims, collapses whitespace, caps length", () => {
    expect(sanitizeWorkspaceName("  My   desk  ")).toBe("My desk");
    expect(sanitizeWorkspaceName("")).toBeNull();
    expect(sanitizeWorkspaceName("   ")).toBeNull();
    expect(sanitizeWorkspaceName(42)).toBeNull();
    expect(sanitizeWorkspaceName("x".repeat(WORKSPACE_NAME_MAX))).toHaveLength(WORKSPACE_NAME_MAX);
    expect(sanitizeWorkspaceName("x".repeat(WORKSPACE_NAME_MAX + 1))).toBeNull();
  });

  it("accepts a well-formed snapshot and rounds fractional grid units", () => {
    const snap = validateWorkspaceSnapshot({
      layouts: { lg: [{ i: "chart", x: 0.4, y: 1.6, w: 8, h: 16 }] },
      widgets: { hidden: [], extraCharts: [], liveFeedRows: 10 },
    });
    expect(snap).not.toBeNull();
    expect(snap?.layouts.lg[0]).toEqual({ i: "chart", x: 0, y: 2, w: 8, h: 16 });
  });

  it("rejects malformed layouts wholesale (NaN, zero width, non-array bp)", () => {
    expect(validateWorkspaceLayouts({ lg: [{ i: "chart", x: NaN, y: 0, w: 8, h: 16 }] })).toBeNull();
    expect(validateWorkspaceLayouts({ lg: [{ i: "chart", x: 0, y: 0, w: 0, h: 16 }] })).toBeNull();
    expect(validateWorkspaceLayouts({ lg: { i: "chart" } })).toBeNull();
    expect(validateWorkspaceLayouts([])).toBeNull();
    expect(validateWorkspaceLayouts({ lg: [] })).toEqual({ lg: [] });
  });

  it("rejects snapshots with bad widget prefs", () => {
    const layouts = { lg: [] as never[] };
    expect(
      validateWorkspaceSnapshot({ layouts, widgets: { hidden: [1], extraCharts: [], liveFeedRows: 10 } })
    ).toBeNull();
    expect(
      validateWorkspaceSnapshot({ layouts, widgets: { hidden: [], extraCharts: [], liveFeedRows: 15 } })
    ).toBeNull();
    expect(validateWorkspaceSnapshot({ layouts })).toBeNull();
  });

  it("validateWorkspace requires id + name and backfills timestamps", () => {
    const ws = validateWorkspace({ id: "ws_1", name: "Desk", ...SNAPSHOT });
    expect(ws?.createdAt).toBe(0);
    expect(ws?.updatedAt).toBe(0);
    expect(validateWorkspace({ name: "Desk", ...SNAPSHOT })).toBeNull();
    expect(validateWorkspace({ id: "ws_1", name: "", ...SNAPSHOT })).toBeNull();
  });
});

/* ── Store: save / list / delete ─────────────────────────────────────── */

describe("store", () => {
  it("lists the three starters first, in order", () => {
    const names = getWorkspacesSnapshot().map((ws) => ws.name);
    expect(names.slice(0, 3)).toEqual(["Trader", "Researcher", "LP"]);
    for (const ws of STARTER_WORKSPACES) expect(isStarterWorkspace(ws)).toBe(true);
  });

  it("saves under a name, persists versioned, and notifies subscribers", () => {
    let ticks = 0;
    const off = subscribeWorkspaces(() => ticks++);
    const ws = saveWorkspace("My desk", SNAPSHOT, 1000);
    off();
    expect(ws?.name).toBe("My desk");
    expect(ws?.createdAt).toBe(1000);
    expect(ticks).toBe(1);
    const raw = JSON.parse(store.getItem(WORKSPACES_STORAGE_KEY) ?? "null") as {
      version: number;
      workspaces: unknown[];
    };
    expect(raw.version).toBe(WORKSPACES_VERSION);
    expect(raw.workspaces).toHaveLength(1);
    expect(getWorkspacesSnapshot().map((w) => w.name)).toContain("My desk");
  });

  it("upserts by case-insensitive name, keeping id and createdAt", () => {
    const first = saveWorkspace("Desk", SNAPSHOT, 1000);
    const second = saveWorkspace("desk", { ...SNAPSHOT, widgets: { ...SNAPSHOT.widgets, liveFeedRows: 30 } }, 2000);
    expect(second?.id).toBe(first?.id);
    expect(second?.createdAt).toBe(1000);
    expect(second?.updatedAt).toBe(2000);
    expect(second?.widgets.liveFeedRows).toBe(30);
    expect(getWorkspacesSnapshot().filter((w) => !isStarterWorkspace(w))).toHaveLength(1);
  });

  it("rejects invalid saves and refuses past the store cap", () => {
    expect(saveWorkspace("", SNAPSHOT)).toBeNull();
    expect(saveWorkspace("Desk", { layouts: null, widgets: SNAPSHOT.widgets })).toBeNull();
    for (let i = 0; i < WORKSPACE_STORE_MAX; i++) {
      expect(saveWorkspace(`Desk ${i}`, SNAPSHOT)).not.toBeNull();
    }
    expect(saveWorkspace("One too many", SNAPSHOT)).toBeNull();
  });

  it("deletes saved workspaces but never starters", () => {
    const ws = saveWorkspace("Desk", SNAPSHOT);
    expect(deleteWorkspace("starter:trader")).toBeNull();
    expect(deleteWorkspace("nope")).toBeNull();
    expect(deleteWorkspace(ws!.id)?.name).toBe("Desk");
    expect(getWorkspacesSnapshot().filter((w) => !isStarterWorkspace(w))).toHaveLength(0);
  });

  it("treats an unknown store version as empty and drops invalid entries", () => {
    store.setItem(WORKSPACES_STORAGE_KEY, JSON.stringify({ version: 99, workspaces: [{}] }));
    resetWorkspacesCache();
    expect(getWorkspacesSnapshot()).toHaveLength(STARTER_WORKSPACES.length);

    const good = { id: "ws_ok", name: "Good", ...SNAPSHOT };
    store.setItem(
      WORKSPACES_STORAGE_KEY,
      JSON.stringify({ version: WORKSPACES_VERSION, workspaces: [{ junk: true }, good] })
    );
    resetWorkspacesCache();
    const names = getWorkspacesSnapshot().map((w) => w.name);
    expect(names).toContain("Good");
    expect(getWorkspacesSnapshot()).toHaveLength(STARTER_WORKSPACES.length + 1);
  });

  it("survives corrupt JSON in storage", () => {
    store.setItem(WORKSPACES_STORAGE_KEY, "{not json");
    resetWorkspacesCache();
    expect(getWorkspacesSnapshot()).toHaveLength(STARTER_WORKSPACES.length);
  });
});

/* ── Starter presets: real widget ids only ───────────────────────────── */

describe("starter presets", () => {
  it("reference only ids from the current default layout vocabulary", () => {
    for (const id of starterWidgetIdsInUse()) {
      expect(isKnownWidgetId(id), `unknown widget id in a starter preset: ${id}`).toBe(true);
    }
  });

  it("keep hidden and layout sets disjoint, and extras placed when present", () => {
    for (const ws of STARTER_WORKSPACES) {
      const placed = new Set(ws.layouts.lg.map((it) => it.i));
      for (const hid of ws.widgets.hidden) {
        expect(placed.has(hid), `${ws.name}: hidden widget ${hid} also placed`).toBe(false);
      }
      for (const extra of ws.widgets.extraCharts) {
        expect(placed.has(extra), `${ws.name}: extra chart ${extra} missing a placement`).toBe(true);
      }
      // 12-column board: every placement stays on the grid.
      for (const it of ws.layouts.lg) {
        expect(it.x + it.w).toBeLessThanOrEqual(12);
      }
    }
  });

  it("round-trip through the validator unchanged", () => {
    for (const ws of STARTER_WORKSPACES) {
      expect(validateWorkspace(ws)).toEqual(ws);
    }
  });
});

/* ── Grid-layout capture / apply ─────────────────────────────────────── */

describe("board layout capture/apply", () => {
  const KEY = "mynest-layout-test";

  it("captures {} for a missing or corrupt key and validated layouts otherwise", () => {
    expect(readStoredLayouts(KEY)).toEqual({});
    store.setItem(KEY, "{bad");
    expect(readStoredLayouts(KEY)).toEqual({});
    store.setItem(KEY, JSON.stringify({ layouts: SNAPSHOT.layouts, locked: false }));
    expect(readStoredLayouts(KEY)).toEqual(SNAPSHOT.layouts);
  });

  it("applies layouts while preserving the stored lock state", () => {
    store.setItem(KEY, JSON.stringify({ layouts: {}, locked: false }));
    applyWorkspaceLayouts(KEY, SNAPSHOT);
    const parsed = JSON.parse(store.getItem(KEY) ?? "null") as {
      layouts: unknown;
      locked: boolean;
    };
    expect(parsed.layouts).toEqual(SNAPSHOT.layouts);
    expect(parsed.locked).toBe(false);
    // No prior key → defaults to locked.
    store.removeItem(KEY);
    applyWorkspaceLayouts(KEY, SNAPSHOT);
    expect((JSON.parse(store.getItem(KEY) ?? "null") as { locked: boolean }).locked).toBe(true);
  });
});

/* ── Export / import ─────────────────────────────────────────────────── */

describe("base64url", () => {
  it("round-trips arbitrary bytes without padding", () => {
    for (const len of [0, 1, 2, 3, 4, 31, 32, 33]) {
      const bytes = new Uint8Array(len).map((_, i) => (i * 37 + len) % 256);
      const encoded = encodeBase64Url(bytes);
      expect(encoded).toMatch(/^[A-Za-z0-9_-]*$/);
      expect([...(decodeBase64Url(encoded) ?? [])]).toEqual([...bytes]);
    }
  });

  it("rejects invalid alphabets and impossible lengths", () => {
    expect(decodeBase64Url("a+b/")).toBeNull();
    expect(decodeBase64Url("abcde")).toBeNull();
    expect(decodeBase64Url("")).toEqual(new Uint8Array(0));
  });
});

describe("export/import", () => {
  it("round-trips a workspace through the URL fragment", () => {
    const ws = saveWorkspace("Sniper desk", SNAPSHOT, 1000)!;
    const hash = buildWorkspaceShareHash(ws);
    expect(hash.startsWith("#ws=")).toBe(true);
    const parsed = parseWorkspaceHash(hash);
    expect(parsed).toEqual({
      ok: true,
      workspace: { name: "Sniper desk", layouts: ws.layouts, widgets: ws.widgets },
    });
  });

  it("returns null for hashes without a payload", () => {
    expect(parseWorkspaceHash("")).toBeNull();
    expect(parseWorkspaceHash("#")).toBeNull();
    expect(parseWorkspaceHash("#section-2")).toBeNull();
  });

  it("rejects oversized payloads before decoding", () => {
    const res = decodeWorkspacePayload("A".repeat(WORKSPACE_PAYLOAD_MAX_CHARS + 1));
    expect(res).toEqual({ ok: false, reason: "too-large" });
  });

  it("rejects bad base64, bad JSON, wrong version, and bad shapes — typed, never a throw", () => {
    expect(decodeWorkspacePayload("!!!not-base64!!!")).toEqual({ ok: false, reason: "encoding" });
    expect(decodeWorkspacePayload(encodeBase64Url(new TextEncoder().encode("{oops")))).toEqual({
      ok: false,
      reason: "encoding",
    });
    const wrongVersion = encodeBase64Url(
      new TextEncoder().encode(JSON.stringify({ v: 2, name: "X", ...SNAPSHOT }))
    );
    expect(decodeWorkspacePayload(wrongVersion)).toEqual({ ok: false, reason: "version" });
    const badShape = encodeBase64Url(
      new TextEncoder().encode(JSON.stringify({ v: 1, name: "X", layouts: 5, widgets: SNAPSHOT.widgets }))
    );
    expect(decodeWorkspacePayload(badShape)).toEqual({ ok: false, reason: "shape" });
  });

  it("importWorkspaceFromHash stores under a de-collided name", () => {
    const ws = saveWorkspace("Trader", SNAPSHOT, 1000)!; // collides with the starter AND itself
    const res = importWorkspaceFromHash(buildWorkspaceShareHash(ws), 2000);
    expect(res?.ok).toBe(true);
    if (res?.ok) {
      expect(res.workspace.name).toBe("Trader (2)");
      expect(res.workspace.layouts).toEqual(ws.layouts);
    }
    expect(importWorkspaceFromHash("#plain-anchor")).toBeNull();
    const bad = importWorkspaceFromHash("#ws=???");
    expect(bad).toEqual({ ok: false, reason: "encoding" });
  });

  it("uniqueWorkspaceName suffixes against the visible list", () => {
    expect(uniqueWorkspaceName("Fresh", getWorkspacesSnapshot())).toBe("Fresh");
    expect(uniqueWorkspaceName("trader", getWorkspacesSnapshot())).toBe("trader (2)");
  });

  it("encode emits a fragment-safe payload", () => {
    const payload = encodeWorkspacePayload(STARTER_WORKSPACES[0]);
    expect(payload).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(payload.length).toBeLessThan(WORKSPACE_PAYLOAD_MAX_CHARS);
  });
});

/* ── Adversarial imports (program-close QA hardening) ────────────────── */

describe("adversarial imports", () => {
  /** Well-formed wire payload with fields overridden — attacker-controlled. */
  const wire = (over: Record<string, unknown>) =>
    encodeBase64Url(
      new TextEncoder().encode(
        JSON.stringify({ v: WORKSPACES_VERSION, name: "Payload", ...SNAPSHOT, ...over })
      )
    );

  it("drops foreign and duplicate extraCharts ids — nothing foreign ever mounts", () => {
    const res = decodeWorkspacePayload(
      wire({
        widgets: {
          hidden: [],
          extraCharts: ["chart-2", "chart-2", "evil-widget", "chart-9", "chart-3"],
          liveFeedRows: 10,
        },
      })
    );
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.workspace.widgets.extraCharts).toEqual(["chart-2", "chart-3"]);
  });

  it("defuses a mount-bomb payload: 40 chart ids import as zero mounts", () => {
    const ids = Array.from({ length: 40 }, (_, i) => `bomb-${i}`);
    const res = decodeWorkspacePayload(
      wire({ widgets: { hidden: [], extraCharts: ids, liveFeedRows: 10 } })
    );
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.workspace.widgets.extraCharts).toEqual([]);
    // …and end-to-end through the store:
    const stored = importWorkspaceFromHash(
      `#ws=${wire({ widgets: { hidden: [], extraCharts: ids, liveFeedRows: 10 } })}`,
      3000
    );
    expect(stored?.ok).toBe(true);
    if (stored?.ok) expect(stored.workspace.widgets.extraCharts).toEqual([]);
  });

  it("keeps foreign LAYOUT ids (the grid reconciler drops them) but never as known", () => {
    const res = decodeWorkspacePayload(
      wire({ layouts: { lg: [{ i: "not-a-widget", x: 0, y: 0, w: 4, h: 4 }] } })
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.workspace.layouts.lg[0].i).toBe("not-a-widget");
      expect(isKnownWidgetId("not-a-widget")).toBe(false);
    }
  });

  it("rejects __proto__/constructor breakpoint keys without polluting Object.prototype", () => {
    // JSON.parse creates an OWN "__proto__" data property; naive assignment
    // during re-keying would re-parent the layouts object instead of storing
    // the breakpoint. The validator refuses the payload outright.
    const layouts = JSON.parse('{"__proto__": [{"i":"x","x":0,"y":0,"w":1,"h":1}]}') as unknown;
    expect(validateWorkspaceLayouts(layouts)).toBeNull();
    const res = decodeWorkspacePayload(wire({ layouts }));
    expect(res).toEqual({ ok: false, reason: "shape" });
    const ctor = JSON.parse('{"constructor": [{"i":"x","x":0,"y":0,"w":1,"h":1}]}') as unknown;
    expect(validateWorkspaceLayouts(ctor)).toBeNull();
    // The global prototype never picked anything up:
    expect(Object.prototype).not.toHaveProperty("0");
    expect(({} as Record<string, unknown>).x).toBeUndefined();
  });

  it("rejects structural flooding: too many items, breakpoints, or huge units", () => {
    const item = (i: number) => ({ i: `w${i}`, x: 0, y: i, w: 1, h: 1 });
    const tooManyItems = { lg: Array.from({ length: 61 }, (_, i) => item(i)) };
    expect(validateWorkspaceLayouts(tooManyItems)).toBeNull();
    expect(decodeWorkspacePayload(wire({ layouts: tooManyItems }))).toEqual({
      ok: false,
      reason: "shape",
    });
    const tooManyBps = Object.fromEntries(
      Array.from({ length: 7 }, (_, i) => [`bp${i}`, [item(0)]])
    );
    expect(validateWorkspaceLayouts(tooManyBps)).toBeNull();
    const hugeUnits = { lg: [{ i: "chart", x: 0, y: 0, w: 501, h: 1 }] };
    expect(validateWorkspaceLayouts(hugeUnits)).toBeNull();
    const longId = { lg: [{ i: "x".repeat(65), x: 0, y: 0, w: 1, h: 1 }] };
    expect(validateWorkspaceLayouts(longId)).toBeNull();
  });

  it("rejects unusable names at the shape gate", () => {
    expect(decodeWorkspacePayload(wire({ name: "x".repeat(4000) }))).toEqual({
      ok: false,
      reason: "shape",
    });
    expect(decodeWorkspacePayload(wire({ name: "   " }))).toEqual({
      ok: false,
      reason: "shape",
    });
  });

  it("rejects non-object wire forms without throwing", () => {
    const raw = (text: string) => encodeBase64Url(new TextEncoder().encode(text));
    expect(decodeWorkspacePayload(raw("null"))).toEqual({ ok: false, reason: "shape" });
    expect(decodeWorkspacePayload(raw("42"))).toEqual({ ok: false, reason: "shape" });
    expect(decodeWorkspacePayload(raw('"ws"'))).toEqual({ ok: false, reason: "shape" });
    // an array is an object to typeof — it must die on version, not crash
    expect(decodeWorkspacePayload(raw("[1,2,3]"))).toEqual({ ok: false, reason: "version" });
  });
});

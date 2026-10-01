import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { makeHarness, T0 } from "../test/metricsHarness";
import { DASHBOARD_HTML } from "./dashboard";
import type { MetricsSnapshot } from "./types";
import { WARROOM_HTML } from "./warroomPage";
import { DB_LOOKUP_HTML } from "./dbLookupPage";

/**
 * The ops pages are giant TypeScript template literals whose inline <script>
 * is authored as a string — so tsc can NOT see syntax errors in the emitted
 * JavaScript. A `\"` inside the outer literal, for example, collapses to `"`
 * and truncates the emitted JS string mid-expression; the browser then kills
 * the ENTIRE script on a SyntaxError and the page renders as a dead shell
 * (2026-08-25: the dashboard went data-blank in production exactly this way).
 *
 * Parsing each inline script with the Function constructor catches that class
 * at test time. Parse only — nothing is executed.
 */
function inlineScripts(html: string): string[] {
  const out: string[] = [];
  const re = /<script>([\s\S]*?)<\/script>/g;
  for (let m = re.exec(html); m; m = re.exec(html)) out.push(m[1]);
  return out;
}

describe("generated ops pages", () => {
  const pages: Array<[string, string]> = [
    ["dashboard", DASHBOARD_HTML],
    ["warroom", WARROOM_HTML],
    ["db-lookup", DB_LOOKUP_HTML],
  ];

  it.each(pages)("%s inline scripts are syntactically valid JavaScript", (_name, html) => {
    const scripts = inlineScripts(html);
    expect(scripts.length).toBeGreaterThan(0);
    for (const src of scripts) {
      // Compiling IS the assertion: `new Function` parses the source and
      // throws SyntaxError on invalid JS without ever executing the body —
      // which is exactly how this test catches a broken inline dashboard
      // script before it ships. The no-implied-eval rule exists to stop
      // untrusted strings becoming code; this string is our own generated
      // HTML, and nothing here is ever called.
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      expect(() => new Function(src)).not.toThrow();
    }
  });
});

/*
 * Parsing proves syntax only; the 2026-08-25 blank page was a runtime
 * TypeError on a missing field. This runs the dashboard script for real
 * against a DOM/canvas stub that answers every property, feeds it snapshots
 * through a fake fetch, and reads the live pill: render() throwing lands in
 * tick()'s catch, which writes "Unreachable · <error>" there.
 */
type Stub = Record<string | symbol, unknown>;

function stub(): Stub {
  const store: Record<string | symbol, unknown> = {};
  const target = function () {} as unknown as Stub;
  return new Proxy(target, {
    get(_t, prop) {
      if (prop in store) return store[prop];
      switch (prop) {
        case Symbol.toPrimitive:
          return () => 0;
        case "then":
          return undefined;
        case "innerHTML":
        case "textContent":
        case "className":
          return "";
        case "clientWidth":
          return 300;
        case "clientHeight":
          return 100;
        case "querySelectorAll":
          return () => [];
        case "getAttribute":
          return () => null;
        case "getBoundingClientRect":
          return () => ({ top: 0, left: 0, width: 300, height: 100 });
        case "hidden":
        case "checked":
        case "disabled":
          return false;
        default: {
          const child = stub();
          store[prop] = child;
          return child;
        }
      }
    },
    set(_t, prop, value) {
      store[prop] = value;
      return true;
    },
    apply() {
      return stub();
    },
  });
}

async function runDashboard(metrics: unknown): Promise<string> {
  return (await renderDashboard(metrics)).live;
}

async function renderDashboard(metrics: unknown): Promise<{ live: string; html: (id: string) => string }> {
  const src = inlineScripts(DASHBOARD_HTML).join("\n");
  const byId = new Map<string, Stub>();
  const document = {
    getElementById: (id: string) => {
      if (!byId.has(id)) byId.set(id, stub());
      return byId.get(id);
    },
    createElement: () => stub(),
    querySelectorAll: () => [],
    querySelector: () => stub(),
  };
  const window = {
    devicePixelRatio: 1,
    addEventListener: () => {},
    sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    prompt: () => null,
  };
  const respond = (url: string): unknown =>
    url.startsWith("metrics.json") ? metrics : url.startsWith("metrics/history.json") ? { points: [] } : {};
  const fetch = (url: string) =>
    Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(respond(url)) });
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const run = new Function("window", "document", "fetch", "setInterval", src) as (
    ...args: unknown[]
  ) => void;
  run(window, document, fetch, () => 0);
  for (let i = 0; i < 20; i++) await Promise.resolve();
  const text = (id: string, prop: "textContent" | "innerHTML") => {
    const v = (document.getElementById(id) as Stub)[prop];
    return typeof v === "string" ? v : "";
  };
  return { live: text("liveText", "textContent"), html: (id) => text(id, "innerHTML") };
}

describe("dashboard script renders real snapshots", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const asJson = (s: MetricsSnapshot): unknown => JSON.parse(JSON.stringify(s));

  it("renders the bootstrap snapshot and the full 09-30 parked snapshot without a TypeError", async () => {
    const h = makeHarness();
    const boot = await h.seam.buildBootstrapSnapshot();
    expect(await runDashboard(asJson(boot))).toMatch(/^Live/);
    const full = await h.seam.buildSnapshot();
    expect(full.chain?.pipelines.dex.state).toBe("parked-above-node");
    expect(await runDashboard(asJson(full))).toMatch(/^Live/);
  });

  it("renders a snapshot from a build without the chain block, or with a partial one", async () => {
    const h = makeHarness();
    const full = asJson(await h.seam.buildSnapshot()) as Record<string, unknown>;
    expect(await runDashboard({ ...full, chain: undefined })).toMatch(/^Live/);
    expect(await runDashboard({ ...full, chain: { node: { state: null } } })).toMatch(/^Live/);
    expect(await runDashboard({ ...full, chain: null })).toMatch(/^Live/);
  });

  it("the copy sites say the state words, never Synced", async () => {
    const h = makeHarness();
    const page = await renderDashboard(asJson(await h.seam.buildSnapshot()));
    const hero = page.html("hero");
    expect(hero).toContain("Node re-executing");
    expect(hero).toContain("DEX parked above node");
    expect(hero).toContain("Explorer parked above node");
    expect(hero).toContain("RPC calls healthy");
    expect(hero).not.toContain("Indexer synced");
    const sync = page.html("syncCard");
    expect(sync).toContain("parked above node");
    expect(sync).toContain("AHEAD of the node");
    expect(sync).not.toContain("Caught up");
    const explorer = page.html("explorerBody");
    expect(explorer).toContain("Parked above node head");
    expect(explorer).not.toContain("Synced to head");
    expect(page.html("explorerHint")).toContain("Live tail parked above node");
  });

  it("the harness itself catches a render-time TypeError", async () => {
    const h = makeHarness();
    const full = asJson(await h.seam.buildSnapshot()) as Record<string, unknown>;
    expect(await runDashboard({ ...full, ingestion: null })).toMatch(/^Unreachable/);
  });
});

import { readFileSync } from "fs";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { incidentChain, type Incident } from "../test/chainFixtures";
import { makeHarness, T0 } from "../test/metricsHarness";
import { renderWarroom } from "../test/warroomPageHarness";
import { buildWarRoomPayload, WARROOM_NODE_IDS } from "./warroom";
import {
  NODE_CATCHING_UP_BLOCKS,
  NODE_HEAD_STALE_SEC,
  NODE_WORDS,
  PIPELINE_WORDS,
  TIMELINE_MIN_SPAN_BLOCKS,
  ledgerTone,
  nodeTone,
  pipelineTone,
  sourceTone,
  timelineDomain,
} from "./chainState";
import { DASHBOARD_HTML } from "./dashboard";
import { knownWindowsAt } from "./knownWindows";
import type {
  ChainCatchUpMetrics,
  ChainTone,
  GapLedgerState,
  MetricsSnapshot,
  NodeSyncState,
  PipelineState,
  SourceState,
} from "./types";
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

interface RenderOptions {
  /** /metrics/history.json points to seed the charts with. */
  history?: unknown[];
  /** Elements to hand out instead of the generic stub (e.g. a recording canvas). */
  elements?: Record<string, unknown>;
}

interface RenderedPage {
  live: string;
  html: (id: string) => string;
  text: (id: string) => string;
  display: (id: string) => unknown;
}

async function renderDashboard(metrics: unknown, opts: RenderOptions = {}): Promise<RenderedPage> {
  const src = inlineScripts(DASHBOARD_HTML).join("\n");
  const byId = new Map<string, Stub>();
  for (const [id, element] of Object.entries(opts.elements ?? {})) byId.set(id, element as Stub);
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
  const history = { hours: 6, intervalSec: 30, retentionDays: 7, points: opts.history ?? [], windows: [] };
  const respond = (url: string): unknown =>
    url.startsWith("metrics.json") ? metrics : url.startsWith("metrics/history.json") ? history : {};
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
  return {
    live: text("liveText", "textContent"),
    html: (id) => text(id, "innerHTML"),
    text: (id) => text(id, "textContent"),
    display: (id) => ((document.getElementById(id) as Stub).style as Stub).display,
  };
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

/* -------------------------------------------------------------------------- */
/*  The "Chain & catch-up" panel                                               */
/* -------------------------------------------------------------------------- */

describe("dashboard chain panel markup", () => {
  const source = readFileSync(join(__dirname, "dashboard.ts"), "utf8");
  const script = inlineScripts(DASHBOARD_HTML).join("\n");

  it("puts #chain after #fleet's closing tag and before #rpcUsage, with its nav link after Fleet", () => {
    const chainAt = DASHBOARD_HTML.indexOf('<section id="chain">');
    expect(chainAt).toBeGreaterThan(0);
    const fleetClose = DASHBOARD_HTML.indexOf("</section>", DASHBOARD_HTML.indexOf('<section id="fleet">'));
    expect(chainAt).toBeGreaterThan(fleetClose);
    expect(DASHBOARD_HTML.slice(fleetClose + "</section>".length, chainAt).trim()).toBe("");
    expect(chainAt).toBeLessThan(DASHBOARD_HTML.indexOf('<section id="rpcUsage">'));
    for (const id of ["chainStrip", "chainTimeline", "chainTimelineSpan", "chainKpis", "chainWindows"]) {
      expect(DASHBOARD_HTML).toContain(`id="${id}"`);
    }
    const fleetLink = DASHBOARD_HTML.indexOf('<a href="#fleet"');
    const chainLink = DASHBOARD_HTML.indexOf('<a href="#chain">');
    expect(chainLink).toBeGreaterThan(fleetLink);
    expect(chainLink).toBeLessThan(DASHBOARD_HTML.indexOf('<a href="#rpcUsage">'));
    expect(DASHBOARD_HTML.slice(chainLink, DASHBOARD_HTML.indexOf("</a>", chainLink))).toContain("Chain &amp; catch-up");
  });

  it("lists chain in the scroll-spy right after fleet", () => {
    const spy = /var sections = (\[[^\]]*\]);/.exec(script);
    expect(spy).not.toBeNull();
    const sections = JSON.parse(spy![1]) as string[];
    expect(sections.slice(0, 3)).toEqual(["fleet", "chain", "rpcUsage"]);
  });

  it("calls renderChain right after renderHero, and renderChain opens with the null guard", () => {
    expect(script).toMatch(/renderHero\(m\);\s*renderChain\(m\);/);
    expect(script).toMatch(/function renderChain\(m\) \{\s*var c = m\.chain;\s*if \(!c \|\| !c\.node\) \{/);
    expect(script).toContain("Chain state not in this snapshot (older build)");
  });

  it("pins the page's mirrored thresholds to chainState.ts", () => {
    expect(script).toContain(`var TL_MIN_SPAN = ${TIMELINE_MIN_SPAN_BLOCKS};`);
    expect(script).toContain(`var CHAIN_STALE_SEC = ${NODE_HEAD_STALE_SEC};`);
    expect(script).toContain(`var CHAIN_CATCHUP_BLOCKS = ${NODE_CATCHING_UP_BLOCKS};`);
  });

  it("keeps the source literal free of backticks, interpolation and backslash escapes", () => {
    // tsc compiles any of these silently into different JavaScript than was written.
    const open = "DASHBOARD_HTML = `";
    const start = source.indexOf(open) + open.length;
    const end = source.indexOf("`", start);
    expect(source.slice(end, end + 2)).toBe("`;");
    expect(source.indexOf("`", end + 1)).toBe(-1);
    const body = source.slice(start, end);
    expect(body).not.toContain("${");
    expect(body).not.toContain("\\");
  });
});

describe("dashboard chain panel renders", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const FAILED = "Chain panel failed to render";
  const CLS: Record<ChainTone, string> = { good: "good", info: "cyan", warn: "warn", bad: "bad", dim: "dim" };
  const pillHtml = (cls: string, word: string) => `<span class="pill ${cls}"><span class="dot"></span>${word}</span>`;
  const LEDGER_WORDS: Record<GapLedgerState, string> = {
    clear: "clear",
    draining: "draining",
    held: "held",
    "blocked-by-node": "blocked by node",
    idle: "idle",
    unknown: "unknown",
  };
  const SOURCE_WORDS: Record<SourceState, string> = {
    primary: "primary",
    fallback: "FALLBACK",
    "reset-by-restart": "RESET BY RESTART",
    stale: "stale",
  };
  /** One card's / row's slice of the strip, from its label to the next label. */
  const between = (html: string, from: string, to: string | null) => {
    const a = html.indexOf(`>${from}<`);
    expect(a, from).toBeGreaterThanOrEqual(0);
    return to === null ? html.slice(a) : html.slice(a, html.indexOf(`>${to}<`, a));
  };
  const json = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
  /** The axis labels as drawn: side, centre (% of the axis) and text without the per-mark colour spans. */
  const axisLabels = (axis: string) =>
    [...axis.matchAll(/<div class="tl-lbl (above|below)" style="left:([\d.]+)%">(.*?)<\/div>/g)].map((m) => ({
      side: m[1],
      at: Number(m[2]),
      text: m[3].replace(/<[^>]+>/g, ""),
    }));

  async function fullSnapshot(): Promise<Record<string, unknown>> {
    return json(await makeHarness().seam.buildSnapshot()) as unknown as Record<string, unknown>;
  }
  async function withChain(chain: unknown, base?: Record<string, unknown>): Promise<RenderedPage> {
    return renderDashboard({ ...(base ?? (await fullSnapshot())), chain });
  }
  /** Same shape, every leaf null: the worst a half-written block can look. */
  function nullLeaves(v: unknown): unknown {
    if (Array.isArray(v)) return v.map(nullLeaves);
    if (v !== null && typeof v === "object") {
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, nullLeaves(x)]));
    }
    return null;
  }

  it("renders the bootstrap snapshot", async () => {
    const boot = json(await makeHarness().seam.buildBootstrapSnapshot());
    expect(boot.chain?.node).toBeTruthy();
    const page = await renderDashboard(boot);
    expect(page.live).toMatch(/^Live/);
    const strip = page.html("chainStrip");
    expect(strip).not.toContain(FAILED);
    const node = boot.chain!.node;
    expect(strip).toContain(pillHtml(CLS[nodeTone(node.state)], NODE_WORDS[node.state]));
    expect(page.html("chainKpis")).toContain("Node executed head");
  });

  it("shows the placeholder for an older build's snapshot and for an all-null chain block", async () => {
    const base = await fullSnapshot();
    const allNull = { node: null, pipelines: null, gaps: null, sources: null, listings: null, windows: null, summary: null };
    for (const chain of [undefined, null, allNull]) {
      const page = await withChain(chain, base);
      expect(page.live).toMatch(/^Live/);
      expect(page.html("chainStrip")).toBe('<div class="hint">Chain state not in this snapshot (older build)</div>');
      expect(page.display("chainTimelineCard")).toBe("none");
      expect(page.html("chainKpis")).toBe("");
      expect(page.display("chainWindows")).toBe("none");
    }
  });

  it("renders a chain block whose every leaf is null without throwing", async () => {
    const page = await withChain(nullLeaves(incidentChain("0930")));
    expect(page.live).toMatch(/^Live/);
    const strip = page.html("chainStrip");
    expect(strip).not.toContain(FAILED);
    expect(strip).toContain(pillHtml("dim", "unknown"));
    expect(page.html("chainTimeline")).toContain("No block references in this snapshot.");
    expect(page.html("chainKpis")).toContain("Node executed head");
    expect(page.display("chainWindows")).toBe("none");
  });

  it("09-15 frozen node: frozen, both tails waiting on the node, no tip", async () => {
    const page = await withChain(json(incidentChain("0915")));
    const strip = page.html("chainStrip");
    expect(strip).not.toContain(FAILED);
    expect(between(strip, "Node", "Pipelines")).toContain(pillHtml("bad", "frozen"));
    expect(strip).toContain("Node has stopped: its newest block is 5d 3h old");
    const pipes = between(strip, "Pipelines", "History owed");
    expect(pipes.split(pillHtml("cyan", "waiting on node")).length - 1).toBe(2);
    expect(pipes).toContain("Waiting on the node — at its executed head");
    expect(pipes).not.toContain(">live<");
    expect(between(strip, "DEX ledger", "Explorer ledger")).toContain(pillHtml("good", "clear"));
    expect(between(strip, "Explorer ledger", "Sources")).toContain(pillHtml("dim", "unknown"));
    expect(strip).toContain("gate: the replayer does not report to this process");
    const kpis = page.html("chainKpis");
    expect(kpis).toContain("70,000,000");
    expect(kpis).toContain("tip unknown");
    expect(kpis).toMatch(/Head age<\/div><div class="val sm" style="color:var\(--bad\)">5d 3h</);
    expect(page.text("chainTimelineFoot")).toContain("tip unknown in this snapshot");
  });

  it("09-25 execution halt: frozen, waiting on the node, owed blocks blocked by the node, a role on the fallback", async () => {
    const page = await withChain(json(incidentChain("0925")));
    const strip = page.html("chainStrip");
    expect(strip).not.toContain(FAILED);
    expect(between(strip, "Node", "Pipelines")).toContain(pillHtml("bad", "frozen"));
    const pipes = between(strip, "Pipelines", "History owed");
    expect(pipes.split(pillHtml("cyan", "waiting on node")).length - 1).toBe(2);
    expect(between(strip, "DEX ledger", "Explorer ledger")).toContain(pillHtml("dim", "blocked by node"));
    expect(between(strip, "Explorer ledger", "Sources")).toContain(pillHtml("cyan", "draining"));
    expect(strip).toContain("explorer stood down");
    const sources = between(strip, "Sources", null);
    expect(sources).toContain(pillHtml("warn", "FALLBACK"));
    expect(sources).toContain("api — Dwellir (fallback since 04:00Z: getBlockNumber: read ECONNRESET)");
    const kpis = page.html("chainKpis");
    expect(kpis).toMatch(/Node behind tip<\/div><div class="val sm" style="color:var\(--warn\)">4,963,474</);
    expect(kpis).toContain("not closing on the tip");
  });

  it("09-30 parked above the node: re-executing node, both tails parked, the breaker reset by restart", async () => {
    const chain = incidentChain("0930");
    const page = await withChain(json(chain));
    const strip = page.html("chainStrip");
    expect(strip).not.toContain(FAILED);
    expect(between(strip, "Node", "Pipelines")).toContain(pillHtml("warn", "re-executing"));
    const pipes = between(strip, "Pipelines", "History owed");
    expect(pipes.split(pillHtml("warn", "parked above node")).length - 1).toBe(2);
    expect(pipes).toContain("wm 76,875,262 · vs node -4,893,516 · vs tip +24,744");
    expect(pipes).toContain("AHEAD of the node");
    expect(between(strip, "DEX ledger", "Explorer ledger")).toContain(pillHtml("cyan", "draining"));
    expect(strip).toContain("gate: DEX live pass (lag 40/500/350) · explorer pass (lag 300/2,000/500)");
    const sources = between(strip, "Sources", null);
    expect(sources).toContain(pillHtml("warn", "RESET BY RESTART"));
    expect(sources).toContain(pillHtml("good", "primary"));

    // The block axis: header, bands, merged watermark label, off-scale parked ranges.
    expect(page.text("chainTimelineSpan")).toBe("· oldest owed 66.58M → tip 76.90M · 10.32M blocks · node at 52%");
    const axis = page.html("chainTimeline");
    expect(axisLabels(axis)).toEqual([
      { side: "above", at: expect.any(Number), text: "node 71.98M" },
      { side: "above", at: expect.any(Number), text: "tip 76.90M" },
      { side: "below", at: expect.any(Number), text: "oldest owed 66.58M" },
      { side: "below", at: expect.any(Number), text: "DEX 76.88M · EXP 76.88M" },
    ]);
    // A merged label keeps each mark's own colour.
    expect(axis).toContain('<span style="color:var(--warn)">DEX 76.88M</span> · <span style="color:var(--warn)">EXP 76.88M</span>');
    expect(axis).toContain(">4.89M owed above node<");
    expect(axis).toContain(">oldest owed 66.58M<");
    expect(page.text("chainTimelineFoot")).toBe("◂ 428 parked · 1.70M blocks (off scale)");
    // Positions come from the same domain the server's timelineDomain computes.
    const dom = timelineDomain({
      tip: chain.node.consensusTip,
      marks: [chain.node.executedHead, chain.pipelines.dex.watermark, chain.pipelines.explorer!.watermark],
      oldestPendingFrom: chain.gaps.dex.oldestPendingFrom,
    })!;
    const left = (b: number) => `left:${(((b - dom.lo) / (dom.hi - dom.lo)) * 100).toFixed(2)}%`;
    expect(axis).toContain(`<div class="tl-mark" style="${left(chain.node.consensusTip!)};background:var(--accent)">`);
    expect(axis).toContain(`<div class="tl-mark" style="${left(chain.node.executedHead!)};background:var(--warn)">`);

    const kpis = page.html("chainKpis");
    expect(kpis).toContain("71,981,746");
    expect(kpis).toContain("76,900,006");
    expect(kpis).toContain("ETA 38h 9m → 2026-10-02 13:21Z");
    expect(kpis).toContain("+45.8 blk/s · newest block 5d 17h old");
  });

  it("a caught-up fleet is one full-width executed bar captioned with the spread", async () => {
    const chain = json(incidentChain("0930"));
    const tip = 76_900_006;
    chain.node = { ...chain.node, state: "following", executedHead: tip, consensusTip: tip, behindTip: 0 };
    chain.pipelines.dex = { ...chain.pipelines.dex, state: "live", watermark: tip - 40 };
    chain.pipelines.explorer = { ...chain.pipelines.explorer!, state: "live", watermark: tip - 12 };
    chain.gaps.dex = { ...chain.gaps.dex, state: "clear", pendingBlocks: 0, parkedRanges: 0 };
    const page = await withChain(chain);
    expect(page.text("chainTimelineSpan")).toBe("· all marks within 40 blocks of the tip");
    expect(page.html("chainTimeline")).toContain('<div class="tl-band good" style="left:0.00%;width:100.00%"></div>');
    expect(page.html("chainTimeline")).not.toContain("tl-band warn");
  });

  /*
   * Review finding: a merge at a fixed 1.5% of the width let the tip's and a
   * closing node's labels, both above the axis and both past 90%, draw on top
   * of each other ("node 76.6076.90M") for the hours the node spends 155k-690k
   * blocks behind the tip — on a desktop, and longer on a phone.
   */
  const GLYPH_PX = 6; // JetBrains Mono's advance at 10px
  async function axisAt(chain: ChainCatchUpMetrics, widthPx: number, base: Record<string, unknown>) {
    const el = stub();
    el.clientWidth = widthPx;
    const page = await renderDashboard({ ...base, chain }, { elements: { chainTimeline: el } });
    expect(page.html("chainStrip")).not.toContain(FAILED);
    return axisLabels(page.html("chainTimeline"));
  }
  /** Same-side labels as the browser lays them out (centred at `at`, 6px a glyph) never touch. */
  function expectApart(labels: ReturnType<typeof axisLabels>, widthPx: number, what: string) {
    for (const side of ["above", "below"]) {
      const boxes = labels
        .filter((l) => l.side === side)
        .map((l) => {
          const c = (l.at / 100) * widthPx;
          const w = l.text.length * GLYPH_PX;
          return { from: c - w / 2, to: c + w / 2, text: l.text };
        })
        .sort((a, b) => a.from - b.from);
      for (let i = 1; i < boxes.length; i++) {
        expect(boxes[i].from, `${what} ${side}: "${boxes[i - 1].text}" vs "${boxes[i].text}"`).toBeGreaterThan(boxes[i - 1].to);
      }
    }
  }
  const closing = (behind: number) => {
    const chain = json(incidentChain("0930"));
    chain.node.executedHead = chain.node.consensusTip! - behind;
    return chain;
  };

  it("merges the node's label into the tip's while it closes on the tip, at desktop and phone widths", async () => {
    const base = await fullSnapshot();
    for (const width of [1300, 340]) {
      const labels = await axisAt(closing(300_000), width, base);
      expect(labels.filter((l) => l.side === "above").map((l) => l.text), String(width)).toEqual([
        "node 76.60M · tip 76.90M",
      ]);
      expectApart(labels, width, String(width));
    }
    // Far apart, they keep a label each.
    const parked = await axisAt(closing(4_918_260), 1300, base);
    expect(parked.filter((l) => l.side === "above").map((l) => l.text)).toEqual(["node 71.98M", "tip 76.90M"]);
  });

  it("never draws two labels over each other, and names every mark once, across the node's approach and widths", async () => {
    const base = await fullSnapshot();
    const marks = ["tip", "node", "DEX", "EXP", "oldest owed"];
    for (const behind of [20_000, 150_000, 700_000, 1_500_000, 3_000_000, 4_918_260]) {
      for (const width of [340, 720, 1300, 1900]) {
        const what = `${behind} behind @ ${width}px`;
        const labels = await axisAt(closing(behind), width, base);
        expectApart(labels, width, what);
        const named = labels.flatMap((l) => l.text.split(" · ").map((t) => t.replace(/ [\d.]+[KMB]?$/, "")));
        expect(named.sort(), what).toEqual([...marks].sort());
      }
    }
  });

  it("shows the windows strip only while a known window is active", async () => {
    const chain = json(incidentChain("0930"));
    const quiet = await withChain(chain);
    expect(quiet.display("chainWindows")).toBe("none");
    chain.windows = knownWindowsAt(Date.parse("2026-09-30T07:30:00Z"));
    const inside = await withChain(chain);
    expect(inside.display("chainWindows")).toBe("");
    const strip = inside.html("chainWindows");
    expect(strip).toContain("Inside the host-snapshot window 07:00–07:50Z — HostDudes host-side VM snapshot");
    expect(strip).not.toContain("pg-dump");
  });

  it("colours and names every state as chainState.ts tones it (info is cyan on the panel)", async () => {
    const base = await fullSnapshot();
    const render = async (mutate: (c: ChainCatchUpMetrics) => void) => {
      const chain = json(incidentChain("0930"));
      mutate(chain);
      const page = await withChain(chain, base);
      expect(page.html("chainStrip")).not.toContain(FAILED);
      return page.html("chainStrip");
    };
    for (const s of Object.keys(NODE_WORDS) as NodeSyncState[]) {
      const strip = await render((c) => (c.node.state = s));
      expect(between(strip, "Node", "Pipelines"), s).toContain(pillHtml(CLS[nodeTone(s)], NODE_WORDS[s]));
    }
    for (const s of Object.keys(PIPELINE_WORDS) as PipelineState[]) {
      const strip = await render((c) => (c.pipelines.dex.state = s));
      expect(between(strip, "DEX tail", "Explorer tail"), s).toContain(pillHtml(CLS[pipelineTone(s)], PIPELINE_WORDS[s]));
    }
    for (const s of Object.keys(LEDGER_WORDS) as GapLedgerState[]) {
      const strip = await render((c) => (c.gaps.dex.state = s));
      expect(between(strip, "DEX ledger", "Explorer ledger"), s).toContain(pillHtml(CLS[ledgerTone(s)], LEDGER_WORDS[s]));
    }
    for (const s of Object.keys(SOURCE_WORDS) as SourceState[]) {
      const strip = await render((c) => c.sources.roles.forEach((r) => (r.state = s)));
      expect(between(strip, "Sources", null), s).toContain(pillHtml(CLS[sourceTone(s)], SOURCE_WORDS[s]));
    }
  });

  it("escapes every snapshot string it prints", async () => {
    const chain = json(incidentChain("0930"));
    const evil = '<img src=x onerror="alert(1)">';
    chain.node.sentence = evil;
    chain.pipelines.dex.sentence = evil;
    chain.gaps.dex.numbers = evil;
    chain.sources.roles[0].text = evil;
    chain.sources.roles[0].role = evil;
    chain.windows = knownWindowsAt(Date.parse("2026-09-30T07:30:00Z")).map((w) => ({ ...w, note: evil }));
    const page = await withChain(chain);
    for (const id of ["chainStrip", "chainWindows"]) {
      expect(page.html(id)).not.toContain("<img");
      expect(page.html(id)).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
    }
  });

  it("the explorer KPI shows the signed distance to the node, not the clamp's bare 0, while parked", async () => {
    const page = await renderDashboard(await fullSnapshot());
    const body = page.html("explorerBody");
    expect(body).not.toMatch(/>Blocks behind<\/div><div class="val sm"[^>]*>0</);
    expect(body).toMatch(/>Vs node head<\/div><div class="val sm"[^>]*>-4\.90M</);
    expect(body).toContain("parked above node · watermark ahead of the node");
  });

  it("draws live and replay blocks as separate throughput series, breaking a line at null history samples", async () => {
    const strokes: unknown[] = [];
    const ctx: Record<string, unknown> = {
      scale: () => {},
      clearRect: () => {},
      fillText: () => {},
      createLinearGradient: () => ({ addColorStop: () => {} }),
      beginPath: () => {},
      moveTo: () => {},
      lineTo: () => {},
      closePath: () => {},
      fill: () => {},
      stroke: () => strokes.push(ctx.strokeStyle),
    };
    const canvas = { clientWidth: 300, clientHeight: 140, getContext: () => ctx };
    const point = (live: number | null, replay: number | null) => ({
      ts: T0,
      cpuPercent: 1,
      rssMb: 1,
      rpcPerMin: 5,
      apiPerMin: 1,
      swapsPerMin: 1,
      blocksPerMin: (live ?? 0) + (replay ?? 0),
      loopP99Ms: 1,
      dbMb: 1,
      liveBlocksPerMin: live,
      replayBlocksPerMin: replay,
    });
    // Rows from before the columns existed carry null; the snapshot's own sample is appended last.
    const history = [
      point(null, null),
      point(null, null),
      point(600, 900),
      point(610, 950),
      point(null, 990),
      point(620, 1_000),
      point(630, 1_010),
    ];
    const page = await renderDashboard(await fullSnapshot(), { history, elements: { chartThroughput: canvas } });
    expect(page.live).toMatch(/^Live/);
    const count = (color: string) => strokes.filter((s) => s === color).length;
    expect(count("#f59e0b")).toBe(2); // live: two runs either side of the null
    expect(count("#22d3ee")).toBe(1); // replay: one unbroken run
    const legend = page.html("legendThroughput");
    expect(legend).toContain(">Live blocks/min<");
    expect(legend).toContain(">Replay blocks/min<");
    expect(legend).not.toContain(">Blocks/min<");
  });

  it.each<Incident>(["0915", "0925", "0930"])("the %s fixture renders the whole page, not just the panel", async (which) => {
    const page = await withChain(json(incidentChain(which)));
    expect(page.live).toMatch(/^Live/);
    expect(page.html("hero")).toContain("Node ");
  });
});

/* -------------------------------------------------------------------------- */
/*  The War Room page                                                          */
/* -------------------------------------------------------------------------- */

describe("war room script source", () => {
  const source = readFileSync(join(__dirname, "warroomPage.ts"), "utf8");
  const start = source.indexOf("<script>");
  const body = source.slice(start, source.indexOf("</script>", start));

  it("keeps the inline script free of backticks, backslash escapes and all but its one interpolation", () => {
    // tsc compiles any of these silently into different JavaScript than was written.
    expect(start).toBeGreaterThan(0);
    expect(body).not.toContain("`");
    expect(body).not.toContain("\\");
    expect(body.match(/\$\{[^}]*\}/g)).toEqual(["${NODE_TITLES_JSON}"]);
  });
});

describe("war room script renders real payloads", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const json = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
  /** Same shape, every leaf null: the worst a half-written block can look. */
  function nullLeaves(v: unknown): unknown {
    if (Array.isArray(v)) return v.map(nullLeaves);
    if (v !== null && typeof v === "object") {
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, nullLeaves(x)]));
    }
    return null;
  }
  async function renderEveryPanel(payload: unknown): Promise<void> {
    const page = await renderWarroom(payload);
    expect(page.failed()).toBe(false);
    for (const id of WARROOM_NODE_IDS) expect(() => page.open(id), id).not.toThrow();
  }

  it("renders the bootstrap and the full snapshot's payloads, every panel included", async () => {
    const h = makeHarness();
    await renderEveryPanel(json(buildWarRoomPayload(await h.seam.buildBootstrapSnapshot(), T0)));
    await renderEveryPanel(json(buildWarRoomPayload(await h.seam.buildSnapshot(), T0)));
  });

  it("survives a payload from an older build, an all-null chain block and a node-only one", async () => {
    const full = json(buildWarRoomPayload(await makeHarness().seam.buildSnapshot(), T0));
    await renderEveryPanel({ ...full, chain: null });
    await renderEveryPanel({ ...full, chain: undefined });
    await renderEveryPanel({ ...full, chain: nullLeaves(full.chain) });
    await renderEveryPanel({ ...full, chain: { node: { state: "frozen" } } });
    const page = await renderWarroom({ ...full, chain: { node: { state: "frozen" } } });
    expect(page.open("indexer")).toContain("This snapshot carries no DEX tail state.");
  });

  it("escapes every chain string it prints", async () => {
    const full = json(buildWarRoomPayload(await makeHarness().seam.buildSnapshot(), T0));
    full.chain!.node.sentence = '<img src=x onerror="alert(1)">';
    full.chain!.pipelines.dex.numbers = "<b>bold</b>";
    const page = await renderWarroom(full);
    const panel = page.open("indexer");
    expect(panel).not.toContain("<img");
    expect(panel).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
    expect(panel).toContain("&lt;b&gt;bold&lt;/b&gt;");
  });

  it("the harness itself catches a render-time TypeError", async () => {
    const full = json(buildWarRoomPayload(await makeHarness().seam.buildSnapshot(), T0));
    expect((await renderWarroom({ ...full, rpc: null })).failed()).toBe(true);
  });
});

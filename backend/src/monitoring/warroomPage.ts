/**
 * War Room — the interactive system map, served at /warroom on the ops monitor.
 *
 * Self-contained HTML/CSS/JS in the same template-string idiom as dashboard.ts:
 * no build step, no npm deps, no framework. A hand-authored SVG schematic
 * (fixed layout, scales via viewBox) shows the whole pipeline end to end —
 * the self-hosted Nitro archive node (the primary RPC source), the hosted
 * fallback it fails over to, the indexer + explorer roles, the stores, the
 * REST API, the web app, and the audience. Node stats update in place from
 * GET /warroom.json every 5s (paused while the tab is hidden).
 *
 * The node/edge/column IDENTITY (ids, titles, columns) is imported from
 * warroom.ts — the same definition the payload builder emits statuses for —
 * so the page can never reference a node the data doesn't ship. Only the
 * geometry (y, heights, stat slots, wire routing) is tuned here, and it is
 * keyed by the shared id types so a mismatch is a compile error.
 *
 * Design constraints (owner's, non-negotiable): match the :9090 dashboard's
 * visual language — dark, dense, monospace-leaning, tabular numerals. Health is
 * a border/text tint shift on the same thresholds the backend alerts on. No
 * pulsing dots, no radar sweeps, no glow, no fake terminals, no animated
 * counters. The only motion is directional dash-drift on edges that are
 * actually flowing, and it respects prefers-reduced-motion. The FAILOVER badge
 * is loud by contrast and placement, not by animation.
 */

import {
  WARROOM_COLUMNS,
  WARROOM_EDGES,
  WARROOM_NODES,
  type WarRoomEdgeId,
  type WarRoomNodeDef,
  type WarRoomNodeId,
} from "./warroom";

/* ------------------------- fixed, hand-tuned geometry ------------------------ */

interface StatSlot {
  key: string;
  /** Empty: a full-width value line (a pre-formatted server string). */
  label: string;
}

/** Page-side geometry for one shared node — everything BUT identity. */
interface NodeGeom {
  y: number;
  h: number;
  stats: StatSlot[];
  /** Source cards get the failover badge + per-role chip slots. */
  sourceCard?: boolean;
}

/** Card width — six columns of these fit the 1455-unit viewBox. */
const W = 190;

/** Column pitch: 190-unit cards + a 55-unit wiring channel. */
const COL_PITCH = 245;
const COL_X0 = 20;

/**
 * Keyed by the shared node-id type: forgetting a node (or inventing one that
 * the data doesn't ship) fails to compile — the old hand-sync hazard is gone.
 */
const NODE_GEOM: Record<WarRoomNodeId, NodeGeom> = {
  archive: {
    // Top of the sources column: the self-hosted primary since the cutover.
    // Grown around the old centre (y 184) so its wires keep their routing.
    // Owner-ruling default: the node word and the two archiveSlots lines
    // lead, calls / min stays, avg latency moved to the panel.
    y: 96,
    h: 176,
    sourceCard: true,
    stats: [
      { key: "arc-node", label: "node" },
      { key: "arc-exec", label: "" },
      { key: "arc-tip", label: "" },
      { key: "arc-calls", label: "calls / min" },
    ],
  },
  rpc: {
    y: 340,
    h: 150,
    sourceCard: true,
    stats: [
      { key: "rpc-calls", label: "calls / min" },
      { key: "rpc-avg", label: "avg" },
      { key: "rpc-budget", label: "budget used" },
    ],
  },
  indexer: {
    y: 56,
    h: 154,
    stats: [
      { key: "ix-behind", label: "behind" },
      { key: "ix-bpm", label: "blocks / min" },
      { key: "ix-spm", label: "swaps / min" },
      { key: "ix-bf", label: "backfills" },
    ],
  },
  explorer: {
    // Same centre (y 379) as before; tall enough that the alert count is not clipped.
    y: 313,
    h: 132,
    stats: [
      { key: "ex-lag", label: "lag" },
      { key: "ex-blocks", label: "blocks" },
      { key: "ex-txs", label: "txs" },
    ],
  },
  postgres: {
    // Sole store card since the SQLite node came off the map (rollback file
    // only — its size lives in this card's detail panel now).
    y: 196,
    h: 130,
    stats: [
      { key: "pg-swaps", label: "swap rows" },
      { key: "pg-txs", label: "tx rows" },
      { key: "pg-blocks", label: "blocks" },
    ],
  },
  api: {
    y: 180,
    h: 118,
    stats: [
      { key: "api-rpm", label: "req / min" },
      { key: "api-avg", label: "avg" },
      { key: "api-err", label: "5xx errors" },
    ],
  },
  redis: {
    y: 408,
    h: 78,
    stats: [],
  },
  web: {
    y: 222,
    h: 100,
    stats: [
      { key: "web-rpm", label: "req / min" },
      { key: "web-pressure", label: "pressure" },
    ],
  },
  browser: {
    y: 252,
    h: 66,
    stats: [],
  },
};

interface NodeLayout extends NodeGeom {
  def: WarRoomNodeDef;
  x: number;
}

const NODES: NodeLayout[] = WARROOM_NODES.map((def) => ({
  def,
  x: COL_X0 + def.column * COL_PITCH,
  ...NODE_GEOM[def.id],
}));

/**
 * Wire routing. `so`/`to_` nudge the attachment points off a card's vertical
 * center so parallel edges never overlap; `ch` picks each wire's own x inside
 * the 55-unit channel between columns so crossings stay readable. Keyed by the
 * shared edge-id type — an id the data doesn't emit is a compile error.
 */
interface EdgeGeom {
  so: number;
  to_: number;
  ch: number;
}

const EDGE_GEOM: Record<WarRoomEdgeId, EdgeGeom> = {
  "archive-indexer": { so: -8, to_: -8, ch: 18 },
  "archive-explorer": { so: 8, to_: -8, ch: 30 },
  "rpc-indexer": { so: -8, to_: 8, ch: 42 },
  "rpc-explorer": { so: 8, to_: 8, ch: 18 },
  "indexer-postgres": { so: -8, to_: -8, ch: 18 },
  "explorer-postgres": { so: 0, to_: 8, ch: 42 },
  "postgres-api": { so: 0, to_: 0, ch: 24 },
  "api-web": { so: 0, to_: -8, ch: 18 },
  "redis-web": { so: 0, to_: 8, ch: 30 },
  "web-browser": { so: 0, to_: 0, ch: 24 },
};

const COLUMN_LABELS = WARROOM_COLUMNS.map((t, i) => ({
  x: COL_X0 + i * COL_PITCH + W / 2,
  t,
}));

function byId(id: WarRoomNodeId): NodeLayout {
  const n = NODES.find((node) => node.def.id === id);
  if (!n) throw new Error(`warroom layout: unknown node "${id}"`);
  return n;
}

/** Rounded-elbow wire (schematic style); short hops become straight runs. */
function edgePath(id: WarRoomEdgeId, from: WarRoomNodeId, to: WarRoomNodeId): string {
  const g = EDGE_GEOM[id];
  const f = byId(from);
  const t = byId(to);
  const sx = f.x + W;
  const sy = Math.round(f.y + f.h / 2 + g.so);
  const tx = t.x;
  const ty = Math.round(t.y + t.h / 2 + g.to_);
  const dy = ty - sy;
  if (Math.abs(dy) <= 30) return `M ${sx} ${sy} L ${tx} ${ty}`;
  const mx = sx + g.ch;
  const r = 10;
  const dir = dy > 0 ? 1 : -1;
  return [
    `M ${sx} ${sy}`,
    `L ${mx - r} ${sy}`,
    `Q ${mx} ${sy} ${mx} ${sy + r * dir}`,
    `L ${mx} ${ty - r * dir}`,
    `Q ${mx} ${ty} ${mx + r} ${ty}`,
    `L ${tx} ${ty}`,
  ].join(" ");
}

function nodeSvg(n: NodeLayout): string {
  const stats = n.stats
    .map((s) =>
      s.label === ""
        ? `<div class="nrow nline"><b id="v-${s.key}">—</b></div>`
        : `<div class="nrow"><span id="l-${s.key}">${s.label}</span><b id="v-${s.key}">—</b></div>`,
    )
    .join("");
  const statsBlock = stats ? `<div class="nstats">${stats}</div>` : "";
  // Source cards carry the failover badge + per-role chip slots (hidden until
  // the payload says otherwise).
  const sourceBlock = n.sourceCard
    ? `<div class="nbadge" id="badge-${n.def.id}"></div><div class="nroles" id="roles-${n.def.id}"></div>`
    : "";
  // The box prefix answers "which machine is that?" at a glance; dynamic sub
  // rewrites in apply() carry the same prefix so it never blinks away.
  return `
      <g class="node" data-node="${n.def.id}" tabindex="0" role="button" aria-label="${n.def.title} — details">
        <foreignObject x="${n.x}" y="${n.y}" width="${W}" height="${n.h}">
          <div xmlns="http://www.w3.org/1999/xhtml" class="ncard">
            <div class="nhead"><span class="ntitle">${n.def.title}</span><span class="nstatus" id="st-${n.def.id}">—</span></div>
            <div class="nsub" id="sub-${n.def.id}"><b class="nboxtag">${n.def.box}</b> · ${n.def.sub}</div>
            ${statsBlock}${sourceBlock}
            <div class="nalert" id="al-${n.def.id}" hidden=""></div>
          </div>
        </foreignObject>
      </g>`;
}

/** Topbar legend: which titles live on which machine, from the shared defs. */
const BOX_LEGEND = (["node VM", "box B"] as const)
  .map((box) => `${box} — ${WARROOM_NODES.filter((n) => n.box === box).map((n) => n.title).join(" · ")}`)
  .join("&ensp;·&ensp;");

const MAP_SVG = `
    <svg viewBox="0 0 1455 510" role="img" aria-label="Nest pipeline system map">
      <defs>
        <marker id="arrDim" viewBox="0 0 8 8" refX="6.5" refY="4" markerWidth="7" markerHeight="7" orient="auto">
          <path d="M1 1 L6.5 4 L1 7" fill="none" style="stroke:var(--border2)" stroke-width="1.3" />
        </marker>
        <marker id="arrOn" viewBox="0 0 8 8" refX="6.5" refY="4" markerWidth="7" markerHeight="7" orient="auto">
          <path d="M1 1 L6.5 4 L1 7" fill="none" style="stroke:rgba(129,140,248,.85)" stroke-width="1.3" />
        </marker>
      </defs>
${COLUMN_LABELS.map((c) => `      <text class="collbl" x="${c.x}" y="34" text-anchor="middle">${c.t}</text>`).join("\n")}
${WARROOM_EDGES.map((e) => `      <path class="flow" data-edge="${e.id}" d="${edgePath(e.id, e.from, e.to)}" />`).join("\n")}
${NODES.map(nodeSvg).join("\n")}
    </svg>`;

/** Panel headings, derived from the same shared definition as the cards. */
const NODE_TITLES_JSON = JSON.stringify(
  Object.fromEntries(WARROOM_NODES.map((n) => [n.id, n.panelTitle])),
);

/* ---------------------------------- page ------------------------------------ */

export const WARROOM_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Nest Ops — War Room</title>
<link rel="preconnect" href="https://fonts.googleapis.com" />
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500;600&display=swap" rel="stylesheet" />
<style>
  :root {
    --bg: #06080c;
    --bg2: #0a0e14;
    --surface: #0f141c;
    --surface2: #151b26;
    --surface3: #1a2230;
    --border: #232d3f;
    --border2: #2d3a52;
    --text: #eef2f7;
    --muted: #7b8ba3;
    --dim: #4a5870;
    --accent: #6366f1;
    --accent2: #818cf8;
    --good: #10b981;
    --good2: #34d399;
    --warn: #f59e0b;
    --bad: #ef4444;
    --mono: "JetBrains Mono", ui-monospace, monospace;
    --sans: "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--text); font: 13px/1.55 var(--sans); }
  a { color: var(--muted); text-decoration: none; }
  a:hover { color: var(--text); }
  .topbar {
    display: flex; align-items: center; justify-content: space-between; gap: 16px;
    padding: 13px 24px; border-bottom: 1px solid var(--border); background: var(--bg2);
  }
  .tb { display: flex; align-items: baseline; gap: 14px; min-width: 0; }
  .topbar h1 { margin: 0; font-size: 16px; font-weight: 700; letter-spacing: -.02em; white-space: nowrap; }
  .meta { color: var(--muted); font: 500 11px var(--mono); white-space: nowrap; }
  .meta.dim { color: var(--dim); }
  .meta.failover {
    color: #fca5a5; border: 1px solid rgba(239,68,68,.65); background: rgba(239,68,68,.12);
    padding: 3px 9px; border-radius: 6px; font-weight: 700; letter-spacing: .06em;
  }
  .navlink {
    font-size: 12px; font-weight: 500; padding: 4px 10px; border: 1px solid var(--border);
    border-radius: 7px; background: var(--surface); white-space: nowrap;
  }
  .navlink:hover { border-color: var(--border2); }
  .stage { position: relative; max-width: 1500px; margin: 0 auto; padding: 14px 22px 30px; }
  .stage svg { display: block; width: 100%; height: auto; }
  .collbl { font: 700 10px var(--mono); letter-spacing: .16em; text-transform: uppercase; fill: var(--dim); }

  /* wires — static faint dashes when dormant, directional drift when flowing */
  .flow {
    fill: none; stroke: var(--border2); stroke-width: 1.4; stroke-dasharray: 7 7;
    opacity: .5; marker-end: url(#arrDim);
  }
  .flow.on {
    stroke: rgba(129,140,248,.75); opacity: .95; marker-end: url(#arrOn);
    animation: dashdrift 1.25s linear infinite;
  }
  @keyframes dashdrift { to { stroke-dashoffset: -28; } }
  @media (prefers-reduced-motion: reduce) { .flow.on { animation: none; } }
  /* gap-replay writes: lit but static, short dashes — the live tail is not flowing (owner-ruling default dash) */
  .flow.on.replay { stroke-dasharray: 2 5; animation: none; }

  /* node cards — health = border/text tint only */
  .node { cursor: pointer; outline: none; }
  .ncard {
    height: 100%; background: var(--surface); border: 1px solid var(--border);
    border-radius: 10px; padding: 10px 12px; overflow: hidden;
  }
  .node.standby .ncard { border-style: dashed; background: rgba(15,20,28,.55); }
  .node.warn .ncard { border-color: rgba(245,158,11,.55); }
  .node.alert .ncard { border-color: rgba(239,68,68,.6); }
  .node.down .ncard { opacity: .75; }
  .node.sel .ncard, .node:focus-visible .ncard { outline: 1px solid rgba(129,140,248,.65); outline-offset: 2px; }
  .nhead { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; }
  .ntitle { font: 600 12.5px var(--sans); color: var(--text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .node.standby .ntitle, .node.down .ntitle { color: var(--muted); }
  .nstatus { font: 600 9.5px var(--mono); text-transform: uppercase; letter-spacing: .06em; color: var(--muted); white-space: nowrap; }
  .node.warn .nstatus { color: var(--warn); }
  .node.alert .nstatus { color: #fca5a5; }
  .node.standby .nstatus, .node.down .nstatus { color: var(--dim); }
  .nsub { margin-top: 2px; font-size: 10px; line-height: 1.35; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .node[data-node="archive"] .nsub, .node[data-node="rpc"] .nsub { white-space: normal; }
  .nboxtag { font: 600 9.5px var(--mono); color: var(--accent2); letter-spacing: .03em; }
  .pjobs { display: flex; flex-wrap: wrap; gap: 5px; }
  .pjobs .rchip { font-size: 9.5px; padding: 2px 7px; }
  .nstats { margin-top: 8px; display: flex; flex-direction: column; gap: 3px; }
  .nrow { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; font-size: 10px; color: var(--muted); }
  .nrow b { font: 500 11px var(--mono); color: var(--text); }
  .nrow b.warn { color: var(--warn); }
  .nrow b.alert { color: #fca5a5; }
  .nrow.nline { justify-content: flex-start; }
  .nrow.nline b { font-size: 10px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .nalert { margin-top: 6px; font: 600 10px var(--mono); color: var(--warn); }
  .node.alert .nalert { color: #fca5a5; }

  /* THE daily-glance alert: solid, high-contrast, no animation */
  .nbadge {
    display: none; margin-top: 7px; padding: 3px 8px; border-radius: 6px;
    border: 1px solid rgba(239,68,68,.7); background: rgba(239,68,68,.16);
    color: #fca5a5; font: 700 10px var(--mono); letter-spacing: .08em; text-transform: uppercase;
  }
  .nbadge.show { display: inline-block; }
  .nroles { margin-top: 6px; display: none; flex-wrap: wrap; gap: 4px; }
  .nroles.show { display: flex; }
  .rchip {
    font: 600 9px var(--mono); padding: 1px 6px; border-radius: 5px;
    border: 1px solid var(--border2); color: var(--muted); white-space: nowrap;
  }
  .rchip.fb { border-color: rgba(239,68,68,.55); color: #fca5a5; }

  /* right-side detail panel */
  #panel {
    position: fixed; top: 55px; right: 0; bottom: 0; width: 352px; z-index: 20;
    background: var(--bg2); border-left: 1px solid var(--border);
    padding: 16px 20px 28px; overflow-y: auto;
    transform: translateX(105%); transition: transform .16s ease;
  }
  #panel.open { transform: translateX(0); }
  @media (prefers-reduced-motion: reduce) { #panel { transition: none; } }
  .phead { display: flex; justify-content: space-between; align-items: flex-start; gap: 10px; margin-bottom: 14px; }
  .phead h2 { margin: 0; font-size: 14px; font-weight: 700; letter-spacing: -.01em; }
  .pstatus { margin-top: 3px; font: 600 10px var(--mono); text-transform: uppercase; letter-spacing: .06em; color: var(--muted); }
  .pstatus.warn { color: var(--warn); }
  .pstatus.alert { color: #fca5a5; }
  .pstatus.standby, .pstatus.down { color: var(--dim); }
  #pClose {
    background: var(--surface); border: 1px solid var(--border); color: var(--muted);
    border-radius: 7px; width: 26px; height: 26px; cursor: pointer; font-size: 12px; line-height: 1;
  }
  #pClose:hover { color: var(--text); border-color: var(--border2); }
  .psec { margin-bottom: 18px; }
  .psec h3 { margin: 0 0 8px; font: 700 10px var(--mono); letter-spacing: .1em; text-transform: uppercase; color: var(--dim); }
  .prow { display: flex; justify-content: space-between; gap: 12px; padding: 3px 0; font-size: 12px; color: var(--muted); }
  .prow b { font: 500 12px var(--mono); color: var(--text); }
  .prow b.warn { color: var(--warn); }
  .prow b.alert { color: #fca5a5; }
  .pnote { margin: 6px 0 0; font-size: 11px; line-height: 1.6; color: var(--muted); }
  .pchain { margin-bottom: 11px; }
  .pchain:last-child { margin-bottom: 0; }
  .pc-head { display: flex; justify-content: space-between; gap: 8px; font-size: 11px; color: var(--text); }
  .pc-head b { font: 600 10px var(--mono); text-transform: uppercase; letter-spacing: .06em; color: var(--muted); }
  .pc-head b.warn { color: var(--warn); }
  .pc-head b.alert { color: #fca5a5; }
  .pchain .pnote { margin-top: 3px; color: var(--text); }
  .pc-nums { margin-top: 2px; font: 500 10px var(--mono); color: var(--dim); overflow-wrap: anywhere; }
  .ptable { width: 100%; border-collapse: collapse; font: 11px var(--mono); }
  .ptable th {
    text-align: left; font: 700 9.5px var(--mono); text-transform: uppercase; letter-spacing: .08em;
    color: var(--dim); padding: 4px 0; border-bottom: 1px solid var(--border);
  }
  .ptable th.num, .ptable td.num { text-align: right; }
  .ptable td { padding: 4px 0 4px 8px; border-bottom: 1px solid rgba(35,45,63,.5); color: var(--text); }
  .ptable td:first-child { padding-left: 0; overflow-wrap: anywhere; }
  .ptable td.num { color: var(--muted); }
  .ptable td.num.warn { color: var(--warn); }
  .ptable tr:last-child td { border-bottom: none; }
  .ptask { margin-bottom: 12px; }
  .ptask:last-child { margin-bottom: 0; }
  .pt-head { display: flex; justify-content: space-between; gap: 8px; font-size: 11px; color: var(--text); }
  .pt-head b { font: 600 11px var(--mono); color: var(--muted); }
  .pt-head b.alert { color: #fca5a5; }
  .ptrack { margin-top: 4px; height: 6px; border-radius: 999px; background: var(--surface3); border: 1px solid var(--border); overflow: hidden; }
  .pfill { height: 100%; border-radius: 999px; background: var(--accent); }
  .pfill.complete { background: var(--border2); }
  .pfill.failed { background: var(--bad); }
  .pfill.pending, .pfill.skipped { background: var(--surface3); }
  .pt-foot { display: flex; justify-content: space-between; gap: 8px; margin-top: 4px; font: 500 10px var(--mono); color: var(--dim); }
  .pt-foot span:first-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .palerts { margin: 0; padding-left: 16px; font-size: 11px; line-height: 1.6; }
  .palerts li.info { color: var(--muted); }
  .palerts li.warn { color: var(--warn); }
  .palerts li.critical { color: #fca5a5; }
  @media (max-width: 900px) { #panel { width: 100%; } }
</style>
</head>
<body>
<header class="topbar">
  <div class="tb">
    <a class="navlink" href="/">← Ops dashboard</a>
    <h1>War Room</h1>
    <span class="meta" id="chainMeta">chain —</span>
    <span class="meta dim">${BOX_LEGEND}</span>
    <span class="meta failover" id="foMeta" hidden="">RPC FAILOVER</span>
  </div>
  <div class="tb">
    <span class="meta" id="updMeta">connecting…</span>
    <span class="meta dim">WG-private · 5s refresh</span>
    <a class="navlink" href="/db">DB lookup</a>
  </div>
</header>

<main class="stage">
${MAP_SVG}
</main>

<aside id="panel" aria-label="Subsystem detail">
  <div class="phead">
    <div>
      <h2 id="pTitle">—</h2>
      <div class="pstatus" id="pStatus">—</div>
    </div>
    <button id="pClose" type="button" aria-label="Close panel">✕</button>
  </div>
  <div id="pBody"></div>
</aside>

<script>
(function () {
  "use strict";

  var NODE_TITLES = ${NODE_TITLES_JSON};
  var STATUSES = ["ok", "warn", "alert", "down", "standby"];

  var payload = null;
  var selected = null;
  var lastAt = null;
  var failed = false;

  function $(id) { return document.getElementById(id); }
  function esc(s) {
    if (s == null) return "";
    return String(s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function fmtInt(n) { return n == null || !isFinite(n) ? "—" : Math.round(n).toLocaleString("en-US"); }
  function fmtRate(n) {
    if (n == null || !isFinite(n)) return "—";
    return n >= 100 ? Math.round(n).toLocaleString("en-US") : n.toFixed(1);
  }
  function fmtMs(n) { return n == null || !isFinite(n) ? "—" : Math.round(n) + "ms"; }
  function fmtPct(n) { return n == null || !isFinite(n) ? "—" : n.toFixed(1) + "%"; }
  function fmtBytes(n) {
    if (n == null || !isFinite(n)) return "—";
    var u = ["B", "KB", "MB", "GB", "TB"], i = 0;
    while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
    return (n < 10 && i > 0 ? n.toFixed(1) : Math.round(n)) + " " + u[i];
  }
  function fmtDur(s) {
    if (s == null || !isFinite(s) || s < 0) return "—";
    s = Math.round(s);
    if (s < 60) return s + "s";
    var m = Math.floor(s / 60);
    if (m < 60) return m + "m " + (s % 60) + "s";
    var h = Math.floor(m / 60);
    if (h < 48) return h + "h " + (m % 60) + "m";
    return Math.floor(h / 24) + "d " + (h % 24) + "h";
  }
  function fmtAgo(ts) {
    if (ts == null || !isFinite(ts) || ts <= 0) return "never";
    return fmtDur(Math.max(0, Math.round((Date.now() - ts) / 1000))) + " ago";
  }
  function fmtUsd(n) {
    if (n == null || !isFinite(n)) return "—";
    return "$" + n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  function tone(v, warnAt, alertAt) {
    if (v == null || !isFinite(v)) return "";
    if (v >= alertAt) return "alert";
    if (v >= warnAt) return "warn";
    return "";
  }
  function setText(id, s) { var el = $(id); if (el && el.textContent !== s) el.textContent = s; }
  function setSub(id, box, s) {
    var el = $(id);
    if (!el) return;
    var html = '<b class="nboxtag">' + esc(box) + "</b> · " + esc(s);
    if (el.innerHTML !== html) el.innerHTML = html;
  }
  function setVal(id, s, t) {
    var el = $(id);
    if (!el) return;
    if (el.textContent !== s) el.textContent = s;
    el.className = t || "";
  }
  function tableRows(tables, name) {
    for (var i = 0; i < tables.length; i++) if (tables[i].table === name) return tables[i].rows;
    return null;
  }
  function nodeEl(id) { return document.querySelector('[data-node="' + id + '"]'); }
  function lagTone(v, th) {
    if (!th) return "";
    return tone(v, th.warnBlocks + 1, th.alertBlocks + 1);
  }

  /* ------------------------------- chain state ------------------------------ */

  // A snapshot from a build without the chain block, or one too broken to
  // read, renders as if the block were absent.
  function chainOf(p) {
    var c = p && p.chain;
    return c && c.node ? c : null;
  }
  function fmtSigned(n) {
    if (n == null || !isFinite(n)) return '—';
    var r = Math.round(n);
    if (r === 0) return '0';
    return (r > 0 ? '+' : '-') + Math.abs(r).toLocaleString('en-US');
  }
  var LEDGER_WORDS = { 'blocked-by-node': 'blocked by node' };
  var SOURCE_WORDS = { fallback: 'fallback', 'reset-by-restart': 'reset by restart' };
  function nodeStateTone(s) {
    if (s === 'frozen' || s === 'unreachable') return 'alert';
    if (s === 'catching-up') return 'warn';
    return '';
  }
  function pipeStateTone(s) {
    if (s === 'stalled') return 'alert';
    if (s === 'catching-up' || s === 'parked-above-node') return 'warn';
    return '';
  }
  function ledgerStateTone(s) {
    if (s === 'idle') return 'alert';
    if (s === 'held') return 'warn';
    return '';
  }
  function sourceStateTone(s) {
    return s === 'fallback' || s === 'reset-by-restart' ? 'warn' : '';
  }
  /**
   * The cards' lag slot. blocksBehind / lag is the clamped vsSource, a bare 0
   * for a tail parked above the node or waiting on it, so outside live /
   * catching-up / stalled the slot shows the signed distance to the node, or
   * the state word when that distance is unknown. The "vs node" relabel is an
   * owner-ruling default.
   */
  function lagSlot(pipe, clamped, th, label) {
    var s = pipe && pipe.state;
    if (!s || s === 'unknown' || s === 'live' || s === 'catching-up' || s === 'stalled') {
      return { label: label, value: fmtInt(clamped), tone: lagTone(clamped, th) };
    }
    var t = s === 'parked-above-node' ? 'warn' : '';
    if (s !== 'off' && pipe.vsNode != null && isFinite(pipe.vsNode)) {
      return { label: 'vs node', value: fmtSigned(pipe.vsNode), tone: t };
    }
    return { label: label, value: String(pipe.word || s), tone: t };
  }

  /* ------------------------------ apply payload ----------------------------- */

  function apply(p) {
    payload = p;
    var src = p.sources || {};
    var selfPrimary = p.provider === "self-hosted-node";
    var foActive = !!src.fallbackActive;
    var th = p.thresholds || {};

    setText("chainMeta",
      (p.chainId != null ? "chain " + p.chainId : "chain —") +
      " · health " + Math.round(p.health.score) + " " + p.health.status);
    var fo = $("foMeta");
    if (fo) fo.hidden = !foActive;

    // Source rail — derived, never hardcoded prose. The archive card is the
    // configured primary since the cutover; the hosted card sits on retainer
    // until the breaker swings load onto it.
    if (selfPrimary) {
      setSub("sub-archive", "node VM", src.fullFallback
        ? "self-hosted primary — offline, load shifted to the hosted fallback"
        : src.mixed
          ? "self-hosted primary — some roles failed over"
          : "self-hosted node · primary feed");
      setSub("sub-rpc", "vendor", foActive
        ? "hosted fallback · carrying the load"
        : src.fallbackConfigured
          ? "hosted fallback · armed, on retainer"
          : "hosted fallback · not configured");
    } else {
      setSub("sub-archive", "node VM", "self-hosted node · standing by");
      setSub("sub-rpc", "vendor", "hosted endpoint · primary");
    }

    var badge = $("badge-rpc");
    if (badge) {
      badge.classList.toggle("show", foActive);
      badge.textContent = foActive
        ? "FAILOVER" + (src.lastFailoverAt ? " · " + fmtAgo(src.lastFailoverAt) : "")
        : "";
    }
    var chips = $("roles-rpc");
    if (chips) {
      chips.classList.toggle("show", !!src.mixed);
      if (src.mixed) {
        var html = "";
        (src.roles || []).forEach(function (r) {
          html += '<span class="rchip' + (r.mode === "fallback" ? " fb" : "") + '">' +
            esc(r.role) + " · " + esc(r.mode) + (r.stale ? " · stale" : "") + "</span>";
        });
        chips.innerHTML = html;
      } else {
        chips.innerHTML = "";
      }
    }

    Object.keys(p.nodes).forEach(function (id) {
      var el = nodeEl(id);
      if (!el) return;
      var st = p.nodes[id];
      STATUSES.forEach(function (s) { el.classList.remove(s); });
      el.classList.add(st.status);
      setText("st-" + id, st.statusText);
      var alertBadge = $("al-" + id);
      if (alertBadge) {
        var n = 0;
        st.alerts.forEach(function (a) { if (a.level !== "info") n++; });
        alertBadge.hidden = n === 0;
        alertBadge.textContent = n === 0 ? "" : n + (n === 1 ? " alert" : " alerts");
      }
    });

    p.edges.forEach(function (e) {
      var el = document.querySelector('[data-edge="' + e.id + '"]');
      if (!el) return;
      el.classList.toggle('on', !!e.active);
      // Only indexer-postgres carries a mode: replay writes are drawn static.
      el.classList.toggle('replay', !!e.active && e.mode === 'replay');
    });

    // The chain client's call stats belong to whichever endpoint is serving.
    var hostedServing = !selfPrimary || foActive;
    var archiveServing = selfPrimary && !src.fullFallback;
    // chain.node describes the PRIMARY client: the archive node only when it is the primary.
    var chain = chainOf(p);
    var arcNode = selfPrimary && chain ? chain.node : null;
    var arcSlots = selfPrimary && chain && chain.archiveSlots ? chain.archiveSlots : null;
    setVal('v-arc-node', arcNode ? String(arcNode.word || arcNode.state || '—') : '—',
      arcNode ? nodeStateTone(arcNode.state) : '');
    setText('v-arc-exec', arcSlots && arcSlots.executed ? String(arcSlots.executed) : '—');
    setText('v-arc-tip', arcSlots && arcSlots.tip ? String(arcSlots.tip) : '—');
    setText("v-arc-calls", archiveServing ? fmtRate(p.rpc.callsPerMin) : "—");
    setText("v-rpc-calls", hostedServing ? fmtRate(p.rpc.callsPerMin) : "—");
    setText("v-rpc-avg", hostedServing ? fmtMs(p.rpc.avgMs) : "—");
    setVal("v-rpc-budget", fmtPct(p.rpc.budgetUsedActualPercent), tone(p.rpc.budgetUsedActualPercent, 80, 100));
    var ixSlot = lagSlot(chain && chain.pipelines ? chain.pipelines.dex : null, p.indexer.blocksBehind, th.indexer, 'behind');
    setText('l-ix-behind', ixSlot.label);
    setVal('v-ix-behind', ixSlot.value, ixSlot.tone);
    setText("v-ix-bpm", fmtRate(p.indexer.blocksPerMin));
    setText("v-ix-spm", fmtRate(p.indexer.swapsPerMin));
    setText("v-ix-bf", p.indexer.backfillActive == null ? "—" : p.indexer.backfillActive + " active");
    var exSlot = lagSlot(chain && chain.pipelines ? chain.pipelines.explorer : null, p.explorer.lag, th.explorer, 'lag');
    setText('l-ex-lag', exSlot.label);
    setVal('v-ex-lag', exSlot.value, exSlot.tone);
    setText("v-ex-blocks", fmtInt(p.explorer.counts.blocks));
    setText("v-ex-txs", fmtInt(p.explorer.counts.transactions));
    setText("v-pg-swaps", fmtInt(tableRows(p.stores.dexTables, "swaps")));
    setText("v-pg-txs", fmtInt(tableRows(p.stores.explorerTables, "transactions")));
    setText("v-pg-blocks", fmtInt(tableRows(p.stores.explorerTables, "blocks")));
    setText("v-api-rpm", fmtRate(p.api.requestsPerMin));
    setText("v-api-avg", fmtMs(p.api.avgLatencyMs));
    setVal("v-api-err", fmtInt(p.api.totalErrors), (p.api.errorsPerMin || 0) > 0 ? "warn" : "");
    setText("v-web-rpm", fmtRate(p.web.trafficPerMin));
    setVal("v-web-pressure", p.web.pressure || "—",
      p.web.pressure === "critical" ? "alert" : p.web.pressure === "high" ? "warn" : "");

    if (selected) renderPanel(selected);
  }

  /* ------------------------------ detail panel ------------------------------ */

  function row(label, value, t) {
    return '<div class="prow"><span>' + esc(label) + '</span><b class="' + (t || "") + '">' + esc(value) + "</b></div>";
  }
  function sec(title, inner) {
    return '<div class="psec"><h3>' + esc(title) + "</h3>" + inner + "</div>";
  }
  function note(text) { return '<p class="pnote">' + esc(text) + "</p>"; }
  function alertsHtml(id) {
    var st = payload.nodes[id];
    if (!st || !st.alerts.length) return "";
    var items = "";
    st.alerts.forEach(function (a) {
      items += '<li class="' + esc(a.level) + '">' + esc(a.message || a.level) + "</li>";
    });
    return sec("Alerts", '<ul class="palerts">' + items + "</ul>");
  }
  function opsTable(ops) {
    if (!ops.length) return note("No per-op stats.");
    var rows = "";
    ops.slice().sort(function (a, b) { return b.count - a.count; }).forEach(function (o) {
      rows += "<tr><td>" + esc(o.label) + '</td><td class="num">' + fmtInt(o.count) +
        '</td><td class="num' + (o.errors > 0 ? " warn" : "") + '">' + fmtInt(o.errors) +
        '</td><td class="num">' + fmtMs(o.avgMs) + "</td></tr>";
    });
    return '<table class="ptable"><thead><tr><th>op</th><th class="num">calls</th><th class="num">err</th><th class="num">avg</th></tr></thead><tbody>' + rows + "</tbody></table>";
  }
  function taskBar(t) {
    var pct = t.progressPercent;
    var pctText = pct != null && isFinite(pct) ? pct.toFixed(1) + "%" : t.status;
    var bar = "";
    if (pct != null && isFinite(pct)) {
      var w = Math.max(0, Math.min(100, Number(pct) || 0));
      bar = '<div class="ptrack"><div class="pfill ' + esc(t.status) + '" style="width:' + w + '%"></div></div>';
    }
    var eta = t.etaSec != null ? "eta " + fmtDur(t.etaSec) : "";
    return '<div class="ptask"><div class="pt-head"><span>' + esc(t.label) + "</span><b" +
      (t.status === "failed" ? ' class="alert"' : "") + ">" + esc(pctText) +
      '</b></div>' + bar + '<div class="pt-foot"><span>' + esc(t.detail || t.status) +
      "</span><span>" + esc(eta) + "</span></div></div>";
  }
  function countRows(tables) {
    if (!tables.length) return note("No counts reported.");
    var html = "";
    tables.forEach(function (t) { html += row(t.table, fmtInt(t.rows)); });
    return html;
  }
  function rosterFor(role) {
    var list = (payload && payload.roster) || [];
    for (var i = 0; i < list.length; i++) if (list[i].role === role) return list[i];
    // Dev single-process mode reports as "all" and covers every role.
    for (var j = 0; j < list.length; j++) if (list[j].role === "all") return list[j];
    return null;
  }
  function rosterSecs(role) {
    var r = rosterFor(role);
    if (!r) return sec("Process", note("No roster report from this role yet."));
    var rows =
      row("Box", r.box + (r.stale ? " · STALE" : ""), r.stale ? "warn" : "") +
      row("Host", r.host) +
      row("PID", fmtInt(r.pid)) +
      row("Node", r.nodeVersion) +
      row("Booted", fmtAgo(r.startedAt)) +
      row("Last report", fmtAgo(r.updatedAt), r.stale ? "warn" : "");
    var chips = "";
    (r.jobs || []).forEach(function (j) { chips += '<span class="rchip">' + esc(j) + "</span>"; });
    var jobs = chips ? '<div class="pjobs">' + chips + "</div>" : note("No jobs reported.");
    return sec("Process · " + r.box, rows) +
      sec("Jobs on this process" + (r.jobs ? " · " + r.jobs.length : ""), jobs);
  }
  function failoverSec(p) {
    var src = p.sources || {};
    if (!src.fallbackConfigured && !(src.roles && src.roles.length)) {
      return sec("Failover breaker", note("No fallback endpoint configured — the breaker is inert."));
    }
    var rows =
      row("Fallback", src.fallbackConfigured ? "configured · armed" : "not configured") +
      row("Mode", src.fallbackActive
        ? (src.fullFallback ? "FAILOVER — all roles" : "FAILOVER — mixed")
        : "primary", src.fallbackActive ? "alert" : "");
    (src.roles || []).forEach(function (r) {
      rows += row("· " + r.role, r.mode + (r.stale ? " · stale" : ""),
        r.mode === "fallback" && !r.stale ? "alert" : "");
    });
    rows +=
      row("Trips (lifetime)", fmtInt(src.tripsTotal)) +
      row("Last failover", fmtAgo(src.lastFailoverAt)) +
      row("Last recovery", fmtAgo(src.lastRecoveryAt));
    if (src.lastFailoverReason) rows += note("Last trip: " + src.lastFailoverReason);
    return sec("Failover breaker", rows);
  }

  // One state with the server's sentence printed verbatim and its numbers under it.
  function chainItem(label, word, sentence, numbers, t) {
    return '<div class="pchain"><div class="pc-head"><span>' + esc(label) + '</span><b class="' + (t || '') + '">' +
      esc(word) + '</b></div><p class="pnote">' + esc(sentence) + '</p>' +
      (numbers ? '<div class="pc-nums">' + esc(numbers) + '</div>' : '') + '</div>';
  }
  function sourceFor(c, role) {
    var list = c.sources || [];
    for (var i = 0; i < list.length; i++) if (list[i] && list[i].role === role) return list[i];
    // Dev single-process mode reports as "all" and covers every role.
    for (var j = 0; j < list.length; j++) if (list[j] && list[j].role === 'all') return list[j];
    return null;
  }
  function sourceItem(label, s) {
    var st = s.state || 'unknown';
    return chainItem(label, SOURCE_WORDS[st] || st, s.text, null, sourceStateTone(st));
  }
  /**
   * The four chain sentences — node, this role's pipeline, its history owed,
   * its source — for the ingest panels; the node and every source for the
   * archive panel. The lines for a missing state are owner-ruling default copy.
   */
  function chainSecs(p, role) {
    var c = chainOf(p);
    if (!c) return sec('Chain state', note('Chain state not in this snapshot (older build).'));
    var n = c.node;
    var html = chainItem('Node', n.word || n.state || 'unknown', n.sentence, n.numbers, nodeStateTone(n.state));
    if (role === 'archive') {
      (c.sources || []).forEach(function (s) {
        if (s) html += sourceItem('Source · ' + (s.role || '—'), s);
      });
      return sec('Chain state', html);
    }
    var pipes = c.pipelines || {};
    var gaps = c.gaps || {};
    var pipe = role === 'indexer' ? pipes.dex : pipes.explorer;
    var ledger = role === 'indexer' ? gaps.dex : gaps.explorer;
    var tail = role === 'indexer' ? 'DEX tail' : 'Explorer tail';
    html += pipe
      ? chainItem(tail, pipe.word || pipe.state || 'unknown', pipe.sentence, pipe.numbers, pipeStateTone(pipe.state))
      : chainItem(tail, 'unknown', 'This snapshot carries no ' + tail + ' state.', null, '');
    html += ledger
      ? chainItem('History owed', LEDGER_WORDS[ledger.state] || ledger.state || 'unknown', ledger.sentence, ledger.numbers,
          ledgerStateTone(ledger.state))
      : chainItem('History owed', 'unknown', 'This snapshot carries no gap ledger for this role.', null, '');
    var s = sourceFor(c, role);
    html += s ? sourceItem('Source', s) : chainItem('Source', 'unknown', 'No breaker record from this role.', null, '');
    return sec('Chain state', html);
  }

  var PANEL = {
    rpc: function (p) {
      var r = p.rpc;
      var src = p.sources || {};
      var selfPrimary = p.provider === "self-hosted-node";
      var state = !selfPrimary
        ? "serving — configured primary"
        : src.fallbackActive
          ? (src.fullFallback ? "serving — full failover" : "serving — partial failover")
          : src.fallbackConfigured ? "armed · on retainer" : "not configured";
      return sec("Endpoint",
          row("Role", selfPrimary ? "fallback (hosted)" : "primary (hosted)") +
          row("State", state, selfPrimary && src.fallbackActive ? "alert" : "") +
          row("Monthly cap", r.monthlyCapped ? "capped" : "uncapped") +
          row("Budget used", fmtPct(r.budgetUsedActualPercent), tone(r.budgetUsedActualPercent, 80, 100)) +
          row("Projected 30d", fmtPct(r.projected30dPercent))) +
        failoverSec(p) +
        sec("Calls",
          row("Calls / min", fmtRate(r.callsPerMin)) +
          row("Avg latency", fmtMs(r.avgMs)) +
          row("Total calls", fmtInt(r.totalCalls)) +
          row("Errors / min", fmtRate(r.errorsPerMin), (r.errorsPerMin || 0) > 0 ? "warn" : "") +
          row("Errors since start", fmtInt(r.totalErrors)) +
          row("429s / min", fmtRate(r.rateLimitHitsPerMin), (r.rateLimitHitsPerMin || 0) > 0 ? "warn" : "") +
          row("429s since start", fmtInt(r.rateLimitHits))) +
        sec("Per operation", opsTable(r.byOp)) +
        alertsHtml("rpc");
    },
    archive: function (p) {
      var src = p.sources || {};
      var selfPrimary = p.provider === "self-hosted-node";
      var state = !selfPrimary
        ? "standing by — not the configured primary"
        : src.fullFallback
          ? "offline — all roles failed over to the hosted fallback"
          : src.mixed
            ? "degraded — some roles failed over"
            : "serving — primary feed for indexer + explorer";
      var archiveServing = selfPrimary && !src.fullFallback;
      return sec("Status",
          row("Role", selfPrimary ? "primary (self-hosted)" : "standby (self-hosted)") +
          row("State", state, src.fullFallback ? "alert" : src.mixed ? "warn" : "") +
          row('Calls / min', archiveServing ? fmtRate(p.rpc.callsPerMin) : '—') +
          row('Avg latency', archiveServing ? fmtMs(p.rpc.avgMs) : '—') +
          note("Self-hosted Nitro archive node, reached over a private tunnel. " +
            "The backend's RPC config decides the primary; the failover breaker " +
            "swings roles onto the hosted fallback if this node stops answering.")) +
        (selfPrimary ? chainSecs(p, 'archive') : '') +
        failoverSec(p) +
        alertsHtml("archive");
    },
    indexer: function (p) {
      var ix = p.indexer;
      var th = (p.thresholds || {}).indexer;
      var tasks = "";
      if (!ix.backfillTasks.length) {
        tasks = note("No campaigns reported.");
      } else {
        ix.backfillTasks.forEach(function (t) { tasks += taskBar(t); });
      }
      var c = chainOf(p);
      var slot = lagSlot(c && c.pipelines ? c.pipelines.dex : null, ix.blocksBehind, th, 'behind');
      return chainSecs(p, 'indexer') +
        sec("Live tail",
          row("Chain head", fmtInt(ix.chainHead)) +
          row("Processed", fmtInt(ix.lastProcessedBlock)) +
          row(slot.label === 'vs node' ? 'Vs node head' : 'Blocks behind', slot.value, slot.tone) +
          row("Blocks / min", fmtRate(ix.blocksPerMin)) +
          row("Swaps / min", fmtRate(ix.swapsPerMin)) +
          (th ? note("Skip-ahead valve self-heals lag; degraded past " +
            fmtInt(th.warnBlocks) + " behind, critical past " + fmtInt(th.alertBlocks) + ".") : "")) +
        sec("Resources",
          row("Uptime", fmtDur(ix.uptimeSec)) +
          row("CPU", fmtPct(ix.cpuPercent)) +
          row("Memory (RSS)", fmtBytes(ix.rssBytes))) +
        rosterSecs("indexer") +
        sec("Backfill campaigns" + (ix.backfillActive != null ? " · " + ix.backfillActive + " active" : ""), tasks) +
        alertsHtml("indexer");
    },
    explorer: function (p) {
      var ex = p.explorer;
      var th = (p.thresholds || {}).explorer;
      var off = !ex.enabled && !ex.coreIndexerEnabled
        ? note("Explorer role is switched off in this deployment.")
        : "";
      var c = chainOf(p);
      var slot = lagSlot(c && c.pipelines ? c.pipelines.explorer : null, ex.lag, th, 'lag');
      return off +
        chainSecs(p, 'explorer') +
        sec("Core indexer",
          row("Chain head", fmtInt(ex.chainHead)) +
          row("Indexed", fmtInt(ex.indexedBlock)) +
          row(slot.label === 'vs node' ? 'Vs node head' : 'Lag', slot.value, slot.tone) +
          row("Blocks / min", fmtRate(ex.blocksPerMin)) +
          (th ? note("Post-fast-forward operating band is healthy; degraded past " +
            fmtInt(th.warnBlocks) + " behind, critical past " + fmtInt(th.alertBlocks) + ".") : "")) +
        sec("Holdings",
          row("Blocks", fmtInt(ex.counts.blocks)) +
          row("Transactions", fmtInt(ex.counts.transactions)) +
          row("Token transfers", fmtInt(ex.counts.tokenTransfers)) +
          row("Relationships", fmtInt(ex.counts.relationships))) +
        sec("Workers",
          row("Receipts missing", fmtInt(ex.receiptsMissing), (ex.receiptsMissing || 0) > 0 ? "warn" : "") +
          row("Receipts enriched", fmtPct(ex.receiptsEnrichedPercent)) +
          row("Relationships behind", fmtInt(ex.relationshipsBehind)) +
          row("History backfill", fmtPct(ex.historyProgressPercent)) +
          row("Address queue", fmtInt(ex.addressQueueLength))) +
        rosterSecs("explorer") +
        alertsHtml("explorer");
    },
    postgres: function (p) {
      return sec("Backends",
          row("DEX tables", p.stores.dexBackend || "—") +
          row("Explorer tables", p.stores.explorerBackend || "—")) +
        sec("DEX tables", countRows(p.stores.dexTables)) +
        sec("Explorer tables", countRows(p.stores.explorerTables)) +
        sec("SQLite rollback file",
          row("On disk", fmtBytes(p.stores.sqliteBytes)) +
          note("Postgres owns both datasets; the SQLite file remains only as " +
            "the documented rollback path and gets no live writes."));
    },
    redis: function () {
      return sec("Role",
          note("Shared cache and rate-limit buckets for the web tier, plus the Redis-backed social stores (profiles, chat). No telemetry is collected from Redis itself — health shows up indirectly as web-tier pressure."));
    },
    api: function (p) {
      var a = p.api;
      return sec("Service",
          row("Requests / min", fmtRate(a.requestsPerMin)) +
          row("Avg latency", fmtMs(a.avgLatencyMs)) +
          row("Total requests", fmtInt(a.totalRequests)) +
          row("5xx / min", fmtRate(a.errorsPerMin), (a.errorsPerMin || 0) > 0 ? "warn" : "") +
          row("5xx since start", fmtInt(a.totalErrors))) +
        sec("Serving",
          row("Tokens", fmtInt(a.tokens)) +
          row("Pairs", fmtInt(a.pairs)) +
          row("Swaps", fmtInt(a.swaps)) +
          row("Native USD", fmtUsd(a.nativeUsd))) +
        rosterSecs("api") +
        alertsHtml("api");
    },
    web: function (p) {
      var w = p.web;
      var presence = w.connected ? "" : note("No traffic events ingested yet — the web app has not reported in.");
      return sec("Traffic",
          row("Requests / min", fmtRate(w.trafficPerMin)) +
          row("Error rate", fmtPct(w.errorRatePercent), w.errorRatePercent != null && w.errorRatePercent > 5 ? "warn" : "") +
          row("Pressure", w.pressure || "—", w.pressure === "critical" ? "alert" : w.pressure === "high" ? "warn" : "") +
          row("Unique IPs / min", fmtInt(w.uniqueIpsPerMin))) +
        sec("Swap widget",
          row("Attempts / min", fmtRate(w.swapAttemptsPerMin)) +
          row("Success rate", fmtPct(w.swapSuccessRatePercent))) +
        sec("Role",
          note("Next.js app (:3000) — BFF routes over the REST API, SSR pages, and the JSON/Redis social stores (profiles, chat, DMs, friends).")) +
        presence +
        alertsHtml("web");
    },
    browser: function () {
      return sec("Role",
          note("The audience. Everything left of here is what it takes to paint one chart."));
    }
  };

  function renderPanel(id) {
    setText("pTitle", NODE_TITLES[id] || id);
    var ps = $("pStatus");
    var st = payload ? payload.nodes[id] : null;
    ps.textContent = st ? st.statusText : "waiting for snapshot…";
    ps.className = "pstatus" + (st ? " " + st.status : "");
    $("pBody").innerHTML = payload ? PANEL[id](payload) : "";
  }

  function select(id) {
    if (selected) {
      var prev = nodeEl(selected);
      if (prev) prev.classList.remove("sel");
    }
    selected = id;
    var el = nodeEl(id);
    if (el) el.classList.add("sel");
    renderPanel(id);
    $("panel").classList.add("open");
  }

  function closePanel() {
    if (selected) {
      var el = nodeEl(selected);
      if (el) el.classList.remove("sel");
    }
    selected = null;
    $("panel").classList.remove("open");
  }

  /* --------------------------------- events --------------------------------- */

  document.querySelectorAll(".node").forEach(function (el) {
    var id = el.getAttribute("data-node");
    el.addEventListener("click", function (ev) { ev.stopPropagation(); select(id); });
    el.addEventListener("keydown", function (ev) {
      if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); select(id); }
    });
  });
  document.addEventListener("click", function (ev) {
    if (!selected) return;
    var t = ev.target;
    if (t && t.closest && (t.closest("#panel") || t.closest(".node"))) return;
    closePanel();
  });
  document.addEventListener("keydown", function (ev) { if (ev.key === "Escape") closePanel(); });
  $("pClose").addEventListener("click", closePanel);

  /* --------------------------------- polling -------------------------------- */

  function renderMeta() {
    var s;
    if (lastAt == null) {
      s = failed ? "snapshot unreachable · retrying" : "connecting…";
    } else {
      var age = Math.max(0, Math.round((Date.now() - lastAt) / 1000));
      s = "updated " + age + "s ago" + (failed ? " · retrying" : "");
    }
    setText("updMeta", s);
  }

  function tick() {
    if (document.hidden) return;
    fetch("/warroom.json", { cache: "no-store" })
      .then(function (r) {
        if (!r.ok) throw new Error(String(r.status));
        return r.json();
      })
      .then(function (p) { failed = false; lastAt = Date.now(); apply(p); renderMeta(); })
      .catch(function () { failed = true; renderMeta(); });
  }

  document.addEventListener("visibilitychange", function () { if (!document.hidden) tick(); });
  tick();
  setInterval(tick, 5000);
  setInterval(renderMeta, 1000);
})();
</script>
</body>
</html>`;

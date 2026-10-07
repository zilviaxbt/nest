/**
 * Pro-level operations dashboard for the Nest analytics backend.
 *
 * Self-contained HTML/CSS/JS — no build step, no npm deps. Polls
 * `metrics.json` every 3s and renders time-series charts, health scoring,
 * pipeline status, capacity guidance, and traffic breakdowns.
 */
export const DASHBOARD_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Nest Ops — Analytics Backend</title>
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
    --cyan: #22d3ee;
    --pink: #f472b6;
    --sidebar: 220px;
    --radius: 14px;
    --shadow: 0 8px 32px rgba(0,0,0,.35);
    --mono: "JetBrains Mono", ui-monospace, monospace;
    --sans: "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  }
  * { box-sizing: border-box; }
  html { scroll-behavior: smooth; }
  body {
    margin: 0; background: var(--bg); color: var(--text);
    font: 13px/1.55 var(--sans);
  }
  .layout { display: flex; min-height: 100vh; }
  .sidebar {
    width: var(--sidebar); flex-shrink: 0; background: var(--bg2);
    border-right: 1px solid var(--border); padding: 20px 0;
    position: sticky; top: 0; height: 100vh; display: flex; flex-direction: column;
  }
  .brand { padding: 0 20px 20px; border-bottom: 1px solid var(--border); margin-bottom: 12px; }
  .brand .logo {
    display: flex; align-items: center; gap: 10px; font-weight: 700; font-size: 15px;
  }
  .brand .mark {
    width: 32px; height: 32px; border-radius: 10px;
    background: linear-gradient(135deg, var(--accent), #a855f7);
    display: grid; place-items: center; font-size: 14px; font-weight: 800;
  }
  .brand .tag { color: var(--muted); font-size: 11px; margin-top: 4px; }
  .nav a {
    display: flex; align-items: center; gap: 10px; padding: 10px 20px;
    color: var(--muted); text-decoration: none; font-size: 13px; font-weight: 500;
    border-left: 2px solid transparent; transition: .15s;
  }
  .nav a:hover { color: var(--text); background: rgba(255,255,255,.03); }
  .nav a.active { color: var(--text); border-left-color: var(--accent); background: rgba(99,102,241,.08); }
  .nav .icon { width: 16px; text-align: center; opacity: .7; }
  .sidebar-foot {
    margin-top: auto; padding: 16px 20px; border-top: 1px solid var(--border);
    color: var(--dim); font-size: 11px; line-height: 1.5;
  }
  #opsTokenChip { margin-bottom: 10px; }
  #opsTokenChip .pill { cursor: pointer; }
  #opsTokenChip .lock { color: var(--dim); font-size: 11px; margin-top: 6px; line-height: 1.4; }
  .main { flex: 1; min-width: 0; }
  .topbar {
    display: flex; align-items: center; justify-content: space-between; gap: 16px;
    padding: 16px 28px; border-bottom: 1px solid var(--border); background: rgba(15,20,28,.85);
    backdrop-filter: blur(12px); position: sticky; top: 0; z-index: 10;
  }
  .topbar h1 { margin: 0; font-size: 18px; font-weight: 700; letter-spacing: -.02em; }
  .topbar .meta { color: var(--muted); font-size: 12px; margin-top: 2px; font-family: var(--mono); }
  .live {
    display: flex; align-items: center; gap: 10px; font-size: 12px; color: var(--muted);
    background: var(--surface); border: 1px solid var(--border); border-radius: 999px; padding: 6px 14px;
  }
  .live .pulse {
    width: 8px; height: 8px; border-radius: 50%; background: var(--muted);
  }
  .live.ok .pulse { background: var(--good); box-shadow: 0 0 0 3px rgba(16,185,129,.2); animation: pulse 2s infinite; }
  .live.bad .pulse { background: var(--bad); box-shadow: 0 0 0 3px rgba(239,68,68,.2); }
  @keyframes pulse { 0%,100%{opacity:1} 50%{opacity:.5} }
  .content { padding: 24px 28px 48px; max-width: 1440px; }
  section { margin-bottom: 36px; scroll-margin-top: 80px; }
  .section-head {
    display: flex; align-items: baseline; justify-content: space-between; gap: 12px;
    margin-bottom: 16px;
  }
  .section-head h2 {
    margin: 0; font-size: 11px; font-weight: 700; letter-spacing: .1em;
    text-transform: uppercase; color: var(--muted);
  }
  .section-head .hint { color: var(--dim); font-size: 12px; }
  .hero {
    display: grid; grid-template-columns: auto 1fr; gap: 24px; align-items: center;
    background: linear-gradient(135deg, var(--surface) 0%, var(--surface2) 100%);
    border: 1px solid var(--border); border-radius: var(--radius); padding: 24px 28px;
    box-shadow: var(--shadow); margin-bottom: 20px;
  }
  .score-ring { position: relative; width: 96px; height: 96px; }
  .score-ring svg { transform: rotate(-90deg); }
  .score-ring .num {
    position: absolute; inset: 0; display: grid; place-items: center;
    font: 700 22px/1 var(--mono);
  }
  .score-ring .lbl {
    position: absolute; bottom: -4px; left: 50%; transform: translateX(-50%);
    font-size: 10px; color: var(--muted); text-transform: uppercase; letter-spacing: .08em;
  }
  .hero-main h2 { margin: 0 0 8px; font-size: 22px; font-weight: 700; letter-spacing: -.02em; }
  .hero-main .sub { color: var(--muted); font-size: 13px; margin-bottom: 14px; }
  .pills { display: flex; flex-wrap: wrap; gap: 8px; }
  .pill {
    display: inline-flex; align-items: center; gap: 6px; padding: 5px 12px;
    border-radius: 999px; font-size: 12px; font-weight: 600; border: 1px solid var(--border);
    background: var(--surface3);
  }
  .pill .dot { width: 6px; height: 6px; border-radius: 50%; }
  .pill.good { border-color: rgba(16,185,129,.3); color: var(--good2); }
  .pill.good .dot { background: var(--good); }
  .pill.warn { border-color: rgba(245,158,11,.3); color: var(--warn); }
  .pill.warn .dot { background: var(--warn); }
  .pill.bad { border-color: rgba(239,68,68,.3); color: #fca5a5; }
  .pill.bad .dot { background: var(--bad); }
  .pill.info { border-color: rgba(99,102,241,.3); color: var(--accent2); }
  .pill.info .dot { background: var(--accent); }
  .alerts { display: flex; flex-direction: column; gap: 8px; margin-bottom: 20px; }
  .alert {
    display: flex; align-items: flex-start; gap: 12px; padding: 12px 16px;
    border-radius: 10px; border: 1px solid var(--border); background: var(--surface);
    font-size: 13px;
  }
  .alert .badge {
    font: 600 10px/1 var(--mono); text-transform: uppercase; letter-spacing: .06em;
    padding: 4px 8px; border-radius: 6px; flex-shrink: 0;
  }
  .alert.info .badge { background: rgba(99,102,241,.15); color: var(--accent2); }
  .alert.warn .badge { background: rgba(245,158,11,.15); color: var(--warn); }
  .alert.critical .badge { background: rgba(239,68,68,.15); color: #fca5a5; }
  .alert .msg { flex: 1; }
  .alert .comp { color: var(--muted); font-family: var(--mono); font-size: 11px; }
  .grid { display: grid; gap: 16px; }
  .g2 { grid-template-columns: repeat(2, 1fr); }
  .g3 { grid-template-columns: repeat(3, 1fr); }
  .g4 { grid-template-columns: repeat(4, 1fr); }
  .g5 { grid-template-columns: repeat(5, 1fr); }
  .g-auto { grid-template-columns: repeat(auto-fill, minmax(200px, 1fr)); }
  @media (max-width: 1100px) { .g5,.g4,.g3 { grid-template-columns: repeat(2,1fr); } .g2 { grid-template-columns: 1fr; } }
  @media (max-width: 700px) {
    .sidebar { display: none; } .content { padding: 16px; }
    .hero { grid-template-columns: 1fr; text-align: center; }
    .pills { justify-content: center; }
    .g5,.g4,.g3,.g-auto { grid-template-columns: 1fr; }
  }
  .card {
    background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius);
    padding: 18px 20px; position: relative; overflow: hidden;
  }
  .card.wide { grid-column: 1 / -1; }
  .card .lbl { color: var(--muted); font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: .06em; margin-bottom: 8px; }
  .card .val { font: 600 28px/1.1 var(--mono); letter-spacing: -.02em; }
  .card .val.sm { font-size: 20px; }
  .card .unit { font: 500 14px var(--sans); color: var(--muted); margin-left: 4px; }
  .card .foot { color: var(--dim); font-size: 12px; margin-top: 8px; }
  .card .delta { font: 500 11px var(--mono); margin-top: 6px; }
  .card .delta.up { color: var(--good2); }
  .card .delta.down { color: var(--bad); }
  .chart-wrap { margin-top: 14px; }
  .chart-wrap canvas { display: block; width: 100%; height: 100px; }
  .chart-wrap.short canvas { height: 72px; }
  .chart-wrap.tall canvas { height: 140px; }
  .chart-sub-lbl {
    font-size: 10px; font-weight: 600; text-transform: uppercase; letter-spacing: .06em;
    color: var(--muted); margin-top: 12px;
  }
  .chart-note {
    font-size: 11px; color: var(--dim); line-height: 1.55; margin: 6px 0 8px;
  }
  .resource-now {
    display: flex; flex-wrap: wrap; gap: 14px 20px; margin: 8px 0 2px;
    font-family: var(--mono); font-size: 12px;
  }
  .resource-now .item { color: var(--muted); }
  .resource-now .item strong { color: var(--text); font-weight: 600; }
  .resource-now .item.ram strong { color: #22d3ee; }
  .chart-legend { display: flex; flex-wrap: wrap; gap: 14px; margin-top: 10px; font-size: 11px; color: var(--muted); }
  .chart-legend span::before {
    content: ""; display: inline-block; width: 10px; height: 3px; border-radius: 2px;
    margin-right: 6px; vertical-align: middle;
  }
  .progress { margin-top: 12px; }
  .progress .track {
    height: 10px; border-radius: 999px; background: var(--surface3); overflow: hidden;
    border: 1px solid var(--border); position: relative;
  }
  .progress .fill {
    height: 100%; border-radius: 999px; transition: width .5s ease;
    background: linear-gradient(90deg, var(--accent), var(--cyan));
  }
  .progress .fill.good { background: linear-gradient(90deg, var(--good), var(--good2)); }
  .progress .fill.warn { background: linear-gradient(90deg, var(--warn), #fbbf24); }
  .progress .labels,
  .progress-block .labels {
    display: flex; justify-content: space-between; margin-top: 6px;
    font: 500 11px var(--mono); color: var(--dim);
  }
  .pipeline-viz {
    display: grid; grid-template-columns: 1fr auto 1fr auto 1fr; gap: 8px; align-items: center;
    margin-top: 16px; font: 500 12px var(--mono);
  }
  .pipeline-viz .node {
    background: var(--surface3); border: 1px solid var(--border); border-radius: 10px;
    padding: 12px; text-align: center;
  }
  .pipeline-viz .node strong { display: block; font-size: 15px; color: var(--text); margin-top: 4px; }
  .pipeline-viz .arrow { color: var(--dim); font-size: 18px; }
  table.data {
    width: 100%; border-collapse: collapse; font-size: 12px;
  }
  table.data th {
    text-align: left; padding: 10px 14px; color: var(--muted); font-size: 10px;
    font-weight: 700; text-transform: uppercase; letter-spacing: .08em;
    border-bottom: 1px solid var(--border); background: var(--surface2);
  }
  table.data th.num, table.data td.num { text-align: right; }
  table.data td {
    padding: 11px 14px; border-bottom: 1px solid var(--border);
    font-family: var(--mono); font-size: 12px;
  }
  table.data tr:last-child td { border-bottom: none; }
  table.data tr:hover td { background: rgba(255,255,255,.02); }
  .err-bar { display: inline-block; height: 4px; border-radius: 2px; background: var(--bad); vertical-align: middle; margin-left: 8px; }
  .swap-feed { margin-top: 12px; max-height: 420px; overflow-y: auto; }
  .swap-feed .empty { color: var(--dim); font-size: 12px; padding: 8px 0; }
  .feed-row {
    display: grid; grid-template-columns: 62px 92px 1fr auto; gap: 12px; align-items: baseline;
    padding: 8px 10px; border-bottom: 1px solid var(--border); font-family: var(--mono); font-size: 12px;
  }
  .feed-row:last-child { border-bottom: none; }
  .feed-row:hover { background: rgba(255,255,255,.02); }
  .feed-row .time { color: var(--dim); font-size: 11px; }
  .feed-row .tag {
    font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: .04em;
    padding: 2px 7px; border-radius: 5px; text-align: center; white-space: nowrap;
  }
  .feed-row .tag.success { background: rgba(16,185,129,.15); color: var(--good2); }
  .feed-row .tag.failure { background: rgba(239,68,68,.15); color: #fca5a5; }
  .feed-row .tag.rate_limited { background: rgba(245,158,11,.15); color: var(--warn); }
  .feed-row .tag.attempt { background: rgba(99,102,241,.15); color: var(--accent2); }
  .feed-row .tag.upstream_call { background: rgba(34,211,238,.14); color: #67e8f9; }
  .feed-row .tag.hit { background: rgba(34,211,238,.12); color: var(--cyan); }
  .feed-row .tag.error { background: rgba(239,68,68,.15); color: #fca5a5; }
  .feed-row .tag.blocked { background: rgba(239,68,68,.22); color: #f87171; }
  .pressure-pill {
    display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px; border-radius: 999px;
    font: 700 11px var(--mono); text-transform: uppercase; letter-spacing: .06em;
  }
  .pressure-pill.normal { background: rgba(16,185,129,.15); color: var(--good2); }
  .pressure-pill.elevated { background: rgba(245,158,11,.15); color: var(--warn); }
  .pressure-pill.high { background: rgba(249,115,22,.18); color: #fb923c; }
  .pressure-pill.critical { background: rgba(239,68,68,.2); color: #fca5a5; }
  .feed-row .desc { color: var(--text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .feed-row .desc .muted { color: var(--muted); }
  .feed-row .meta { color: var(--dim); font-size: 11px; text-align: right; white-space: nowrap; }
  .swap-empty {
    padding: 20px; text-align: center; color: var(--muted); font-size: 13px;
    border: 1px dashed var(--border); border-radius: 12px; background: var(--surface2);
  }
  .kv { display: grid; grid-template-columns: 1fr 1fr; gap: 8px 20px; font-size: 12px; }
  .kv dt { color: var(--muted); }
  .kv dd { margin: 0; font-family: var(--mono); text-align: right; }
  .capacity {
    background: linear-gradient(135deg, rgba(99,102,241,.08), rgba(34,211,238,.05));
    border-color: rgba(99,102,241,.25);
  }
  .capacity .rec { display: flex; gap: 20px; flex-wrap: wrap; margin-top: 12px; }
  .capacity .rec-item { flex: 1; min-width: 120px; }
  .capacity .rec-item .n { font: 700 24px/1 var(--mono); color: var(--accent2); }
  .capacity .rec-item .t { color: var(--muted); font-size: 11px; margin-top: 4px; text-transform: uppercase; letter-spacing: .06em; }
  .capacity ul { margin: 14px 0 0; padding-left: 18px; color: var(--muted); font-size: 12px; }
  .capacity li { margin-bottom: 6px; }
  .data-tile {
    display: flex; flex-direction: column; gap: 4px; padding: 16px;
    background: var(--surface2); border: 1px solid var(--border); border-radius: 12px;
  }
  .data-tile .n { font: 600 22px/1 var(--mono); }
  .data-tile .t { color: var(--muted); font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: .05em; }
  .bf-group { margin-bottom: 20px; }
  .bf-group-title {
    font-size: 10px; font-weight: 700; letter-spacing: .1em; text-transform: uppercase;
    color: var(--dim); margin-bottom: 10px;
  }
  .bf-task {
    padding: 14px 16px; border: 1px solid var(--border); border-radius: 12px;
    background: var(--surface2); margin-bottom: 10px;
  }
  .bf-task:last-child { margin-bottom: 0; }
  .bf-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; margin-bottom: 8px; }
  .bf-head .name { font-weight: 600; font-size: 13px; }
  .bf-head .desc { color: var(--dim); font-size: 11px; margin-top: 2px; }
  .bf-foot { color: var(--dim); font-size: 11px; font-family: var(--mono); margin-top: 8px; }
  .progress-row { display: flex; align-items: center; gap: 10px; margin-top: 8px; }
  .progress-row .progress { flex: 1; margin-top: 0; }
  .bf-pct {
    font: 600 12px var(--mono); color: var(--muted);
    min-width: 44px; text-align: right; flex-shrink: 0;
  }
  .bf-pct-col {
    display: flex; flex-direction: column; align-items: flex-end;
    min-width: 72px; flex-shrink: 0;
  }
  .bf-pct-col .bf-pct { min-width: 0; }
  .bf-eta {
    font: 500 10px var(--mono); color: var(--dim); margin-top: 3px;
    white-space: nowrap;
  }
  .bf-pct.good { color: var(--good2); }
  .bf-pct.warn { color: var(--warn); }
  .bf-pct.dim { color: var(--dim); }
  .progress.indeterminate .fill {
    width: 35% !important;
    animation: indeterminate 1.4s ease-in-out infinite;
  }
  @keyframes indeterminate {
    0% { transform: translateX(-100%); }
    100% { transform: translateX(320%); }
  }
  .receipt-control {
    display: flex; align-items: center; justify-content: space-between; gap: 20px;
    background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius);
    padding: 16px 20px; margin-bottom: 16px;
  }
  .receipt-control.off { border-color: rgba(245,158,11,.35); background: linear-gradient(135deg, rgba(245,158,11,.06), var(--surface)); }
  .receipt-control .rc-title { font-weight: 600; font-size: 13px; }
  .receipt-control .rc-sub { color: var(--muted); font-size: 12px; margin-top: 4px; max-width: 640px; }
  .storage-line { color: var(--muted); font-size: 12px; margin: -6px 0 16px; padding: 0 4px; }
  .storage-line.warn { color: var(--warn); }
  .storage-line.bad { color: var(--bad); }
  .switch { position: relative; display: inline-block; width: 48px; height: 28px; flex-shrink: 0; }
  .switch input { opacity: 0; width: 0; height: 0; }
  .switch .slider {
    position: absolute; cursor: pointer; inset: 0; background: var(--surface3);
    border: 1px solid var(--border2); border-radius: 999px; transition: .2s;
  }
  .switch .slider:before {
    content: ""; position: absolute; height: 18px; width: 18px; left: 4px; top: 4px;
    background: var(--muted); border-radius: 50%; transition: .2s;
  }
  .switch input:checked + .slider { background: rgba(16,185,129,.25); border-color: rgba(16,185,129,.55); }
  .switch input:checked + .slider:before { transform: translateX(20px); background: var(--good2); }
  .switch input:disabled + .slider { opacity: .5; cursor: progress; }
  .nav .nav-group {
    padding: 16px 20px 6px; font: 700 10px/1 var(--mono); letter-spacing: .12em;
    text-transform: uppercase; color: var(--dim);
  }
  .role-strip { display: flex; flex-wrap: wrap; gap: 10px; }
  .role-card {
    flex: 1; min-width: 160px; display: flex; align-items: center; gap: 12px;
    background: var(--surface2); border: 1px solid var(--border); border-radius: 12px; padding: 12px 14px;
  }
  .role-card .rc-dot { width: 10px; height: 10px; border-radius: 50%; flex-shrink: 0; background: var(--dim); }
  .role-card.live .rc-dot { background: var(--good); box-shadow: 0 0 0 3px rgba(16,185,129,.18); }
  .role-card.stale .rc-dot { background: var(--bad); box-shadow: 0 0 0 3px rgba(239,68,68,.15); }
  .role-card .rc-name { font-weight: 600; font-size: 13px; text-transform: capitalize; }
  .role-card .rc-meta { color: var(--muted); font: 500 11px var(--mono); margin-top: 2px; }
  .role-card .rc-state { margin-left: auto; font: 600 10px var(--mono); text-transform: uppercase; letter-spacing: .05em; }
  .role-card.live .rc-state { color: var(--good2); }
  .role-card.stale .rc-state { color: #fca5a5; }
  .role-card .rc-box {
    display: inline-block; margin-left: 6px; padding: 1px 7px; border-radius: 5px;
    border: 1px solid var(--border); font: 600 10px var(--mono); color: var(--accent2);
    text-transform: none; letter-spacing: .02em; vertical-align: 1px;
  }
  .rc-jobs { margin-top: 8px; display: flex; flex-wrap: wrap; gap: 5px; }
  .rc-jobs .rc-job {
    font: 500 10px var(--mono); padding: 2px 7px; border-radius: 5px;
    border: 1px solid var(--border); color: var(--muted); white-space: nowrap;
  }
  .role-block { flex: 1; min-width: 240px; }
  .role-block .role-card { border-radius: 12px 12px 0 0; }
  .role-block .rc-jobswrap {
    border: 1px solid var(--border); border-top: 0; border-radius: 0 0 12px 12px;
    background: var(--surface); padding: 10px 14px;
  }
  .role-block .rc-jobshead { font: 600 10px var(--mono); color: var(--dim); text-transform: uppercase; letter-spacing: .08em; margin-bottom: 6px; }
  .waterline { margin: 16px 0 4px; }
  .waterline .wl-head { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; margin-bottom: 7px; }
  .waterline .wl-title { font-weight: 600; font-size: 13px; }
  .waterline .wl-title .tagm {
    font: 600 10px var(--mono); text-transform: uppercase; letter-spacing: .06em;
    color: var(--dim); margin-left: 8px;
  }
  .waterline .wl-status { font: 500 11px var(--mono); color: var(--muted); white-space: nowrap; }
  .waterline .track {
    height: 10px; border-radius: 999px; background: var(--surface3);
    border: 1px solid var(--border); overflow: hidden;
  }
  .waterline .fill { height: 100%; border-radius: 999px; transition: width .5s ease; background: linear-gradient(90deg, var(--accent), var(--cyan)); }
  .waterline .fill.good { background: linear-gradient(90deg, var(--good), var(--good2)); }
  .waterline .fill.warn { background: linear-gradient(90deg, var(--warn), #fbbf24); }
  .waterline .fill.idle { background: var(--border2); }
  .waterline .wl-ends {
    display: flex; justify-content: space-between; margin-top: 6px;
    font: 500 11px var(--mono); color: var(--dim);
  }
  .waterline .wl-ends b { color: var(--muted); font-weight: 600; }
  .badge-tag {
    display: inline-flex; align-items: center; gap: 6px; padding: 3px 9px; border-radius: 6px;
    font: 600 11px var(--mono); text-transform: uppercase; letter-spacing: .05em;
    background: var(--surface3); border: 1px solid var(--border); color: var(--muted);
  }
  .badge-tag.pg { color: var(--cyan); border-color: rgba(34,211,238,.35); }
  .badge-tag.sqlite { color: var(--accent2); border-color: rgba(99,102,241,.35); }
  .addr-queue { margin-top: 10px; }
  .addr-row {
    display: grid; grid-template-columns: 1fr auto auto; gap: 12px; align-items: center;
    padding: 8px 4px; border-bottom: 1px solid var(--border); font-family: var(--mono); font-size: 12px;
  }
  .addr-row:last-child { border-bottom: none; }
  .addr-row .addr { color: var(--text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .addr-row .prog { color: var(--dim); font-size: 11px; }
  .addr-row .st { font-size: 10px; font-weight: 700; text-transform: uppercase; padding: 2px 7px; border-radius: 5px; text-align: center; }
  .addr-row .st.complete { background: rgba(16,185,129,.15); color: var(--good2); }
  .addr-row .st.running { background: rgba(245,158,11,.15); color: var(--warn); }
  .addr-row .st.pending { background: rgba(99,102,241,.15); color: var(--accent2); }
  .addr-row .st.failed { background: rgba(239,68,68,.15); color: #fca5a5; }
  .addr-row .st.idle { background: var(--surface3); color: var(--dim); }
  .section-group-head {
    font: 700 10px var(--mono); letter-spacing: .14em; text-transform: uppercase;
    color: var(--dim); margin: 4px 0 -8px; padding-top: 8px;
  }
  .ops-row { border-top: 1px solid var(--border); padding-top: 12px; margin-top: 12px; }
  .ops-row-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
  .ops-row-head .name { font-weight: 600; font-size: 13px; }
  .ops-field { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-top: 8px; }
  .ops-field .ops-lbl { color: var(--muted); font-size: 12px; min-width: 64px; }
  .ops-input {
    flex: 1; min-width: 160px; background: var(--bg2); border: 1px solid var(--border2); border-radius: 6px;
    color: var(--text); padding: 6px 10px; font: 12px var(--mono);
  }
  .ops-input.sm { flex: 0 0 90px; min-width: 0; }
  .ops-input:disabled { opacity: .5; cursor: not-allowed; }
  .ops-check { display: inline-flex; align-items: center; gap: 6px; color: var(--muted); font-size: 12px; cursor: pointer; }
  .ops-check input { accent-color: var(--accent); }
  .ops-btn {
    background: var(--accent); border: 1px solid var(--accent); border-radius: 6px; color: var(--text);
    padding: 7px 12px; font: 600 13px var(--sans); cursor: pointer;
  }
  .ops-btn.ghost { background: transparent; border-color: var(--border2); color: var(--muted); font-weight: 500; }
  .ops-btn.danger { background: transparent; border-color: var(--bad); color: var(--bad); }
  .ops-btn:disabled { opacity: .5; cursor: not-allowed; }
  .ops-actions {
    display: flex; gap: 8px; align-items: center; flex-wrap: wrap;
    border-top: 1px solid var(--border); padding-top: 14px; margin-top: 14px;
  }
  .ops-dirty { color: var(--warn); font-size: 12px; }
  .ops-hint { color: var(--dim); font-size: 12px; line-height: 1.5; margin-top: 8px; }
  .ops-lock { color: var(--warn); font-size: 12px; line-height: 1.5; margin-top: 4px; }
  .ops-err { color: var(--bad); font-size: 12px; margin-top: 6px; }
  .ops-err:empty, .ops-msg:empty { display: none; }
  .ops-msg { color: var(--muted); font-size: 12px; margin-top: 10px; word-break: break-word; }
  .ops-msg.good { color: var(--good2); }
  .ops-msg.bad { color: var(--bad); }
  .pill.cyan { border-color: rgba(34,211,238,.3); color: var(--cyan); }
  .pill.cyan .dot { background: var(--cyan); }
  .pill.dim { color: var(--dim); }
  .pill.dim .dot { background: var(--dim); }
  .chain-strip { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 16px; }
  .chain-strip > .hint { grid-column: 1 / -1; color: var(--dim); font-size: 12px; }
  .chain-card .state-line { display: flex; flex-wrap: wrap; align-items: baseline; gap: 6px 10px; }
  .chain-card .state-line .pill { flex-shrink: 0; }
  .chain-card .sentence { flex: 1 1 180px; min-width: 0; font-size: 13px; color: var(--text); }
  .chain-card .nums { margin-top: 6px; font: 500 11px/1.5 var(--mono); color: var(--dim); overflow-wrap: anywhere; }
  .chain-card .gate { margin-top: 12px; padding-top: 10px; border-top: 1px solid var(--border); }
  .chain-row + .chain-row { margin-top: 12px; padding-top: 12px; border-top: 1px solid var(--border); }
  .chain-row .row-lbl {
    margin-bottom: 6px; font: 600 10px var(--mono); color: var(--muted);
    text-transform: uppercase; letter-spacing: .08em;
  }
  .timeline { position: relative; height: 64px; margin-top: 4px; }
  .timeline .tl-bar {
    position: absolute; left: 0; right: 0; top: 22px; height: 20px; overflow: hidden;
    border-radius: 4px; background: var(--surface3); border: 1px solid var(--border);
  }
  .timeline .tl-band { position: absolute; top: 0; bottom: 0; }
  .timeline .tl-band.good { background: var(--good); opacity: .35; }
  .timeline .tl-band.warn { background: var(--warn); opacity: .3; }
  .timeline .tl-band-lbl {
    position: absolute; top: 22px; height: 20px; line-height: 20px; text-align: center;
    font: 500 10px var(--mono); color: var(--text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  }
  .timeline .tl-mark { position: absolute; top: 18px; height: 28px; width: 2px; margin-left: -1px; }
  .timeline .tl-lead { position: absolute; width: 1px; height: 6px; background: var(--border2); }
  .timeline .tl-lead.above { top: 14px; }
  .timeline .tl-lead.below { top: 44px; }
  .timeline .tl-lbl {
    position: absolute; font: 500 10px/14px var(--mono); white-space: nowrap; transform: translateX(-50%);
    color: var(--dim);
  }
  .timeline .tl-lbl.above { top: 0; }
  .timeline .tl-lbl.below { top: 50px; }
  .timeline .tl-empty { padding-top: 22px; color: var(--dim); font-size: 12px; }
  .tl-foot { margin-top: 6px; font: 500 11px var(--mono); color: var(--dim); }
  .chain-windows { display: flex; flex-direction: column; gap: 8px; margin-top: 16px; }
  .chain-window {
    display: flex; flex-wrap: wrap; align-items: baseline; gap: 6px 10px; padding: 10px 14px;
    border: 1px solid var(--border); border-radius: 10px; background: var(--surface); font-size: 12px; color: var(--muted);
  }
</style>
</head>
<body>
<div class="layout">
  <aside class="sidebar">
    <div class="brand">
      <div class="logo"><div class="mark">N</div><div>Nest Ops</div></div>
      <div class="tag">Analytics backend monitor</div>
    </div>
    <nav class="nav">
      <a href="#fleet" class="active"><span class="icon">◉</span> Fleet</a>
      <!-- Owner-ruling default: the nav glyph (the design names only the label). -->
      <a href="#chain"><span class="icon">▥</span> Chain &amp; catch-up</a>
      <a href="#rpcUsage"><span class="icon">◈</span> RPC budget</a>
      <!-- Owner-ruling default (O1, 2026-09-30): group "Alerting", link "Ops pages". -->
      <div class="nav-group">Alerting</div>
      <a href="#opsNotify"><span class="icon">⚑</span> Ops pages</a>
      <div class="nav-group">Explorer</div>
      <a href="#explorer"><span class="icon">⛓</span> Explorer pipeline</a>
      <a href="#workers"><span class="icon">⚒</span> Explorer workers</a>
      <div class="nav-group">DEX &amp; product</div>
      <a href="#pipeline"><span class="icon">▤</span> DEX pipeline</a>
      <a href="#swaps"><span class="icon">⇄</span> Swap widget</a>
      <a href="#traffic"><span class="icon">↔</span> Traffic</a>
      <a href="#treasury"><span class="icon">🏦</span> Treasury</a>
      <div class="nav-group">Tools</div>
      <a href="/warroom"><span class="icon">⌖</span> War Room</a>
      <a href="/db"><span class="icon">⌕</span> DB lookup</a>
      <div class="nav-group">Storage &amp; host</div>
      <a href="#data"><span class="icon">▦</span> Data &amp; storage</a>
      <a href="#infra"><span class="icon">⚙</span> Host &amp; runtime</a>
      <a href="#peaks"><span class="icon">▲</span> Peaks &amp; spikes</a>
      <a href="#capacity"><span class="icon">▣</span> Capacity</a>
    </nav>
    <div class="sidebar-foot">
      <!-- Ops token chip: set/unset for this tab; click to enter or clear. Sidebar
           footer placement is the owner-ruling default (O3, 2026-09-30). -->
      <div id="opsTokenChip" title="x-nest-ops-token for this tab — click to set or clear"></div>
      Private ops dashboard<br />
      WG-private · 3s refresh · two-box fleet
    </div>
  </aside>

  <div class="main">
    <header class="topbar">
      <div>
        <h1>Operations Center</h1>
        <div class="meta" id="hostMeta">—</div>
      </div>
      <div class="live" id="live"><span class="pulse"></span><span id="liveText">connecting…</span></div>
    </header>

    <div class="content">
      <div id="alerts" class="alerts"></div>

      <section id="fleet">
        <div class="hero" id="hero"></div>
        <div class="section-head" style="margin-top:20px">
          <h2>Fleet — who runs where</h2>
          <span class="hint" id="fleetHint">roles report box · host · jobs to shared meta</span>
        </div>
        <div class="role-strip" id="roleStrip"></div>
        <div class="grid g2" style="margin-top:20px">
          <div class="card wide">
            <div class="lbl">Throughput <span id="chartRangeHint" style="color:var(--dim);font-weight:400"></span></div>
            <div class="chart-wrap tall"><canvas id="chartThroughput"></canvas></div>
            <div class="chart-legend" id="legendThroughput"></div>
          </div>
          <div class="card">
            <div class="lbl">Process resources <span style="color:var(--dim);font-weight:400">(this process — indexer + monitor)</span></div>
            <div class="resource-now" id="resourceNow"></div>
            <div class="chart-sub-lbl">CPU &amp; RAM</div>
            <div class="chart-wrap"><canvas id="chartCpuRam"></canvas></div>
            <div class="chart-legend" id="legendCpuRam"></div>
            <div class="chart-sub-lbl">Event loop latency</div>
            <div class="chart-note" id="loopNote"></div>
            <div class="chart-wrap short"><canvas id="chartLoop"></canvas></div>
            <div class="chart-legend" id="legendLoop"></div>
          </div>
        </div>
        <div class="grid g5" style="margin-top:16px" id="kpiRow"></div>
      </section>

      <section id="chain">
        <div class="section-head">
          <h2>Chain &amp; catch-up</h2>
          <span class="hint" id="chainHint">node · pipelines · history owed · sources</span>
        </div>
        <div class="chain-strip" id="chainStrip"></div>
        <div class="card wide" style="margin-top:16px" id="chainTimelineCard">
          <div class="lbl">Block axis <span id="chainTimelineSpan" style="color:var(--dim);font-weight:400;text-transform:none;letter-spacing:0"></span></div>
          <div class="timeline" id="chainTimeline"></div>
          <div class="tl-foot" id="chainTimelineFoot"></div>
        </div>
        <div class="grid g3" style="margin-top:16px" id="chainKpis"></div>
        <div class="chain-windows" id="chainWindows" style="display:none"></div>
      </section>

      <section id="rpcUsage">
        <div class="section-head">
          <h2>RPC budget</h2>
          <span class="hint">Self-tracked upstream usage vs monthly provider cap</span>
        </div>
        <div class="card wide" id="rpcBudgetCard">
          <div class="lbl">Upstream RPC usage <span style="color:var(--dim);font-weight:400">(self-tracked · indexing calls across all processes)</span></div>
          <div class="grid g4" id="rpcUsageStats" style="margin-top:10px"></div>
          <div id="rpcUsageActualBar"></div>
          <div id="rpcUsageProjBar"></div>
          <div class="pills" id="rpcUsageRoles" style="margin-top:14px"></div>
          <div id="rpcUsageCtl" style="margin-top:16px;display:flex;gap:8px;align-items:center;flex-wrap:wrap;border-top:1px solid rgba(255,255,255,.06);padding-top:14px">
            <span class="lbl" style="margin:0">Align to provider count:</span>
            <input id="rpcUsageInput" type="number" min="0" placeholder="e.g. 210000"
              style="background:var(--bg2);border:1px solid rgba(255,255,255,.12);border-radius:6px;color:var(--text);padding:6px 10px;font:13px var(--mono);width:140px" />
            <button id="rpcUsageSet" style="background:var(--accent);border:0;border-radius:6px;color:#fff;padding:7px 12px;font-size:13px;font-weight:600;cursor:pointer">Set current total</button>
            <button id="rpcUsageReset" style="background:transparent;border:1px solid rgba(255,255,255,.15);border-radius:6px;color:var(--dim);padding:7px 12px;font-size:13px;cursor:pointer">Reset period</button>
            <span id="rpcUsageMsg" class="foot" style="margin:0"></span>
          </div>
        </div>
      </section>

      <!-- Owner-ruling default (O1, 2026-09-30): placement between RPC budget and
           the Explorer group, cards "Status" and "Configure", hint copy. -->
      <div class="section-group-head">Alerting</div>

      <section id="opsNotify">
        <div class="section-head">
          <h2>Ops pages</h2>
          <span class="hint" id="opsNotifyHint">Critical-only pages to Discord and Telegram</span>
        </div>
        <div class="grid g2">
          <div class="card" id="opsNotifyStatus"><div class="lbl">Status</div><div class="swap-empty">Waiting for /controls.json…</div></div>
          <div class="card" id="opsNotifyConfigure">
            <div class="lbl">Configure</div>
            <div id="opsNotifyFields"></div>
            <div id="opsNotifyActions"></div>
          </div>
        </div>
      </section>

      <div class="section-group-head">Explorer &amp; Nest Maps</div>

      <section id="explorer">
        <div class="section-head">
          <h2>Explorer pipeline</h2>
          <span class="hint" id="explorerHint">Normalized block/tx/transfer ingestion (CoreIndexer)</span>
        </div>
        <div id="explorerBody"></div>
      </section>

      <section id="workers">
        <div class="section-head">
          <h2>Explorer workers</h2>
          <span class="hint" id="workersHint">Receipt enrichment · relationships · address backfill</span>
        </div>
        <div id="receiptControl" class="receipt-control" style="display:none"></div>
        <!-- Owner ruling O9: the explorer-prune switch sits beside the receipt switch. -->
        <div id="pruneControl" class="receipt-control" style="display:none"></div>
        <!-- Explorer Plan A (design §7): the partition manager's one status line, below the prune switch. Proposed copy. -->
        <div id="storageLine" class="storage-line" style="display:none"></div>
        <div id="workersBody"></div>
      </section>

      <div class="section-group-head">DEX &amp; product</div>

      <section id="pipeline">
        <div class="section-head"><h2>DEX pipeline</h2><span class="hint" id="pipelineHint"></span></div>
        <div class="card" id="syncCard"></div>
        <div class="card" style="margin-top:16px" id="backfillJobsCard">
          <div class="lbl">Backfill &amp; catch-up jobs <span style="color:var(--dim);font-weight:400">(DEX log ingestion + aggregates)</span></div>
          <div class="foot" style="margin-top:0;margin-bottom:14px" id="backfillSummary"></div>
          <div id="backfillGroups"></div>
        </div>
        <div class="grid g4" style="margin-top:16px" id="ingestionRow"></div>
      </section>

      <section id="swaps">
        <div class="section-head">
          <h2>Swap widget</h2>
          <span class="hint" id="swapHint">Live user swaps via Uniswap</span>
        </div>
        <div class="grid g4" id="swapKpiRow"></div>
        <div class="card wide" style="margin-top:16px" id="uniswapBudgetCard">
          <div class="lbl">Uniswap API budget <span id="uniswapBudgetHint" style="color:var(--dim);font-weight:400"></span></div>
          <div class="grid g4" id="uniswapBudgetKpiRow" style="margin-top:10px"></div>
          <div id="uniswapBudgetBars"></div>
          <div class="chart-wrap" style="margin-top:14px"><canvas id="chartUniswapRps"></canvas></div>
          <div class="chart-legend" id="legendUniswapRps"></div>
        </div>
        <div class="grid g2" style="margin-top:16px">
          <div class="card wide">
            <div class="lbl">Swap throughput <span id="swapChartHint" style="color:var(--dim);font-weight:400"></span></div>
            <div class="chart-wrap tall"><canvas id="chartSwapOps"></canvas></div>
            <div class="chart-legend" id="legendSwapOps"></div>
          </div>
          <div class="card">
            <div class="lbl">Errors by code</div>
            <table class="data" id="swapCodeTable"><thead><tr>
              <th>Error code</th><th class="num">Count</th>
            </tr></thead><tbody></tbody></table>
          </div>
          <div class="card">
            <div class="lbl">By Nest route</div>
            <table class="data" id="swapRouteTable"><thead><tr>
              <th>Route</th><th class="num">Reqs</th><th class="num">Err</th><th class="num">Avg</th>
            </tr></thead><tbody></tbody></table>
          </div>
          <div class="card">
            <div class="lbl">Uniswap paths</div>
            <table class="data" id="uniswapPathTable"><thead><tr>
              <th>Path</th><th class="num">Calls</th><th class="num">Err</th><th class="num">Avg</th>
            </tr></thead><tbody></tbody></table>
          </div>
        </div>
        <div class="grid g2" style="margin-top:16px">
          <div class="card wide">
            <div class="lbl">Live swap feed <span id="swapFeedHint" style="color:var(--dim);font-weight:400"></span></div>
            <div id="swapFeed" class="swap-feed"></div>
          </div>
          <div class="card wide">
            <div class="lbl">Uniswap API live log <span id="uniswapFeedHint" style="color:var(--dim);font-weight:400"></span></div>
            <div id="uniswapFeed" class="swap-feed"></div>
          </div>
        </div>
      </section>

      <section id="traffic">
        <div class="section-head">
          <h2>Traffic</h2>
          <span class="hint" id="trafficHint">Realtime site &amp; API load</span>
        </div>
        <div class="grid g4" id="trafficKpiRow"></div>
        <div class="grid g2" style="margin-top:16px">
          <div class="card wide">
            <div class="lbl">Request pressure <span id="trafficChartHint" style="color:var(--dim);font-weight:400"></span></div>
            <div class="chart-wrap tall"><canvas id="chartTraffic"></canvas></div>
            <div class="chart-legend" id="legendTraffic"></div>
          </div>
          <div class="card">
            <div class="lbl">Top client origins <span style="color:var(--dim);font-weight:400">(truncated IP)</span></div>
            <table class="data" id="trafficIpTable"><thead><tr>
              <th>Origin</th><th class="num">Reqs</th><th class="num">Share</th>
            </tr></thead><tbody></tbody></table>
          </div>
          <div class="card">
            <div class="lbl">Hot paths</div>
            <table class="data" id="trafficPathTable"><thead><tr>
              <th>Path</th><th class="num">Reqs</th><th class="num">Err</th><th class="num">Avg</th>
            </tr></thead><tbody></tbody></table>
          </div>
        </div>
        <div class="grid g2" style="margin-top:16px">
          <div class="card">
            <div class="lbl">Nest API routes <span style="color:var(--dim);font-weight:400">(dependency)</span></div>
            <table class="data" id="apiTable"><thead><tr>
              <th>Route</th><th class="num">Req</th><th class="num">Err</th><th class="num">Avg</th>
            </tr></thead><tbody></tbody></table>
          </div>
          <div class="card">
            <div class="lbl">RPC operations <span style="color:var(--dim);font-weight:400">(upstream)</span></div>
            <table class="data" id="rpcTable"><thead><tr>
              <th>Operation</th><th class="num">Calls</th><th class="num">Err</th><th class="num">Avg</th>
            </tr></thead><tbody></tbody></table>
          </div>
        </div>
        <div class="card wide" style="margin-top:16px">
          <div class="lbl">Live traffic feed <span id="trafficFeedHint" style="color:var(--dim);font-weight:400"></span></div>
          <div id="trafficFeed" class="swap-feed"></div>
        </div>
      </section>

      <section id="treasury">
        <div class="section-head">
          <h2>Treasury</h2>
          <span class="hint" id="treasuryHint">Treasury wallet holdings</span>
        </div>
        <div class="grid g4" id="treasuryKpiRow"></div>
        <div class="card wide" id="treasuryChartCard" style="margin-top:16px;display:none">
          <div class="lbl">Treasury value history <span id="treasuryChartHint" style="color:var(--dim);font-weight:400"></span></div>
          <div class="chart-wrap tall"><canvas id="chartTreasury"></canvas></div>
          <div class="chart-legend" id="legendTreasury"></div>
        </div>
        <div class="card wide" style="margin-top:16px">
          <table class="data" id="treasuryTable"><thead><tr>
            <th>Asset</th><th class="num">Balance</th><th class="num">Price (USD)</th><th class="num">Value (USD)</th>
          </tr></thead><tbody></tbody></table>
        </div>
      </section>

      <div class="section-group-head">Storage &amp; host</div>

      <section id="data">
        <div class="section-head">
          <h2>Data &amp; storage</h2>
          <span class="hint" id="dataHint"></span>
        </div>
        <div class="section-group-head" style="margin:0 0 12px">DEX analytics store</div>
        <div class="grid g-auto" id="dataGrid"></div>
        <div class="section-group-head" style="margin:20px 0 12px" id="explorerDataHead">Explorer normalized store</div>
        <div class="grid g-auto" id="explorerDataGrid"></div>
      </section>

      <section id="infra">
        <div class="section-head"><h2>Host &amp; runtime</h2><span class="hint" id="infraHint"></span></div>
        <div class="grid g3" id="infraRow"></div>
        <div class="card" style="margin-top:16px">
          <div class="lbl">Runtime configuration</div>
          <dl class="kv" id="configKv"></dl>
        </div>
      </section>

      <section id="peaks">
        <div class="section-head">
          <h2>Peaks &amp; spikes</h2>
          <span class="hint" id="peaksHint">Highest usage reached &amp; recent CPU bursts</span>
        </div>
        <div class="grid g3" id="peaksRow"></div>
        <div class="card wide" style="margin-top:16px">
          <div class="lbl">Recent CPU spikes <span style="color:var(--dim);font-weight:400">(episodes above the elevated threshold — what spins the fans)</span></div>
          <table class="data" id="spikeTable"><thead><tr>
            <th>When</th><th class="num">Duration</th><th class="num">Peak CPU</th>
            <th class="num">Peak RSS</th><th class="num">Host RAM</th>
            <th class="num">Loop p99</th><th class="num">vCPU</th>
          </tr></thead><tbody></tbody></table>
        </div>
      </section>

      <section id="capacity">
        <div class="section-head"><h2>Capacity planning</h2><span class="hint">Sizing guidance from live usage</span></div>
        <div class="card capacity" id="capacityCard"></div>
      </section>
    </div>
  </div>
</div>
<script>
(function () {
  var MAX = 720;
  var hist = {
    cpu: [], rss: [], rpc: [], api: [], swaps: [], liveBlocks: [], replayBlocks: [],
    loop: [], db: [],
    swapAttempts: [], swapFailures: [], swapRateLimited: [],
    uniswapRps: [], uniswapPeakRps: [],
    trafficReq: [], trafficErr: [], trafficUniqueIps: [],
    treasuryTotal: [], treasuryNative: [], treasuryNest: []
  };
  var prev = null;
  var historyMeta = null;

  function $(id) { return document.getElementById(id); }
  function el(tag, cls, html) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (html != null) e.innerHTML = html;
    return e;
  }
  function push(key, v) {
    var a = hist[key]; a.push(v); if (a.length > MAX) a.shift();
  }
  function isNum(v) { return typeof v === 'number' && isFinite(v); }
  function numOrNull(v) { return isNum(v) ? v : null; }
  function fmtBytes(n) {
    if (n == null || !isFinite(n)) return "—";
    var u = ["B","KB","MB","GB","TB"], i = 0;
    while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
    return (n < 10 && i > 0 ? n.toFixed(1) : Math.round(n)) + " " + u[i];
  }
  function fmtNum(n) {
    if (n == null || !isFinite(n)) return "—";
    if (n >= 1e9) return (n / 1e9).toFixed(2) + "B";
    if (n >= 1e6) return (n / 1e6).toFixed(2) + "M";
    if (n >= 1e4) return (n / 1e3).toFixed(1) + "k";
    return Math.round(n).toLocaleString();
  }
  function fmtUsd(n) {
    if (n == null) return "—";
    return "$" + n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  function fmtDur(s) {
    if (s == null || !isFinite(s)) return "—";
    s = Math.floor(s);
    if (s < 60) return s + "s";
    var m = Math.floor(s / 60); s %= 60;
    if (m < 60) return m + "m " + s + "s";
    var h = Math.floor(m / 60); m %= 60;
    if (h < 48) return h + "h " + m + "m";
    return Math.floor(h / 24) + "d " + (h % 24) + "h";
  }
  function fmtDurLong(s) {
    s = Math.floor(s || 0);
    var d = Math.floor(s / 86400); s %= 86400;
    var h = Math.floor(s / 3600); s %= 3600;
    var m = Math.floor(s / 60);
    if (d) return d + "d " + h + "h";
    if (h) return h + "h " + m + "m";
    return m + "m";
  }
  function fmtEta(sec) {
    if (sec == null || !isFinite(sec) || sec <= 0) return "";
    return "ETA " + fmtDur(sec);
  }
  function etaHtml(sec) {
    if (!sec) return '<span class="bf-eta"></span>';
    return '<span class="bf-eta">' + fmtEta(sec) + '</span>';
  }
  function pill(state, label) {
    return '<span class="pill ' + state + '"><span class="dot"></span>' + label + '</span>';
  }
  function esc(s) {
    if (s == null) return "";
    return String(s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  // Chain-state words (the server computes the state; these only name it).
  // Owner-ruling default copy: the node reads re-executing while it catches up.
  var PIPE_WORDS = {
    'live': 'live', 'waiting-on-node': 'waiting on node', 'catching-up': 'catching up',
    'parked-above-node': 'parked above node', 'stalled': 'stalled', 'off': 'off', 'unknown': 'unknown'
  };
  var NODE_WORDS = {
    'following': 'following', 'catching-up': 're-executing', 'frozen': 'frozen',
    'unreachable': 'unreachable', 'unknown': 'unknown'
  };
  function chainOf(m) { return m && m.chain && m.chain.node ? m.chain : null; }
  function pipeOf(m, id) {
    var c = chainOf(m);
    return c && c.pipelines && c.pipelines[id] ? c.pipelines[id] : null;
  }
  function pipeWord(p) {
    if (!p || !p.state) return 'unknown';
    return PIPE_WORDS[p.state] || String(p.state);
  }
  function pipeTone(p) {
    var s = p && p.state;
    if (s === 'live') return 'good';
    if (s === 'waiting-on-node') return 'info';
    if (s === 'catching-up' || s === 'parked-above-node') return 'warn';
    if (s === 'stalled') return 'bad';
    return '';
  }
  function nodeWord(n) {
    if (!n || !n.state) return 'unknown';
    return NODE_WORDS[n.state] || String(n.state);
  }
  function nodeTone(n) {
    var s = n && n.state;
    if (s === 'following') return 'good';
    if (s === 'catching-up') return 'warn';
    if (s === 'frozen' || s === 'unreachable') return 'bad';
    return '';
  }
  function fmtSignedNum(n) {
    if (n == null || !isFinite(n)) return '—';
    if (n === 0) return '0';
    return (n > 0 ? '+' : '-') + fmtNum(Math.abs(n));
  }
  function fmtClock(ts) {
    if (!ts) return "—";
    var d = new Date(ts);
    return d.toLocaleTimeString([], { hour12: false });
  }
  function fmtAgo(ts) {
    if (!ts) return "never";
    var s = Math.max(0, (Date.now() - ts) / 1000);
    if (s < 5) return "just now";
    if (s < 60) return Math.floor(s) + "s ago";
    if (s < 3600) return Math.floor(s / 60) + "m ago";
    return Math.floor(s / 3600) + "h ago";
  }
  function delta(cur, prev, suffix, lowerIsBetter) {
    if (prev == null || !isFinite(prev) || prev === 0) return "";
    var pct = ((cur - prev) / Math.abs(prev)) * 100;
    if (Math.abs(pct) < 1) return "";
    var cls = pct > 0 ? "up" : "down";
    if (lowerIsBetter) cls = pct > 0 ? "down" : "up";
    return '<div class="delta ' + cls + '">' + (pct > 0 ? "+" : "") + pct.toFixed(0) + "%" + (suffix || "") + '</div>';
  }

  /** Draw two series on independent left/right Y axes (e.g. CPU % vs RAM MB). */
  function drawSplitAxisChart(canvas, left, right, formatLeft, formatRight) {
    if (!canvas) return;
    var dpr = window.devicePixelRatio || 1;
    var w = canvas.clientWidth || 300;
    var h = canvas.clientHeight || 100;
    canvas.width = w * dpr; canvas.height = h * dpr;
    var ctx = canvas.getContext("2d");
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, h);

    var pad = { t: 8, r: 40, b: 18, l: 40 };
    var plotW = w - pad.l - pad.r;
    var plotH = h - pad.t - pad.b;

    if (left.data.length < 2 && right.data.length < 2) {
      ctx.fillStyle = "#4a5870";
      ctx.font = "12px Inter,sans-serif";
      ctx.fillText("Collecting data…", pad.l, h / 2);
      return;
    }

    function bounds(data, floor) {
      var vals = data.filter(function (v) { return isFinite(v); });
      if (!vals.length) return { min: 0, max: 1 };
      var mn = Math.min.apply(null, vals);
      var mx = Math.max.apply(null, vals);
      if (floor != null) mn = Math.min(mn, floor);
      if (mx === mn) mx = mn + 1;
      return { min: mn, max: mx };
    }

    var lb = bounds(left.data, 0);
    var rb = bounds(right.data, 0);

    ctx.strokeStyle = "#232d3f";
    ctx.lineWidth = 1;
    for (var g = 0; g <= 4; g++) {
      var gy = pad.t + (plotH * g / 4);
      ctx.beginPath(); ctx.moveTo(pad.l, gy); ctx.lineTo(w - pad.r, gy); ctx.stroke();
      var lval = lb.max - (lb.max - lb.min) * g / 4;
      var rval = rb.max - (rb.max - rb.min) * g / 4;
      ctx.fillStyle = left.color;
      ctx.font = "10px JetBrains Mono,monospace";
      ctx.textAlign = "right";
      ctx.fillText(formatLeft(lval), pad.l - 6, gy + 3);
      ctx.fillStyle = right.color;
      ctx.textAlign = "left";
      ctx.fillText(formatRight(rval), w - pad.r + 6, gy + 3);
    }

    function plotSeries(data, color, b, side) {
      if (data.length < 2) return;
      var grad = ctx.createLinearGradient(0, pad.t, 0, h - pad.b);
      grad.addColorStop(0, color + "33");
      grad.addColorStop(1, color + "00");
      ctx.beginPath();
      for (var i = 0; i < data.length; i++) {
        var x = pad.l + (i / (data.length - 1)) * plotW;
        var y = pad.t + plotH - ((data[i] - b.min) / (b.max - b.min)) * plotH;
        i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
      }
      ctx.lineTo(pad.l + plotW, pad.t + plotH);
      ctx.lineTo(pad.l, pad.t + plotH);
      ctx.closePath();
      ctx.fillStyle = grad;
      ctx.fill();
      ctx.beginPath();
      for (var j = 0; j < data.length; j++) {
        var x2 = pad.l + (j / (data.length - 1)) * plotW;
        var y2 = pad.t + plotH - ((data[j] - b.min) / (b.max - b.min)) * plotH;
        j === 0 ? ctx.moveTo(x2, y2) : ctx.lineTo(x2, y2);
      }
      ctx.strokeStyle = color;
      ctx.lineWidth = 2;
      ctx.lineJoin = "round";
      ctx.stroke();
    }

    plotSeries(left.data, left.color, lb, "left");
    plotSeries(right.data, right.color, rb, "right");
  }

  function drawChart(canvas, series, opts) {
    if (!canvas) return;
    var dpr = window.devicePixelRatio || 1;
    var w = canvas.clientWidth || 300;
    var h = canvas.clientHeight || 100;
    canvas.width = w * dpr; canvas.height = h * dpr;
    var ctx = canvas.getContext("2d");
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, h);

    var pad = { t: 8, r: 8, b: 18, l: 36 };
    var plotW = w - pad.l - pad.r;
    var plotH = h - pad.t - pad.b;

    var all = [];
    series.forEach(function (s) {
      s.data.forEach(function (v) { if (isNum(v)) all.push(v); });
    });
    if (all.length < 2) {
      ctx.fillStyle = "#4a5870";
      ctx.font = "12px Inter,sans-serif";
      ctx.fillText("Collecting data…", pad.l, h / 2);
      return;
    }
    var max = Math.max.apply(null, all);
    var min = Math.min.apply(null, all);
    if (max === min) { max = min + 1; }

    ctx.strokeStyle = "#232d3f";
    ctx.lineWidth = 1;
    for (var g = 0; g <= 4; g++) {
      var gy = pad.t + (plotH * g / 4);
      ctx.beginPath(); ctx.moveTo(pad.l, gy); ctx.lineTo(w - pad.r, gy); ctx.stroke();
      var val = max - (max - min) * g / 4;
      ctx.fillStyle = "#4a5870";
      ctx.font = "10px JetBrains Mono,monospace";
      ctx.textAlign = "right";
      ctx.fillText(fmtNum(val), pad.l - 6, gy + 3);
    }

    series.forEach(function (s) {
      if (s.data.length < 2) return;
      var last = s.data.length - 1;
      var grad = ctx.createLinearGradient(0, pad.t, 0, h - pad.b);
      grad.addColorStop(0, s.color + "44");
      grad.addColorStop(1, s.color + "00");
      // A null sample (a history row older than its column) breaks the line;
      // drawing it as 0 would invent a drop to zero.
      finiteRuns(s.data).forEach(function (run) {
        if (run.length < 2) return;
        var k, x, y;
        ctx.beginPath();
        for (k = 0; k < run.length; k++) {
          x = pad.l + (run[k] / last) * plotW;
          y = pad.t + plotH - ((s.data[run[k]] - min) / (max - min)) * plotH;
          k === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
        }
        ctx.lineTo(pad.l + (run[run.length - 1] / last) * plotW, pad.t + plotH);
        ctx.lineTo(pad.l + (run[0] / last) * plotW, pad.t + plotH);
        ctx.closePath();
        ctx.fillStyle = grad;
        ctx.fill();
        ctx.beginPath();
        for (k = 0; k < run.length; k++) {
          x = pad.l + (run[k] / last) * plotW;
          y = pad.t + plotH - ((s.data[run[k]] - min) / (max - min)) * plotH;
          k === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
        }
        ctx.strokeStyle = s.color;
        ctx.lineWidth = 2;
        ctx.lineJoin = "round";
        ctx.stroke();
      });
    });
  }

  function finiteRuns(data) {
    var runs = [], run = null;
    for (var i = 0; i < data.length; i++) {
      if (isNum(data[i])) {
        if (!run) { run = []; runs.push(run); }
        run.push(i);
      } else {
        run = null;
      }
    }
    return runs;
  }

  function scoreRing(score, status) {
    var color = status === "healthy" ? "#10b981" : status === "degraded" ? "#f59e0b" : "#ef4444";
    var r = 42, c = 2 * Math.PI * r;
    var offset = c - (score / 100) * c;
    return '<div class="score-ring">' +
      '<svg width="96" height="96" viewBox="0 0 96 96">' +
      '<circle cx="48" cy="48" r="' + r + '" fill="none" stroke="#232d3f" stroke-width="8"/>' +
      '<circle cx="48" cy="48" r="' + r + '" fill="none" stroke="' + color + '" stroke-width="8" ' +
      'stroke-dasharray="' + c + '" stroke-dashoffset="' + offset + '" stroke-linecap="round"/>' +
      '</svg><div class="num">' + score + '</div><div class="lbl">health</div></div>';
  }

  function renderAlerts(m) {
    var box = $("alerts"); box.innerHTML = "";
    if (!m.health.alerts.length) return;
    m.health.alerts.forEach(function (a) {
      var d = el("div", "alert " + a.level);
      d.innerHTML = '<span class="badge">' + a.level + '</span>' +
        '<div class="msg">' + a.message + '<div class="comp">' + a.component + '</div></div>';
      box.appendChild(d);
    });
  }

  function renderHero(m) {
    var h = m.health;
    var ix = m.indexer;
    var statusLabel = h.status === "healthy" ? "All systems operational" :
      h.status === "degraded" ? "Degraded performance" : "Attention required";
    var pills = [];
    var heroChain = chainOf(m);
    if (heroChain) {
      // Owner-ruling default: three state pills replace the single sync pill.
      pills.push(pill(nodeTone(heroChain.node), 'Node ' + esc(nodeWord(heroChain.node))));
      var heroDex = pipeOf(m, 'dex');
      if (heroDex) pills.push(pill(pipeTone(heroDex), 'DEX ' + esc(pipeWord(heroDex))));
      var heroEx = pipeOf(m, 'explorer');
      if (heroEx) pills.push(pill(pipeTone(heroEx), 'Explorer ' + esc(pipeWord(heroEx))));
    } else {
      pills.push(pill('', 'Chain state not in this snapshot'));
    }
    var rpcTrouble = (m.rpc.rateLimitHitsPerMin || 0) > 0 || (m.rpc.errorsPerMin || 0) > 0;
    pills.push(pill(rpcTrouble ? "warn" : "good",
      "RPC calls " + ((m.rpc.rateLimitHitsPerMin || 0) > 0 ? "rate-limited" : rpcTrouble ? "failing" : "healthy")));
    pills.push(pill((m.api.errorsPerMin || 0) > 0 ? "warn" : "good", "API " + ((m.api.errorsPerMin || 0) > 0 ? "errors" : "healthy")));
    if (m.trafficOps && m.trafficOps.connected) {
      var tp = m.trafficOps.pressure || "normal";
      pills.push(pill(
        tp === "critical" ? "bad" : tp === "high" || tp === "elevated" ? "warn" : "good",
        "Traffic " + tp + (m.trafficOps.rates ? " · " + Math.round(m.trafficOps.rates.requestsPerMin) + "/min" : "")
      ));
    }
    if (ix.backfillComplete === false) pills.push(pill("info", "Backfill active"));
    if (m.backfill && !m.backfill.allComplete) pills.push(pill("warn", m.backfill.activeCount + " jobs running"));
    $("hero").innerHTML = scoreRing(h.score, h.status) +
      '<div class="hero-main"><h2>' + statusLabel + '</h2>' +
      '<div class="sub">Robinhood Chain analytics indexer · chain ' + (ix.chainId || "?") +
      (m.market.nativeUsd ? " · ETH " + fmtUsd(m.market.nativeUsd) : "") + '</div>' +
      '<div class="pills">' + pills.join("") + '</div></div>';
  }

  // --- Chain & catch-up panel -------------------------------------------------
  // Every state, sentence and number is the server's (chainState.ts); the page
  // only lays them out. State to pill class follows the design's colour table:
  // the server's "info" tone (waiting on node, draining) is cyan here.
  var CHAIN_CLS = {
    node: { 'following': 'good', 'catching-up': 'warn', 'frozen': 'bad', 'unreachable': 'bad' },
    pipe: { 'live': 'good', 'waiting-on-node': 'cyan', 'catching-up': 'warn', 'parked-above-node': 'warn', 'stalled': 'bad' },
    ledger: { 'clear': 'good', 'draining': 'cyan', 'held': 'warn', 'idle': 'bad' },
    source: { 'primary': 'good', 'fallback': 'warn', 'reset-by-restart': 'warn' }
  };
  var LEDGER_WORDS = {
    'clear': 'clear', 'draining': 'draining', 'held': 'held', 'blocked-by-node': 'blocked by node',
    'idle': 'idle', 'unknown': 'unknown'
  };
  var SOURCE_WORDS = { 'primary': 'primary', 'fallback': 'FALLBACK', 'reset-by-restart': 'RESET BY RESTART', 'stale': 'stale' };
  var GATE_WORDS = { 'pass': 'pass', 'hold': 'hold', 'stood-down': 'stood down' };
  // Mirrors of chainState.ts thresholds; pageScripts.test.ts pins each to its source.
  var TL_MIN_SPAN = 100000;
  var CHAIN_STALE_SEC = 300;
  var CHAIN_CATCHUP_BLOCKS = 1000;
  // Axis labels are 10px mono: JetBrains Mono advances 6px a glyph, and the
  // estimate runs high so a fallback face cannot make two labels touch.
  var TL_CHAR_PX = 6.6;
  var TL_LABEL_GAP_PX = 12;
  // An axis not laid out yet (hidden section) is taken as phone-narrow, which can only over-merge.
  var TL_FALLBACK_PX = 340;

  function hasKey(o, k) { return Object.prototype.hasOwnProperty.call(o, k); }
  function chainCls(kind, state) {
    var t = CHAIN_CLS[kind];
    return t && typeof state === 'string' && hasKey(t, state) ? t[state] : 'dim';
  }
  function wordOf(table, state) {
    if (typeof state !== 'string' || !state) return 'unknown';
    return hasKey(table, state) ? table[state] : state;
  }
  function toneVar(cls) {
    return cls === 'good' || cls === 'warn' || cls === 'bad' || cls === 'cyan' ? 'var(--' + cls + ')' : 'var(--dim)';
  }
  function fmtBlk(n) { return isNum(n) ? Math.round(n).toLocaleString('en-US') : '—'; }
  function fmtSignedBlk(n) {
    if (!isNum(n)) return '—';
    var r = Math.round(n);
    return r > 0 ? '+' + fmtBlk(r) : r < 0 ? '-' + fmtBlk(-r) : '0';
  }
  function fmtRate(n) { return n >= 1 ? String(Math.round(n)) : n.toFixed(1); }
  function fmtUtcStamp(ms) {
    if (!isNum(ms)) return '—';
    var d = new Date(ms);
    if (isNaN(d.getTime())) return '—';
    return d.toISOString().slice(0, 16).replace('T', ' ') + 'Z';
  }
  /** HH:MMZ within a day of nowMs, the full stamp otherwise (the server sentences do the same). */
  function fmtUtcWhen(ms, nowMs) {
    var s = fmtUtcStamp(ms);
    return s !== '—' && Math.abs(nowMs - ms) < 86400000 ? s.slice(11) : s;
  }
  function pctCss(p) { return p.toFixed(2) + '%'; }

  function chainLine(cls, word, sentence) {
    return '<div class="state-line">' + pill(cls, esc(word)) +
      '<span class="sentence">' + esc(sentence) + '</span></div>';
  }
  function chainNums(text) { return text ? '<div class="nums">' + esc(text) + '</div>' : ''; }
  function chainRow(label, body) {
    return '<div class="chain-row">' + (label ? '<div class="row-lbl">' + esc(label) + '</div>' : '') + body + '</div>';
  }
  function chainCard(label, body) {
    return '<div class="card chain-card"><div class="lbl">' + esc(label) + '</div>' + body + '</div>';
  }

  function pipeNums(p) {
    var parts = [];
    if (isNum(p.watermark)) parts.push('wm ' + fmtBlk(p.watermark));
    if (isNum(p.vsNode)) parts.push('vs node ' + fmtSignedBlk(p.vsNode));
    if (isNum(p.vsTip)) parts.push('vs tip ' + fmtSignedBlk(p.vsTip));
    if (isNum(p.committedBlocksPerMin)) parts.push(fmtRate(p.committedBlocksPerMin) + ' blk/min');
    if (isNum(p.lastCommitAt) && p.lastCommitAt > 0) parts.push('last commit ' + fmtAgo(p.lastCommitAt));
    return parts.join(' · ');
  }
  function pipeRow(label, p, missing) {
    if (!p) return chainRow(label, chainLine('dim', 'n/a', missing));
    return chainRow(label,
      chainLine(chainCls('pipe', p.state), wordOf(PIPE_WORDS, p.state), p.sentence) + chainNums(pipeNums(p)));
  }
  function ledgerRow(label, g, missing) {
    if (!g) return chainRow(label, chainLine('dim', 'n/a', missing));
    return chainRow(label,
      chainLine(chainCls('ledger', g.state), wordOf(LEDGER_WORDS, g.state), g.sentence) + chainNums(g.numbers));
  }
  function gateLine(replay) {
    var g = replay && replay.gate;
    // Owner-ruling default copy.
    if (!g) return '<div class="nums gate">gate: the replayer does not report to this process</div>';
    var dex = 'DEX live ' + wordOf(GATE_WORDS, g.dex) +
      ' (lag ' + fmtBlk(g.dexLag) + '/' + fmtBlk(g.dexYield) + '/' + fmtBlk(g.dexResume) + ')';
    var ex = g.explorer == null ? 'explorer gate not wired'
      : 'explorer ' + wordOf(GATE_WORDS, g.explorer) +
        ' (lag ' + fmtBlk(g.explorerLag) + '/' + fmtBlk(g.explorerYield) + '/' + fmtBlk(g.explorerResume) + ')';
    return '<div class="nums gate">' + esc('gate: ' + dex + ' · ' + ex) + '</div>';
  }
  function sourceRows(src, nowMs) {
    var roles = src && Array.isArray(src.roles) ? src.roles : [];
    if (!roles.length) {
      // Owner-ruling default copy.
      return chainRow('', chainLine('dim', 'none', 'No breaker records: no fallback endpoint is configured, or no role has reported.'));
    }
    return roles.map(function (r) {
      if (!r) return '';
      var nums = [];
      if (isNum(r.since)) nums.push('since ' + fmtUtcWhen(r.since, nowMs));
      if (isNum(r.headLagBlocks)) nums.push('primary lagging ' + fmtBlk(r.headLagBlocks));
      if (isNum(r.probedAt)) nums.push('probed ' + fmtAgo(r.probedAt));
      return chainRow('',
        chainLine(chainCls('source', r.state), wordOf(SOURCE_WORDS, r.state), r.text) + chainNums(nums.join(' · ')));
    }).join('');
  }

  /** Client mirror of chainState.ts timelineDomain, plus whether the minimum span kicked in. */
  function tlDomain(tip, marks) {
    var vals = [];
    if (tip !== null) vals.push(tip);
    marks.forEach(function (k) { vals.push(k.block); });
    if (!vals.length) return null;
    var rawLo = Math.min.apply(null, vals);
    var rawHi = Math.max.apply(null, vals);
    var padBlocks = (rawHi - rawLo) * 0.01;
    var lo = rawLo - padBlocks;
    var hi = rawHi + padBlocks;
    var compact = false;
    if (hi - lo < TL_MIN_SPAN) {
      var anchor = tip !== null ? tip : rawHi;
      var half = Math.max(TL_MIN_SPAN / 2, anchor - rawLo, rawHi - anchor);
      lo = anchor - half;
      hi = anchor + half;
      compact = true;
    }
    return { lo: Math.max(0, Math.floor(lo)), hi: Math.ceil(hi), compact: compact };
  }
  function tlPct(block, dom) {
    return Math.max(0, Math.min(100, ((block - dom.lo) / (dom.hi - dom.lo)) * 100));
  }
  function tlBand(cls, from, to) {
    return '<div class="tl-band ' + cls + '" style="left:' + pctCss(from) + ';width:' + pctCss(Math.max(0, to - from)) + '"></div>';
  }
  function tlMarkText(k) { return k.label + ' ' + fmtNum(k.block); }
  /** A group's label as estimated on the axis: centred on its marks, kept inside the axis (px). */
  function tlLabelBox(items, widthPx) {
    var w = items.map(tlMarkText).join(' · ').length * TL_CHAR_PX;
    var want = ((items[0].pct + items[items.length - 1].pct) / 200) * widthPx;
    var centre = Math.max(w / 2, Math.min(widthPx - w / 2, want));
    return { centre: centre, left: centre - w / 2, right: centre + w / 2 };
  }
  /**
   * One label per run of marks whose labels would otherwise come within
   * TL_LABEL_GAP_PX of each other, each mark keeping its own leader and
   * colour. The test is in pixels because a label is 60-150px wide whatever
   * the axis width: a share of the width cannot separate the tip and a node
   * a few percent behind it on a desktop, nor most marks on a phone.
   */
  function tlLabels(marks, side, widthPx) {
    var list = marks.filter(function (k) { return k.side === side; });
    list.sort(function (a, b) { return a.pct - b.pct; });
    var groups = [];
    list.forEach(function (k) {
      groups.push([k]);
      // A merged label is wider, so it can reach the group before it in turn.
      while (groups.length > 1) {
        var a = groups[groups.length - 2];
        var b = groups[groups.length - 1];
        if (tlLabelBox(b, widthPx).left >= tlLabelBox(a, widthPx).right + TL_LABEL_GAP_PX) break;
        groups.splice(groups.length - 2, 2, a.concat(b));
      }
    });
    return groups.map(function (items) {
      var leads = items.map(function (k) {
        return '<div class="tl-lead ' + side + '" style="left:' + pctCss(k.pct) + '"></div>';
      }).join('');
      var text = items.map(function (k) {
        return '<span style="color:' + k.color + '">' + esc(tlMarkText(k)) + '</span>';
      }).join(' · ');
      var at = (tlLabelBox(items, widthPx).centre / widthPx) * 100;
      return leads + '<div class="tl-lbl ' + side + '" style="left:' + pctCss(at) + '">' + text + '</div>';
    }).join('');
  }

  function renderChainTimeline(c) {
    var box = $('chainTimeline');
    var span = $('chainTimelineSpan');
    var foot = $('chainTimelineFoot');
    var n = c.node;
    var pipes = c.pipelines || {};
    var gd = c.gaps && c.gaps.dex ? c.gaps.dex : null;
    var H = numOrNull(n.executedHead);
    var T = numOrNull(n.consensusTip);
    var owed = gd && isNum(gd.pendingBlocks) && gd.pendingBlocks > 0 ? numOrNull(gd.oldestPendingFrom) : null;
    var marks = [];
    function mark(label, block, color, side) {
      if (isNum(block)) marks.push({ label: label, block: block, color: color, side: side, pct: 0 });
    }
    mark('tip', T, 'var(--accent)', 'above');
    mark('node', H, toneVar(chainCls('node', n.state)), 'above');
    if (pipes.dex) mark('DEX', pipes.dex.watermark, toneVar(chainCls('pipe', pipes.dex.state)), 'below');
    if (pipes.explorer) mark('EXP', pipes.explorer.watermark, toneVar(chainCls('pipe', pipes.explorer.state)), 'below');
    mark('oldest owed', owed, 'var(--dim)', 'below');

    var notes = [];
    if (gd && isNum(gd.parkedRanges) && gd.parkedRanges > 0) {
      // Owner-ruling default copy: the ledger aggregate carries no bounds for
      // parked ranges, so they are named beside the axis rather than drawn on it.
      notes.push('◂ ' + fmtBlk(gd.parkedRanges) + ' parked · ' + fmtNum(gd.parkedBlocks) + ' blocks (off scale)');
    }
    var dom = tlDomain(T, marks);
    if (!dom) {
      box.innerHTML = '<div class="tl-empty">No block references in this snapshot.</div>';
      span.textContent = '';
      foot.textContent = notes.join(' · ');
      return;
    }
    marks.forEach(function (k) { k.pct = tlPct(k.block, dom); });
    var nodePct = H !== null ? tlPct(H, dom) : null;
    var tipPct = T !== null ? tlPct(T, dom) : null;
    var caughtUp = dom.compact && T !== null && n.state === 'following';
    var bands = '';
    var bandLbl = '';
    if (caughtUp) {
      bands = tlBand('good', 0, 100);
    } else {
      if (nodePct !== null) bands += tlBand('good', 0, nodePct);
      if (nodePct !== null && tipPct !== null && tipPct > nodePct) {
        bands += tlBand('warn', nodePct, tipPct);
        if (gd && isNum(gd.blockedBlocks) && gd.blockedBlocks > 0) {
          var owedAbove = fmtNum(gd.blockedBlocks) + ' owed above node';
          if (tipPct - nodePct >= 18) {
            bandLbl = '<div class="tl-band-lbl" style="left:' + pctCss(nodePct) + ';width:' + pctCss(tipPct - nodePct) + '">' +
              esc(owedAbove) + '</div>';
          } else {
            notes.push(owedAbove);
          }
        }
      }
    }
    // Owner-ruling default copy.
    if (T === null) notes.push('tip unknown in this snapshot');

    var html = '<div class="tl-bar">' + bands + '</div>' + bandLbl;
    marks.forEach(function (k) {
      html += '<div class="tl-mark" style="left:' + pctCss(k.pct) + ';background:' + k.color + '"></div>';
    });
    var widthPx = isNum(box.clientWidth) && box.clientWidth > 0 ? box.clientWidth : TL_FALLBACK_PX;
    box.innerHTML = html + tlLabels(marks, 'above', widthPx) + tlLabels(marks, 'below', widthPx);

    var header;
    if (caughtUp) {
      var spread = 0;
      marks.forEach(function (k) { spread = Math.max(spread, Math.abs(k.block - T)); });
      header = 'all marks within ' + fmtBlk(spread) + ' blocks of the tip';
    } else if (owed !== null && T !== null && T > owed) {
      header = 'oldest owed ' + fmtNum(owed) + ' → tip ' + fmtNum(T) + ' · ' + fmtNum(T - owed) + ' blocks' +
        (H !== null ? ' · node at ' + Math.round(Math.max(0, Math.min(1, (H - owed) / (T - owed))) * 100) + '%' : '');
    } else {
      header = fmtNum(dom.lo) + ' → ' + fmtNum(dom.hi);
    }
    span.textContent = '· ' + header;
    foot.textContent = notes.join(' · ');
  }

  function chainKpi(lbl, val, foot, cls) {
    var color = cls === 'bad' ? 'color:var(--bad)' : cls === 'warn' ? 'color:var(--warn)' : '';
    return '<div class="card"><div class="lbl">' + lbl + '</div>' +
      '<div class="val sm"' + (color ? ' style="' + color + '"' : '') + '>' + val + '</div>' +
      '<div class="foot">' + foot + '</div></div>';
  }
  function watermarkKpi(lbl, p, missing) {
    if (!p) return chainKpi(lbl, '—', missing, '');
    return chainKpi(lbl, fmtBlk(p.watermark), 'vs node ' + fmtSignedBlk(p.vsNode) + ' · vs tip ' + fmtSignedBlk(p.vsTip), '');
  }
  function renderChainKpis(c, nowMs) {
    var n = c.node;
    var pipes = c.pipelines || {};
    var exec = n.execBlocksPerSec;
    var rate = n.chainBlocksPerSec;
    var age = n.headAgeSec;
    var behind = n.behindTip;
    var eta = n.etaToTipSec;
    var headFoot = (isNum(exec) ? '+' + exec.toFixed(1) + ' blk/s' : 'rate not measured yet') +
      (isNum(age) ? ' · newest block ' + fmtDur(age) + ' old' : '');
    var tipFoot;
    if (n.tipKnown === true) tipFoot = isNum(rate) ? 'chain +' + rate.toFixed(1) + ' blk/s' : 'from eth_syncing';
    else if (n.syncing === false && isNum(n.consensusTip)) tipFoot = 'eth_syncing: false — tip = head';
    else tipFoot = 'tip unknown';
    var behindFoot;
    if (!isNum(behind)) behindFoot = 'tip unknown';
    else if (behind <= 0) behindFoot = 'at the tip';
    else if (isNum(eta) && eta > 0) behindFoot = 'ETA ' + fmtDur(eta) + ' → ' + fmtUtcStamp(nowMs + eta * 1000);
    else if (isNum(exec)) behindFoot = 'not closing on the tip';
    else behindFoot = 'execution rate not measured yet';
    $('chainKpis').innerHTML =
      chainKpi('Node executed head', fmtBlk(n.executedHead), headFoot, '') +
      chainKpi('Consensus tip', fmtBlk(n.consensusTip), tipFoot, '') +
      chainKpi('Node behind tip', fmtBlk(behind), behindFoot, isNum(behind) && behind > CHAIN_CATCHUP_BLOCKS ? 'warn' : '') +
      watermarkKpi('DEX watermark', pipes.dex, 'DEX pipeline not in this snapshot') +
      watermarkKpi('Explorer watermark', pipes.explorer, 'explorer not enabled in this process') +
      chainKpi('Head age', isNum(age) ? fmtDur(age) : '—', 'stale past 5m', isNum(age) && age > CHAIN_STALE_SEC ? 'bad' : '');
  }

  /** Shown only while a known window is active: it explains shapes that would otherwise look like an outage. */
  function renderChainWindows(c) {
    var box = $('chainWindows');
    var active = Array.isArray(c.windows) ? c.windows.filter(function (w) { return !!w && w.active === true; }) : [];
    if (!active.length) {
      box.innerHTML = '';
      box.style.display = 'none';
      return;
    }
    box.style.display = '';
    // Owner-ruling default copy for the pill word.
    box.innerHTML = active.map(function (w) {
      return '<div class="chain-window">' + pill('cyan', 'known window') +
        '<span>Inside the ' + esc(w.id) + ' window ' + esc(w.fromUtc) + '–' + esc(w.toUtc) + 'Z — ' + esc(w.note) + '</span></div>';
    }).join('');
  }

  function drawChainPanel(m, c) {
    var nowMs = isNum(m.timestamp) ? m.timestamp : Date.now();
    var n = c.node;
    var pipes = c.pipelines || {};
    var gaps = c.gaps || {};
    $('chainTimelineCard').style.display = '';
    // Owner-ruling default copy for the n/a rows.
    $('chainStrip').innerHTML =
      chainCard('Node', chainLine(chainCls('node', n.state), wordOf(NODE_WORDS, n.state), n.sentence) + chainNums(n.numbers)) +
      chainCard('Pipelines',
        pipeRow('DEX tail', pipes.dex, 'DEX pipeline not in this snapshot.') +
        pipeRow('Explorer tail', pipes.explorer, 'Explorer ingestion is not enabled in this process.')) +
      chainCard('History owed',
        ledgerRow('DEX ledger', gaps.dex, 'DEX gap ledger not in this snapshot.') +
        ledgerRow('Explorer ledger', gaps.explorer, 'Explorer gap ledger is not read by this process.') +
        gateLine(gaps.replay)) +
      chainCard('Sources', sourceRows(c.sources, nowMs));
    renderChainTimeline(c);
    renderChainKpis(c, nowMs);
    renderChainWindows(c);
  }

  function renderChain(m) {
    var c = m.chain;
    if (!c || !c.node) {
      $('chainStrip').innerHTML = '<div class="hint">Chain state not in this snapshot (older build)</div>';
      $('chainTimelineCard').style.display = 'none';
      $('chainKpis').innerHTML = '';
      $('chainWindows').innerHTML = '';
      $('chainWindows').style.display = 'none';
      return;
    }
    // A malformed block from a mid-deploy build must not blank every panel
    // after this one: render() is one call chain and tick() catches once.
    try {
      drawChainPanel(m, c);
    } catch (e) {
      $('chainStrip').innerHTML = '<div class="hint">Chain panel failed to render: ' +
        esc(e && e.message ? e.message : String(e)) + '</div>';
    }
  }

  function renderFleet(m) {
    var strip = $("roleStrip");
    var hint = $("fleetHint");
    if (!strip) return;
    var roles = (m.rpcUsage && m.rpcUsage.roles) || [];
    var byRole = {};
    roles.forEach(function (r) { byRole[r.role] = r; });
    var roster = (m.roster && m.roster.roles) || [];
    var byRoster = {};
    roster.forEach(function (r) { byRoster[r.role] = r; });
    var names = ["indexer", "explorer", "api"];
    roles.forEach(function (r) { if (names.indexOf(r.role) < 0) names.push(r.role); });
    roster.forEach(function (r) { if (names.indexOf(r.role) < 0) names.push(r.role); });

    strip.innerHTML = names.map(function (name) {
      var r = byRole[name];
      var ro = byRoster[name] || byRoster.all;
      var live = !!((r && !r.stale) || (ro && !ro.stale));
      var cls = live ? "live" : "stale";
      var state = (r || ro) ? (live ? "live" : "idle") : "no data";
      var meta = r
        ? (live
            ? Math.round(r.callsPerMin) + " rpc/min · " + fmtNum(r.totalCalls) + " total"
            : "last seen " + fmtAgo(r.updatedAt))
        : "not reporting to shared meta";
      // The roster line answers the two-box question: which machine, which build.
      var where = ro
        ? '<div class="rc-meta">' + esc(ro.host) + " · pid " + esc(String(ro.pid)) +
          " · " + esc(ro.nodeVersion) + " · up " + fmtAgo(ro.startedAt).replace(" ago", "") + '</div>'
        : "";
      var boxTag = ro ? '<span class="rc-box">' + esc(ro.box) + "</span>" : "";
      var jobs = "";
      if (ro && ro.jobs && ro.jobs.length) {
        jobs = '<div class="rc-jobswrap"><div class="rc-jobshead">' + ro.jobs.length +
          ' jobs on this process</div><div class="rc-jobs">' +
          ro.jobs.map(function (j) { return '<span class="rc-job">' + esc(j) + "</span>"; }).join("") +
          "</div></div>";
      }
      return '<div class="role-block">' +
        '<div class="role-card ' + cls + '">' +
        '<span class="rc-dot"></span>' +
        '<div><div class="rc-name">' + esc(name) + boxTag + '</div>' +
        '<div class="rc-meta">' + meta + '</div>' + where + '</div>' +
        '<span class="rc-state">' + state + '</span></div>' +
        jobs + '</div>';
    }).join("");

    if (hint) {
      var boxes = {};
      roster.forEach(function (r) { if (!r.stale) boxes[r.box] = true; });
      var boxNames = Object.keys(boxes);
      var liveCount = names.filter(function (n) {
        var r = byRole[n], ro = byRoster[n] || byRoster.all;
        return (r && !r.stale) || (ro && !ro.stale);
      }).length;
      hint.textContent = liveCount + " of " + names.length + " roles reporting" +
        (boxNames.length ? " across " + boxNames.length + " box" + (boxNames.length === 1 ? "" : "es") + " (" + boxNames.join(", ") + ")" : "");
    }
  }

  /** A labeled from→to sync bar (block waterline). */
  function waterlineHtml(o) {
    var pct = o.pct == null ? null : Math.max(0, Math.min(100, o.pct));
    var w = pct == null ? 0 : pct;
    var fill = o.fillCls || "";
    return '<div class="waterline">' +
      '<div class="wl-head"><div class="wl-title">' + o.title +
        (o.tag ? '<span class="tagm">' + o.tag + '</span>' : '') + '</div>' +
        '<div class="wl-status">' + (o.status || '') + '</div></div>' +
      '<div class="track"><div class="fill ' + fill + '" style="width:' + w + '%"></div></div>' +
      '<div class="wl-ends"><span>' + o.fromLabel + ' <b>' + o.fromVal + '</b></span>' +
        '<span>' + o.toLabel + ' <b>' + o.toVal + '</b></span></div>' +
      '</div>';
  }

  /** The live tail's own rate; gap replay is a separate card so it can never pass for the tail. */
  function liveBlocksKpi(m) {
    var dex = pipeOf(m, 'dex');
    var foot = 'live tail commits';
    if (dex && (dex.state === 'catching-up' || dex.state === 'stalled')) {
      foot = fmtNum(dex.vsSource) + ' behind source';
    } else if (dex) {
      foot = 'tail ' + esc(pipeWord(dex));
    }
    return { lbl: 'Live blocks / min', val: fmtNum(m.ingestion.liveBlocksPerMin), foot: foot };
  }

  function renderKpis(m) {
    var row = $("kpiRow"); row.innerHTML = "";
    var items = [
      { lbl: "RPC / min", val: fmtNum(m.rpc.callsPerMin), foot: m.rpc.avgMs.toFixed(0) + "ms avg · " + fmtNum(m.rpc.totalCalls) + " total" },
      { lbl: "API / min", val: fmtNum(m.api.requestsPerMin), foot: m.api.avgLatencyMs.toFixed(0) + "ms avg · " + fmtNum(m.api.totalRequests) + " total" },
      { lbl: "Swaps / min", val: fmtNum(m.ingestion.swapsPerMin), foot: fmtNum(m.database.swaps) + " indexed" },
      liveBlocksKpi(m),
      { lbl: 'Replay blocks / min', val: fmtNum(m.ingestion.replayBlocksPerMin), foot: 'gap drain' }
    ];
    items.forEach(function (it) {
      var c = el("div", "card");
      c.innerHTML = '<div class="lbl">' + it.lbl + '</div><div class="val">' + it.val + '</div><div class="foot">' + it.foot + '</div>';
      row.appendChild(c);
    });
  }

  function usageBar(label, pct, extraNote) {
    var color = pct == null ? "var(--accent)" : pct >= 100 ? "var(--bad)" : pct >= 80 ? "var(--warn)" : "var(--good)";
    var w = pct == null ? 0 : Math.max(0, Math.min(100, pct));
    return '<div style="margin-top:16px">' +
      '<div style="display:flex;justify-content:space-between;font-size:12px;color:var(--dim);margin-bottom:6px">' +
        '<span>' + label + '</span>' +
        '<span style="color:' + color + ';font-weight:600">' + (pct != null ? pct.toFixed(pct >= 10 ? 1 : 2) + "%" : "—") + '</span>' +
      '</div>' +
      '<div style="height:10px;border-radius:6px;background:rgba(255,255,255,.06);overflow:hidden">' +
        '<div style="height:100%;width:' + w + '%;background:' + color + ';transition:width .4s"></div>' +
      '</div>' +
      (extraNote || "");
  }

  function renderRpcBudget(m) {
    var u = m.rpcUsage;
    if (!u) return;

    var perSec = u.callsPerMin / 60;
    var capped = u.monthlyCap > 0;

    function usageStat(lbl, val, foot) {
      return '<div class="card"><div class="lbl">' + lbl + '</div>' +
        '<div class="val sm">' + val + '</div><div class="foot">' + foot + '</div></div>';
    }

    var totalFoot = u.aligned
      ? "aligned to provider"
      : (u.trackingSince ? "since " + fmtDur((Date.now() - u.trackingSince) / 1000) + " ago" : "—");
    var stats = $("rpcUsageStats");
    if (stats) {
      stats.innerHTML =
        usageStat("Current total", fmtNum(u.totalCalls), totalFoot) +
        usageStat("Calls / min", fmtNum(u.callsPerMin), Math.round(perSec) + "/s now") +
        usageStat("Proj. 30-day", fmtNum(u.projected30dCalls), "at current rate") +
        usageStat("Monthly cap", capped ? fmtNum(u.monthlyCap) : "uncapped", capped ? "provider plan" : "self-hosted node");
    }

    var actualBox = $("rpcUsageActualBar");
    if (actualBox) {
      actualBox.innerHTML = capped
        ? usageBar("Actual used this period — " + fmtNum(u.totalCalls) + " of " + fmtNum(u.monthlyCap),
            u.budgetUsedActualPercent,
            (!u.aligned ? '<div class="foot" style="margin-top:8px">Only counts calls since tracking began — click "Set current total" and enter your Dwellir dashboard number to see true usage.</div>' : ""))
        : "";
    }

    var projBox = $("rpcUsageProjBar");
    if (projBox) {
      var pp = u.budgetUsedPercent;
      projBox.innerHTML = capped
        ? usageBar("Projected monthly budget (if you ran a full month at the current rate)", pp,
            (pp != null && pp >= 100
              ? '<div class="foot" style="color:#fca5a5;margin-top:8px">Run-rate would exceed the monthly cap — turn off receipt backfill or lower poll frequency.</div>'
              : ""))
        : "";
    }

    var rolesBox = $("rpcUsageRoles");
    if (rolesBox) {
      rolesBox.innerHTML = (u.roles || []).map(function (r) {
        return pill(r.stale ? "info" : "good",
          r.role + " · " + fmtNum(r.totalCalls) + (r.stale ? " (idle)" : " · " + Math.round(r.callsPerMin) + "/min"));
      }).join("");
    }
  }

  // --- Ops token (x-nest-ops-token) -----------------------------------------
  // Every mutating POST from this page goes through opsFetch, which attaches the
  // shared ops secret when the operator has entered one. The token lives in
  // sessionStorage only (this tab, gone on close), is never rendered, and every
  // storage access is wrapped because a private window or blocked site data can
  // throw. On a 401 the helper prompts once, stores the answer and retries the
  // request a single time; a cancelled prompt hands the 401 back unchanged. A
  // 403 means the server refuses writes outright (no MONITOR_INGEST_TOKEN on an
  // off-box bind) and is never retried — the reason is shown under the chip.
  var OPS_TOKEN_KEY = "nestOpsToken";
  var controlsEditable = null;
  var controlsEditableReason = "";
  var lastChipKey = "";

  function readOpsToken() {
    try { return window.sessionStorage.getItem(OPS_TOKEN_KEY) || ""; } catch (e) { return ""; }
  }
  function writeOpsToken(value) {
    try {
      if (value) window.sessionStorage.setItem(OPS_TOKEN_KEY, value);
      else window.sessionStorage.removeItem(OPS_TOKEN_KEY);
    } catch (e) { /* storage blocked: the token is simply not remembered */ }
    lastChipKey = "";
    renderOpsTokenChip();
  }
  function promptOpsToken() {
    var has = !!readOpsToken();
    var entered = window.prompt(has
      ? "Replace the ops token (x-nest-ops-token) for this tab. Empty clears it."
      : "Ops token (x-nest-ops-token). Stored for this tab only.", "");
    if (entered === null) return false;
    writeOpsToken(entered.trim());
    return true;
  }
  function opsFetch(path, init, retried) {
    var opts = init || {};
    var headers = {};
    var k;
    if (opts.headers) {
      for (k in opts.headers) if (Object.prototype.hasOwnProperty.call(opts.headers, k)) headers[k] = opts.headers[k];
    }
    var token = readOpsToken();
    if (token) headers["x-nest-ops-token"] = token;
    var merged = {};
    for (k in opts) if (Object.prototype.hasOwnProperty.call(opts, k)) merged[k] = opts[k];
    merged.headers = headers;
    if (!merged.cache) merged.cache = "no-store";
    return fetch(path, merged).then(function (r) {
      if (r.status !== 401 || retried) return r;
      if (!promptOpsToken()) return r;
      return opsFetch(path, init, true);
    });
  }
  function renderOpsTokenChip() {
    var box = $("opsTokenChip");
    if (!box) return;
    var has = !!readOpsToken();
    var key = (has ? "set" : "unset") + "|" + String(controlsEditable) + "|" + controlsEditableReason;
    if (key === lastChipKey) return;
    lastChipKey = key;
    var html = pill(has ? "good" : "info", "token · " + (has ? "set" : "unset"));
    if (controlsEditable === false) html += '<div class="lock">' + esc(controlsEditableReason) + "</div>";
    box.innerHTML = html;
    var chip = box.querySelector(".pill");
    if (chip) chip.onclick = function () { promptOpsToken(); };
  }
  // Read the editability the server reports on /controls.json (fixed per process:
  // token set, or loopback bind). Drives the lock line under the chip.
  function noteControlsEditability(j) {
    if (!j || typeof j.editable !== "boolean") return;
    controlsEditable = j.editable;
    controlsEditableReason = j.editableReason || "";
    renderOpsTokenChip();
  }

  function postRpcUsage(body, okMsg) {
    var msg = $("rpcUsageMsg");
    opsFetch("controls/rpc-usage", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    }).then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j }; }); })
      .then(function (res) {
        if (msg) {
          if (res.ok) { msg.style.color = "var(--good2)"; msg.textContent = okMsg + " (" + fmtNum(res.j.rpcUsage.total) + ")"; }
          else { msg.style.color = "#fca5a5"; msg.textContent = res.j.error || "failed"; }
        }
      })
      .catch(function (e) { if (msg) { msg.style.color = "#fca5a5"; msg.textContent = String(e); } });
  }

  function wireRpcUsageControls() {
    var setBtn = $("rpcUsageSet"), resetBtn = $("rpcUsageReset"), input = $("rpcUsageInput");
    if (setBtn) setBtn.onclick = function () {
      var v = input ? parseInt(input.value, 10) : NaN;
      if (isNaN(v) || v < 0) { var msg = $("rpcUsageMsg"); if (msg) { msg.style.color = "#fca5a5"; msg.textContent = "Enter a number"; } return; }
      postRpcUsage({ total: v }, "Aligned");
    };
    if (resetBtn) resetBtn.onclick = function () {
      postRpcUsage({ reset: true }, "Reset");
      if (input) input.value = "";
    };
  }

  function renderCharts(m) {
    push("cpu", m.process.cpuPercent);
    push("rss", m.process.memory.rssBytes / 1048576);
    push("rpc", m.rpc.callsPerMin);
    push("api", m.api.requestsPerMin);
    push("swaps", m.ingestion.swapsPerMin);
    push('liveBlocks', numOrNull(m.ingestion.liveBlocksPerMin));
    push('replayBlocks', numOrNull(m.ingestion.replayBlocksPerMin));
    push("loop", m.process.eventLoopDelayMs.p99);
    push("db", m.storage.databaseBytes / 1048576);
    if (m.swapOps) {
      push("swapAttempts", m.swapOps.rates.attemptsPerMin);
      push("swapFailures", m.swapOps.rates.failuresPerMin);
      push("swapRateLimited", m.swapOps.rates.rateLimitedPerMin);
      if (m.swapOps.upstream) {
        push("uniswapRps", m.swapOps.upstream.callsPerSec);
        push("uniswapPeakRps", m.swapOps.upstream.peakCallsPerSec);
      }
    }
    if (m.trafficOps) {
      push("trafficReq", m.trafficOps.rates.requestsPerMin);
      push("trafficErr", m.trafficOps.rates.errorsPerMin);
      push("trafficUniqueIps", m.trafficOps.rates.uniqueIpsPerMin);
    }
    if (m.treasury && m.treasury.enabled) {
      push("treasuryTotal", m.treasury.totalUsd != null ? m.treasury.totalUsd : 0);
      push("treasuryNative", (m.treasury.native && m.treasury.native.valueUsd != null) ? m.treasury.native.valueUsd : 0);
      push("treasuryNest", (m.treasury.nest && m.treasury.nest.valueUsd != null) ? m.treasury.nest.valueUsd : 0);
    }

    var hint = $("chartRangeHint");
    if (hint) {
      var pts = hist.cpu.length;
      if (historyMeta && historyMeta.points && historyMeta.points.length > 0) {
        hint.textContent = "· " + historyMeta.hours + "h persisted (" + pts + " pts)";
      } else if (pts > 1) {
        hint.textContent = "· live (" + pts + " pts)";
      } else {
        hint.textContent = "· collecting…";
      }
    }

    // Live tail and gap replay are separate series so replay can never pass for the tail.
    drawChart($("chartThroughput"), [
      { data: hist.swaps, color: "#10b981", label: "Swaps/min" },
      { data: hist.liveBlocks, color: "#f59e0b", label: "Live blocks/min" },
      { data: hist.replayBlocks, color: "#22d3ee", label: "Replay blocks/min" },
      { data: hist.rpc, color: "#6366f1", label: "RPC/min" }
    ]);
    $("legendThroughput").innerHTML =
      '<span style="color:#10b981">Swaps/min</span>' +
      '<span style="color:#f59e0b">Live blocks/min</span>' +
      '<span style="color:#22d3ee">Replay blocks/min</span>' +
      '<span style="color:#6366f1">RPC/min</span>';

    var rssMb = m.process.memory.rssBytes / 1048576;
    var rssPct = m.system.totalMemBytes > 0
      ? ((m.process.memory.rssBytes / m.system.totalMemBytes) * 100).toFixed(1)
      : null;
    $("resourceNow").innerHTML =
      '<span class="item ram"><strong>' + Math.round(rssMb) + ' MB</strong> RAM' +
      (rssPct ? ' <span style="color:var(--dim)">(' + rssPct + '% of machine)</span>' : '') + '</span>' +
      '<span class="item"><strong>' + m.process.cpuPercent.toFixed(0) + '%</strong> CPU</span>' +
      '<span class="item"><strong>' + m.process.eventLoopDelayMs.p99.toFixed(0) + ' ms</strong> loop p99</span>';

    drawSplitAxisChart(
      $("chartCpuRam"),
      { data: hist.cpu, color: "#6366f1" },
      { data: hist.rss, color: "#22d3ee" },
      function (v) { return Math.round(v) + "%"; },
      function (v) { return Math.round(v) + " MB"; }
    );
    $("legendCpuRam").innerHTML =
      '<span style="color:#6366f1">CPU % (left axis)</span>' +
      '<span style="color:#22d3ee">RAM / RSS MB (right axis)</span>';

    var loopP99 = m.process.eventLoopDelayMs.p99;
    var loopWarn = loopP99 > 500 ? " Spikes this high can slow indexing — watch if they stay elevated." :
      loopP99 > 150 ? " Occasional spikes during backfill are normal." :
      " Looking healthy.";
    $("loopNote").textContent =
      "Loop p99 is how long tasks wait before Node.js can run them (99th percentile). " +
      "Brief spikes happen when the indexer processes big block batches." + loopWarn;

    drawChart($("chartLoop"), [
      { data: hist.loop, color: "#f472b6", label: "Loop p99 ms" }
    ]);
    $("legendLoop").innerHTML = '<span style="color:#f472b6">Event-loop p99 (ms) — lower is better</span>';
  }

  function renderSwaps(m) {
    var so = m.swapOps;
    var hintEl = $("swapHint");
    var kpiRow = $("swapKpiRow");
    var feed = $("swapFeed");
    var up = so && so.upstream;

    if (!so || !so.connected) {
      hintEl.textContent = "Waiting for traffic";
      kpiRow.innerHTML = '<div class="card wide"><div class="swap-empty">' +
        'No swap events received yet. The web app pushes events here as users request ' +
        'quotes and execute swaps. Ensure NEST_OPS_INGEST_URL points at this monitor.' +
        '</div></div>';
      $("swapChartHint").textContent = "";
      $("legendSwapOps").innerHTML = "";
      $("uniswapBudgetHint").textContent = "";
      $("uniswapBudgetKpiRow").innerHTML = "";
      $("uniswapBudgetBars").innerHTML = "";
      $("legendUniswapRps").innerHTML = "";
      fillSwapCodeTable([]);
      fillSwapRouteTable([]);
      fillUniswapPathTable([]);
      feed.innerHTML = '<div class="empty">No events yet.</div>';
      $("swapFeedHint").textContent = "";
      $("uniswapFeed").innerHTML = '<div class="empty">No Uniswap API calls yet.</div>';
      $("uniswapFeedHint").textContent = "";
      return;
    }

    hintEl.textContent = "Live · last event " + fmtAgo(so.lastEventAt);

    var successPct = so.successRatePercent;
    var successStr = successPct == null ? "—" : successPct.toFixed(1) + "%";
    var rl = so.totals.rateLimited;
    var kpis = [
      {
        lbl: "Attempts / min", val: fmtNum(so.rates.attemptsPerMin),
        foot: fmtNum(so.totals.attempts) + " total"
      },
      {
        lbl: "Success rate", val: successStr,
        foot: fmtNum(so.totals.successes) + " ok · " + fmtNum(so.totals.failures) + " failed",
        cls: successPct != null && successPct < 80 ? "bad" : successPct != null && successPct < 95 ? "warn" : "good"
      },
      {
        lbl: "Failures / min", val: fmtNum(so.rates.failuresPerMin),
        foot: fmtNum(so.totals.failures) + " total",
        cls: so.rates.failuresPerMin >= 5 ? "bad" : so.totals.failures > 0 ? "warn" : ""
      },
      {
        lbl: "Rate-limited / min", val: fmtNum(so.rates.rateLimitedPerMin),
        foot: fmtNum(so.totals.rateLimitedUniswap) + " uniswap · " + fmtNum(so.totals.rateLimitedNestApi) + " api",
        cls: so.rates.rateLimitedPerMin >= 1 ? "warn" : rl > 0 ? "warn" : ""
      }
    ];
    kpiRow.innerHTML = "";
    kpis.forEach(function (it) {
      var c = el("div", "card");
      var valColor = it.cls === "bad" ? "color:var(--bad)" : it.cls === "warn" ? "color:var(--warn)" :
        it.cls === "good" ? "color:var(--good2)" : "";
      c.innerHTML = '<div class="lbl">' + it.lbl + '</div>' +
        '<div class="val"' + (valColor ? ' style="' + valColor + '"' : "") + '>' + it.val + '</div>' +
        '<div class="foot">' + it.foot + '</div>';
      kpiRow.appendChild(c);
    });

    renderUniswapBudget(up);

    var pts = hist.swapAttempts.length;
    $("swapChartHint").textContent = pts > 1 ? "· " + pts + " pts" : "· collecting…";
    drawChart($("chartSwapOps"), [
      { data: hist.swapAttempts, color: "#6366f1", label: "Attempts/min" },
      { data: hist.swapFailures, color: "#ef4444", label: "Failures/min" },
      { data: hist.swapRateLimited, color: "#f59e0b", label: "Rate-limited/min" }
    ]);
    $("legendSwapOps").innerHTML =
      '<span style="color:#6366f1">Attempts/min</span>' +
      '<span style="color:#ef4444">Failures/min</span>' +
      '<span style="color:#f59e0b">Rate-limited/min</span>';

    fillSwapCodeTable(so.byCode);
    fillSwapRouteTable(so.byRoute);
    fillUniswapPathTable(up && up.byPath ? up.byPath : []);
    renderSwapFeed(so.recent);
    renderUniswapFeed(up && up.recent ? up.recent : []);
  }

  function renderUniswapBudget(up) {
    var kpiRow = $("uniswapBudgetKpiRow");
    var bars = $("uniswapBudgetBars");
    var hint = $("uniswapBudgetHint");
    if (!up) {
      hint.textContent = "";
      kpiRow.innerHTML = "";
      bars.innerHTML = "";
      $("legendUniswapRps").innerHTML = "";
      return;
    }

    var target = up.targetRps || 0;
    var avgPct = up.budgetUsedPercent;
    var peakPct = up.peakBudgetUsedPercent;
    hint.textContent = target > 0
      ? "· budget " + target + " RPS (UNISWAP_API_RPS_LIMIT)"
      : "· uncapped (set UNISWAP_API_RPS_LIMIT to track budget)";

    var avgCls = avgPct != null && avgPct >= 100 ? "bad" : avgPct != null && avgPct >= 70 ? "warn" : "good";
    var peakCls = peakPct != null && peakPct >= 100 ? "bad" : peakPct != null && peakPct >= 70 ? "warn" : "";
    var items = [
      {
        lbl: "Avg RPS (60s)",
        val: up.callsPerSec.toFixed(2),
        foot: target > 0 ? "of " + target + " budget" : fmtNum(up.callsTotal) + " total calls",
        cls: avgCls
      },
      {
        lbl: "Peak RPS (1s)",
        val: String(up.peakCallsPerSec),
        foot: target > 0 && peakPct != null ? peakPct.toFixed(0) + "% of budget" : "highest 1s bucket",
        cls: peakCls
      },
      {
        lbl: "Upstream 429/419",
        val: fmtNum(up.callsRateLimited),
        foot: fmtNum(up.callsOk) + " ok · " + fmtNum(up.callsError) + " err",
        cls: up.callsRateLimited > 0 ? "warn" : ""
      },
      {
        lbl: "Avg latency",
        val: Math.round(up.avgLatencyMs) + "ms",
        foot: fmtNum(up.callsTotal) + " Uniswap HTTP calls"
      }
    ];
    kpiRow.innerHTML = "";
    items.forEach(function (it) {
      var c = el("div", "card");
      var valColor = it.cls === "bad" ? "color:var(--bad)" : it.cls === "warn" ? "color:var(--warn)" :
        it.cls === "good" ? "color:var(--good2)" : "";
      c.innerHTML = '<div class="lbl">' + it.lbl + '</div>' +
        '<div class="val"' + (valColor ? ' style="' + valColor + '"' : "") + '>' + it.val + '</div>' +
        '<div class="foot">' + it.foot + '</div>';
      kpiRow.appendChild(c);
    });

    bars.innerHTML = "";
    if (target > 0) {
      bars.innerHTML =
        usageBar("Average Uniswap API usage vs " + target + " RPS budget", avgPct,
          '<div style="margin-top:6px;font-size:11px;color:var(--dim)">Smoothed over the last 60 seconds</div>') +
        usageBar("Peak 1-second burst vs " + target + " RPS budget", peakPct,
          '<div style="margin-top:6px;font-size:11px;color:var(--dim)">Warns before sustained average catches up</div>');
    }

    drawChart($("chartUniswapRps"), [
      { data: hist.uniswapRps, color: "#22d3ee", label: "Avg RPS" },
      { data: hist.uniswapPeakRps, color: "#f59e0b", label: "Peak RPS" }
    ]);
    $("legendUniswapRps").innerHTML =
      '<span style="color:#22d3ee">Avg RPS (60s)</span>' +
      '<span style="color:#f59e0b">Peak RPS (1s)</span>' +
      (target > 0 ? '<span style="color:var(--dim)">Budget ' + target + ' RPS</span>' : "");
  }

  function fillSwapCodeTable(rows) {
    var tb = document.querySelector("#swapCodeTable tbody"); tb.innerHTML = "";
    if (!rows || !rows.length) {
      var tr = el("tr"); var td = el("td", null, "No errors");
      td.colSpan = 2; td.style.color = "var(--dim)"; tr.appendChild(td); tb.appendChild(tr); return;
    }
    rows.slice(0, 15).forEach(function (r) {
      var tr = el("tr");
      tr.innerHTML = '<td><span style="color:var(--bad)">' + esc(r.code) + '</span></td>' +
        '<td class="num">' + fmtNum(r.count) + '</td>';
      tb.appendChild(tr);
    });
  }

  function fillSwapRouteTable(rows) {
    var tb = document.querySelector("#swapRouteTable tbody"); tb.innerHTML = "";
    if (!rows || !rows.length) {
      var tr = el("tr"); var td = el("td", null, "No activity yet");
      td.colSpan = 4; td.style.color = "var(--dim)"; tr.appendChild(td); tb.appendChild(tr); return;
    }
    rows.slice(0, 15).forEach(function (r) {
      var errPct = r.count > 0 ? (r.errors / r.count) * 100 : 0;
      var tr = el("tr");
      tr.innerHTML = '<td>' + esc(r.label) + '</td>' +
        '<td class="num">' + fmtNum(r.count) + '</td>' +
        '<td class="num">' + (r.errors ? '<span style="color:var(--bad)">' + r.errors + '</span>' : "0") +
        (errPct > 0 ? '<span class="err-bar" style="width:' + Math.min(40, errPct) + 'px"></span>' : "") + '</td>' +
        '<td class="num">' + r.avgMs.toFixed(0) + "ms</td>";
      tb.appendChild(tr);
    });
  }

  function fillUniswapPathTable(rows) {
    var tb = document.querySelector("#uniswapPathTable tbody");
    if (!tb) return;
    tb.innerHTML = "";
    if (!rows || !rows.length) {
      var tr = el("tr"); var td = el("td", null, "No Uniswap calls yet");
      td.colSpan = 4; td.style.color = "var(--dim)"; tr.appendChild(td); tb.appendChild(tr); return;
    }
    rows.slice(0, 15).forEach(function (r) {
      var errPct = r.count > 0 ? (r.errors / r.count) * 100 : 0;
      var tr = el("tr");
      tr.innerHTML = '<td>' + esc(r.label) + '</td>' +
        '<td class="num">' + fmtNum(r.count) + '</td>' +
        '<td class="num">' + (r.errors ? '<span style="color:var(--bad)">' + r.errors + '</span>' : "0") +
        (errPct > 0 ? '<span class="err-bar" style="width:' + Math.min(40, errPct) + 'px"></span>' : "") + '</td>' +
        '<td class="num">' + r.avgMs.toFixed(0) + "ms</td>";
      tb.appendChild(tr);
    });
  }

  function renderSwapFeed(events) {
    var feed = $("swapFeed");
    $("swapFeedHint").textContent = events && events.length ? "· newest first" : "";
    if (!events || !events.length) {
      feed.innerHTML = '<div class="empty">No events yet.</div>';
      return;
    }
    var html = "";
    events.forEach(function (e) {
      var label = e.kind === "rate_limited" ? "429" : e.kind;
      var right = [];
      if (e.code) right.push(esc(e.code));
      if (e.httpStatus) right.push(e.httpStatus);
      if (e.limiter) right.push(esc(e.limiter));
      if (e.durationMs != null) right.push(Math.round(e.durationMs) + "ms");
      var desc = e.message ? esc(e.message) : (esc(e.stage) + (e.route ? ' <span class="muted">' + esc(e.route) + '</span>' : ""));
      if (e.walletAddress) desc += ' <span class="muted">· ' + esc(e.walletAddress) + '</span>';
      html += '<div class="feed-row">' +
        '<span class="time">' + fmtClock(e.ts) + '</span>' +
        '<span class="tag ' + esc(e.kind) + '">' + esc(label) + '</span>' +
        '<span class="desc">' + desc + '</span>' +
        '<span class="meta">' + right.join(" · ") + '</span>' +
        '</div>';
    });
    feed.innerHTML = html;
  }

  function renderUniswapFeed(events) {
    var feed = $("uniswapFeed");
    if (!feed) return;
    $("uniswapFeedHint").textContent = events && events.length ? "· newest first" : "";
    if (!events || !events.length) {
      feed.innerHTML = '<div class="empty">No Uniswap API calls yet.</div>';
      return;
    }
    var html = "";
    events.forEach(function (e) {
      var status = e.upstreamStatus;
      var label = status === 429 || status === 419 ? String(status) : (status != null ? String(status) : "err");
      var tagClass = (status === 429 || status === 419) ? "rate_limited"
        : (status >= 200 && status < 300) ? "upstream_call" : "failure";
      var right = [];
      if (e.upstreamMethod) right.push(esc(e.upstreamMethod));
      if (e.durationMs != null) right.push(Math.round(e.durationMs) + "ms");
      var desc = e.message
        ? esc(e.message)
        : esc((e.upstreamMethod || "CALL") + " " + (e.upstreamPath || "unknown"));
      html += '<div class="feed-row">' +
        '<span class="time">' + fmtClock(e.ts) + '</span>' +
        '<span class="tag ' + tagClass + '">' + esc(label) + '</span>' +
        '<span class="desc">' + desc + '</span>' +
        '<span class="meta">' + right.join(" · ") + '</span>' +
        '</div>';
    });
    feed.innerHTML = html;
  }

  function fmtAssetBalance(n) {
    if (n == null || !isFinite(n)) return "—";
    if (n !== 0 && Math.abs(n) < 0.0001) return n.toExponential(2);
    var max = n >= 1 ? 4 : 6;
    return n.toLocaleString(undefined, { maximumFractionDigits: max });
  }

  function renderTreasury(m) {
    var t = m.treasury;
    var hintEl = $("treasuryHint");
    var kpiRow = $("treasuryKpiRow");
    var tb = document.querySelector("#treasuryTable tbody");

    var chartCard = $("treasuryChartCard");

    if (!t || !t.enabled) {
      hintEl.textContent = "Not configured";
      kpiRow.innerHTML = '<div class="card wide"><div class="swap-empty">' +
        'Treasury tracking is disabled. Set NEST_TREASURY_ADDRESS (and NEST_TOKEN_ADDRESS ' +
        'to value $NEST) in the backend environment to monitor the treasury wallet here.' +
        '</div></div>';
      if (tb) tb.innerHTML = "";
      if (chartCard) chartCard.style.display = "none";
      return;
    }

    hintEl.textContent = (t.lastError ? "Error · " : "Updated ") +
      (t.lastError ? esc(t.lastError) : fmtAgo(t.lastRefreshAt)) +
      ' · ' + esc(t.address);

    var kpis = [
      { lbl: "Total value", val: fmtUsd(t.totalUsd), foot: "native + $NEST" },
      {
        lbl: (t.native.symbol || "ETH") + " balance",
        val: fmtAssetBalance(t.native.balance),
        foot: fmtUsd(t.native.valueUsd)
      },
      {
        lbl: (t.nest.symbol || "NEST") + " balance",
        val: fmtAssetBalance(t.nest.balance),
        foot: t.nest.priceUsd == null ? "price unavailable" : fmtUsd(t.nest.valueUsd)
      },
      { lbl: "Last refresh", val: fmtAgo(t.lastRefreshAt), foot: t.lastError ? "last poll failed" : "auto every ~45s" }
    ];
    kpiRow.innerHTML = "";
    kpis.forEach(function (it) {
      var c = el("div", "card");
      c.innerHTML = '<div class="lbl">' + it.lbl + '</div>' +
        '<div class="val">' + it.val + '</div>' +
        '<div class="foot">' + it.foot + '</div>';
      kpiRow.appendChild(c);
    });

    if (tb) {
      tb.innerHTML = "";
      [t.native, t.nest].forEach(function (a) {
        var tr = el("tr");
        tr.innerHTML = '<td>' + esc(a.symbol) + '</td>' +
          '<td class="num">' + fmtAssetBalance(a.balance) + '</td>' +
          '<td class="num">' + (a.priceUsd == null ? "—" : fmtUsd(a.priceUsd)) + '</td>' +
          '<td class="num">' + fmtUsd(a.valueUsd) + '</td>';
        tb.appendChild(tr);
      });
    }

    if (chartCard) {
      chartCard.style.display = "";
      var hintC = $("treasuryChartHint");
      if (hintC) {
        var pts = hist.treasuryTotal.length;
        hintC.textContent = historyMeta && historyMeta.points && historyMeta.points.length
          ? "· " + historyMeta.hours + "h persisted (" + pts + " pts)"
          : (pts > 1 ? "· live (" + pts + " pts)" : "· collecting…");
      }
      drawChart($("chartTreasury"), [
        { data: hist.treasuryTotal, color: "#10b981", label: "Total USD" },
        { data: hist.treasuryNative, color: "#6366f1", label: (t.native.symbol || "ETH") + " USD" },
        { data: hist.treasuryNest, color: "#f59e0b", label: (t.nest.symbol || "NEST") + " USD" }
      ]);
      $("legendTreasury").innerHTML =
        '<span style="color:#10b981">Total (USD)</span>' +
        '<span style="color:#6366f1">' + esc(t.native.symbol || "ETH") + ' (USD)</span>' +
        '<span style="color:#f59e0b">' + esc(t.nest.symbol || "NEST") + ' (USD)</span>';
    }
  }

  var CAT_LABELS = {
    ingestion: "Blockchain ingestion",
    aggregates: "Charts, volume & listings",
    metadata: "Token metadata",
    launches: "Launchpad"
  };

  function statusPill(status) {
    var map = { running: "warn", complete: "good", skipped: "info", failed: "bad", pending: "info" };
    return pill(map[status] || "info", status);
  }

  function pctLabel(t, indeterminate, barPct) {
    if (t.status === "complete" || t.status === "skipped") return "100%";
    if (t.status === "failed") return "—";
    if (indeterminate) return "…";
    if (t.status === "pending") return "0%";
    return Math.round(barPct) + "%";
  }

  function pctClass(t, indeterminate) {
    if (t.status === "complete" || t.status === "skipped") return "good";
    if (indeterminate || t.status === "pending") return "dim";
    if (t.status === "running") return "warn";
    return "";
  }

  function progressBarHtml(t, indeterminate, barPct, fillCls) {
    var width = t.status === "complete" || t.status === "skipped" ? 100 : barPct;
    var pct = pctLabel(t, indeterminate, barPct);
    var pctCls = pctClass(t, indeterminate);
    var eta = (t.status === "running" || t.status === "pending") ? t.etaSec : null;
    return '<div class="progress-row">' +
      '<div class="progress' + (indeterminate ? " indeterminate" : "") + '">' +
      '<div class="track"><div class="fill ' + fillCls + '" style="width:' + width + '%"></div></div></div>' +
      '<div class="bf-pct-col"><span class="bf-pct ' + pctCls + '">' + pct + '</span>' +
      etaHtml(eta) + '</div></div>';
  }

  function renderBackfillJobs(m) {
    var bf = m.backfill;
    $("backfillSummary").textContent = bf.allComplete
      ? "All backfill jobs complete"
      : bf.activeCount + " job" + (bf.activeCount === 1 ? "" : "s") + " still running";

    var groups = $("backfillGroups");
    groups.innerHTML = "";
    var byCat = {};
    bf.tasks.forEach(function (t) {
      if (!byCat[t.category]) byCat[t.category] = [];
      byCat[t.category].push(t);
    });

    Object.keys(CAT_LABELS).forEach(function (cat) {
      var tasks = byCat[cat];
      if (!tasks || !tasks.length) return;
      var g = el("div", "bf-group");
      g.appendChild(el("div", "bf-group-title", CAT_LABELS[cat]));
      tasks.forEach(function (t) {
        var row = el("div", "bf-task");
        var pct = t.progressPercent;
        var indeterminate = t.status === "running" && (pct == null || !isFinite(pct));
        var barPct = pct != null && isFinite(pct) ? Math.max(0, Math.min(100, pct)) : 0;
        var barCls = t.status === "complete" ? "good" : t.status === "failed" ? "bad" : indeterminate ? "indeterminate" : "warn";
        var counts = "";
        if (t.current != null && t.total != null) counts = fmtNum(t.current) + " / " + fmtNum(t.total);
        else if (t.current != null) counts = fmtNum(t.current) + " done";
        row.innerHTML =
          '<div class="bf-head"><div><div class="name">' + t.label + '</div>' +
          '<div class="desc">' + t.description + '</div></div>' +
          statusPill(t.status) + '</div>' +
          (t.status === "complete" || t.status === "skipped" || t.status === "running" || t.status === "failed"
            ? progressBarHtml(t, indeterminate, barPct, t.status === "complete" || t.status === "skipped" ? "good" : barCls)
            : t.status === "pending"
              ? progressBarHtml(t, false, 0, "warn")
              : "") +
          '<div class="bf-foot">' + (t.detail || counts || "") + '</div>';
        g.appendChild(row);
      });
      groups.appendChild(g);
    });
  }

  function renderPipeline(m) {
    var ix = m.indexer;
    var ing = m.ingestion;
    var dexPipe = pipeOf(m, 'dex');
    var dexLive = !!dexPipe && dexPipe.state === 'live';
    $("pipelineHint").textContent = 'DEX LogPoller (swaps/pairs) · tail ' + pipeWord(dexPipe);

    var syncPct = 100;
    if (ix.chainHead && ix.lastProcessedBlock && ix.chainHead > ix.lastProcessedBlock) {
      var span = ix.chainHead - (ix.backfillTargetFloor || 0);
      syncPct = span > 0 ? Math.min(100, ((ix.lastProcessedBlock - (ix.backfillTargetFloor || 0)) / span) * 100) : 100;
    }
    if (!dexLive) syncPct = Math.min(syncPct, dexPipe && dexPipe.state === 'parked-above-node' ? 100 : 99);
    var syncCls = dexLive ? "good" : "warn";
    var syncEta = ix.backfillComplete === false ? ix.backfillEtaSec
      : (dexPipe && dexPipe.state === 'parked-above-node' ? dexPipe.resumeEtaSec : ix.syncEtaSec);
    var eta = syncEta ? fmtEta(syncEta) : '';
    var syncChain = chainOf(m);
    // vsNode is as of the build instant (the probe sample projected), so the head printed beside it is too.
    var syncNodeHead = dexPipe && dexPipe.watermark != null && dexPipe.vsNode != null ? dexPipe.watermark + dexPipe.vsNode
      : (syncChain && syncChain.node.executedHead != null ? syncChain.node.executedHead : ix.chainHead);
    var syncNums = 'node ' + fmtNum(syncNodeHead) +
      ' · processed ' + fmtNum(ix.lastProcessedBlock) +
      ' · vs node ' + fmtSignedNum(ix.vsNode) + ' · vs tip ' + fmtSignedNum(ix.vsTip);
    $("syncCard").innerHTML =
      '<div class="lbl">DEX chain sync <span style="color:var(--dim);font-weight:400">(swap/pair log ingestion — separate from the Explorer)</span></div>' +
      '<div class="val sm">' + pill(pipeTone(dexPipe), esc(pipeWord(dexPipe))) + '</div>' +
      '<div class="foot">' + (dexPipe ? esc(dexPipe.sentence) : 'Chain state not in this snapshot') + '</div>' +
      '<div class="foot">' + (eta ? eta + ' · ' : '') + syncNums + '</div>' +
      '<div class="pipeline-viz">' +
      '<div class="node">Floor<div><strong>' + fmtNum(ix.backfillTargetFloor) + '</strong></div></div>' +
      '<div class="arrow">→</div>' +
      '<div class="node">Processed<div><strong>' + fmtNum(ix.lastProcessedBlock) + '</strong></div></div>' +
      '<div class="arrow">→</div>' +
      '<div class="node">Head<div><strong>' + fmtNum(ix.chainHead) + '</strong></div></div></div>' +
      '<div class="progress-block">' +
      '<div class="progress-row">' +
      '<div class="progress"><div class="track"><div class="fill ' + syncCls + '" style="width:' + syncPct + '%"></div></div></div>' +
      '<div class="bf-pct-col"><span class="bf-pct ' + (dexLive ? "good" : "warn") + '">' + Math.round(syncPct) + '%</span>' +
      etaHtml(dexLive ? null : syncEta) + '</div></div>' +
      '<div class="labels"><span>Backfill floor</span><span>Chain head</span></div></div>';

    renderBackfillJobs(m);

    var row = $("ingestionRow"); row.innerHTML = "";
    [
      { lbl: "Swaps / min", val: fmtNum(ing.swapsPerMin), foot: "ingestion throughput" },
      { lbl: 'Live blocks / min', val: fmtNum(ing.liveBlocksPerMin), foot: 'live tail · ' + esc(pipeWord(dexPipe)) },
      { lbl: 'Replay blocks / min', val: fmtNum(ing.replayBlocksPerMin), foot: 'gap drain' },
      { lbl: "24h coverage", val: ing.swapCoverage24hPercent != null ? Math.round(ing.swapCoverage24hPercent) + "%" : "—",
        foot: "swap history window" }
    ].forEach(function (it) {
      var c = el("div", "card");
      c.innerHTML = '<div class="lbl">' + it.lbl + '</div><div class="val">' + it.val + '</div><div class="foot">' + it.foot + '</div>';
      row.appendChild(c);
    });
  }

  /**
   * blocksBehind is the clamped vsSource: it reads 0 for a tail parked above
   * the node or waiting on it, so outside catching-up / stalled the card shows
   * the signed distance to the node (or the state word) instead.
   */
  function explorerBehindKpi(ex, exPipe, cls) {
    if (!ex.coreIndexerEnabled) {
      return { lbl: 'Blocks behind', val: ex.blocksBehind != null ? fmtNum(ex.blocksBehind) : '—', foot: 'engine off', cls: '' };
    }
    var behindState = !exPipe || exPipe.state === 'catching-up' || exPipe.state === 'stalled';
    if (behindState) {
      return {
        lbl: 'Blocks behind', val: ex.blocksBehind != null ? fmtNum(ex.blocksBehind) : '—',
        foot: 'behind its source · ' + esc(pipeWord(exPipe)), cls: cls
      };
    }
    if (isNum(exPipe.vsNode)) {
      return {
        lbl: 'Vs node head', val: fmtSignedNum(exPipe.vsNode),
        foot: esc(pipeWord(exPipe)) + (exPipe.vsNode < 0 ? ' · watermark ahead of the node' : ' · at its source'),
        cls: cls
      };
    }
    return { lbl: 'Blocks behind', val: esc(pipeWord(exPipe)), foot: 'vs node unknown', cls: cls };
  }

  function renderExplorer(m) {
    var ex = m.explorer;
    var body = $("explorerBody");
    var hint = $("explorerHint");
    if (!body) return;

    if (!ex || !ex.enabled) {
      if (hint) hint.textContent = "Disabled";
      body.innerHTML = '<div class="card"><div class="swap-empty">' +
        'Nest Explorer is disabled. Set EXPLORER_ENABLED=true (and ' +
        'EXPLORER_CORE_INDEXER_ENABLED=true to ingest normalized block data) in the backend environment.' +
        '</div></div>';
      return;
    }

    // Config-relative lag band (mirrors lagPolicy.ts): after a fast-forward the
    // explorer legitimately sits up to maxLag+backfill behind — that is healthy.
    var exBand = Math.max(1000, ((m.config && m.config.explorerMaxLagBlocks) || 0) + ((m.config && m.config.explorerBackfillBlocks) || 0));
    var exWarnAt = Math.round(exBand * 1.25);
    var exBadAt = exBand * 3;

    var exPipe = pipeOf(m, 'explorer');
    var exLive = !!exPipe && exPipe.state === 'live';
    if (hint) {
      if (!ex.coreIndexerEnabled) hint.innerHTML = 'Read API on · ' + pill("warn", "Ingestion engine off");
      else if (ex.indexedBlock == null) hint.innerHTML = pill("info", "Waiting for first block");
      else hint.innerHTML = pill(pipeTone(exPipe), 'Live tail ' + esc(pipeWord(exPipe)));
    }

    var exBehindCls = '';
    if (exPipe && (exPipe.state === 'catching-up' || exPipe.state === 'stalled')) {
      exBehindCls = exPipe.state === 'stalled' || ex.blocksBehind > exBadAt ? 'bad' : ex.blocksBehind > exWarnAt ? 'warn' : '';
    } else if (exPipe) {
      exBehindCls = pipeTone(exPipe) === 'good' ? 'good' : pipeTone(exPipe) === 'warn' ? 'warn' : '';
    }
    var kpis = [
      {
        lbl: "Live watermark", val: ex.indexedBlock != null ? fmtNum(ex.indexedBlock) : "—",
        foot: exPipe ? 'vs node ' + fmtSignedNum(exPipe.vsNode) + ' · vs tip ' + fmtSignedNum(exPipe.vsTip)
          : "chain head " + (ex.chainHead != null ? fmtNum(ex.chainHead) : "—")
      },
      explorerBehindKpi(ex, exPipe, exBehindCls),
      {
        // Prefer the OUTCOME rate (blocks actually committed) over the
        // watermark-derived rate — the 2026-08-12 jump-loop kept the watermark
        // rate looking alive while zero rows landed.
        lbl: "Explorer blocks / min",
        val: ex.ingestBlocksPerMin != null ? fmtNum(ex.ingestBlocksPerMin)
          : ex.blocksPerMin != null ? fmtNum(ex.blocksPerMin) : "—",
        foot: ex.ingestBlocksPerMin != null ? "committed blocks (outcome)" : "watermark-derived"
      },
      {
        lbl: "Last indexed", val: ex.lastIndexedTs ? fmtAgo(ex.lastIndexedTs * 1000) : "—",
        foot: "decoder v" + ex.decoderVersion
      }
    ];
    var cards = kpis.map(function (it) {
      var valColor = it.cls === "bad" ? "color:var(--bad)" : it.cls === "warn" ? "color:var(--warn)" :
        it.cls === "good" ? "color:var(--good2)" : "";
      return '<div class="card"><div class="lbl">' + it.lbl + '</div>' +
        '<div class="val sm"' + (valColor ? ' style="' + valColor + '"' : "") + '>' + it.val + '</div>' +
        '<div class="foot">' + it.foot + '</div></div>';
    }).join("");

    // --- Live tail waterline (indexed watermark → chain head) ---
    var liveLines = "";
    if (!ex.coreIndexerEnabled) {
      liveLines += waterlineHtml({
        title: "Live tail", tag: "forward", status: "Ingestion engine off",
        fromLabel: "indexed", fromVal: ex.indexedBlock != null ? fmtNum(ex.indexedBlock) : "—",
        toLabel: "head", toVal: ex.chainHead != null ? fmtNum(ex.chainHead) : "—",
        pct: 0, fillCls: "idle"
      });
    } else {
      // Never 100% unless live; parked is drawn full in warn (the watermark
      // is past the node, not caught up to anything).
      var exParked = !!exPipe && exPipe.state === 'parked-above-node';
      var livePct = exLive || exParked ? 100
        : Math.min(99, ex.backfillProgressPercent != null ? ex.backfillProgressPercent : 0);
      var liveStatus;
      if (!exPipe) liveStatus = 'Chain state not in this snapshot';
      else if (exLive) liveStatus = 'Live · ' + fmtNum(exPipe.vsTip) + ' behind tip';
      else if (exParked) liveStatus = 'Parked above node head';
      else if (exPipe.state === 'waiting-on-node') liveStatus = 'Waiting on node · ' + fmtNum(exPipe.vsTip) + ' behind tip';
      else {
        liveStatus = esc(pipeWord(exPipe)) + ' · ' + fmtNum(ex.blocksBehind) + ' behind source' +
          (ex.blocksPerMin != null ? ' · ' + fmtNum(ex.blocksPerMin) + ' blk/min' : '') +
          (ex.backfillEtaSec ? ' · ' + fmtEta(ex.backfillEtaSec) : '');
      }
      var exNodeHead = exPipe && exPipe.watermark != null && exPipe.vsNode != null ? exPipe.watermark + exPipe.vsNode : ex.chainHead;
      liveLines += waterlineHtml({
        title: "Live tail", tag: "forward → node head",
        status: liveStatus,
        fromLabel: "indexed", fromVal: ex.indexedBlock != null ? fmtNum(ex.indexedBlock) : "—",
        toLabel: 'node', toVal: exNodeHead != null ? fmtNum(exNodeHead) : "—",
        pct: livePct, fillCls: exLive ? "good" : "warn"
      });
    }

    // --- History backfill waterline (walks backward to target floor) ---
    var h = ex.history || {};
    var histLine;
    if (!h.windowBlocks) {
      histLine = waterlineHtml({
        title: "History backfill", tag: "disabled",
        status: "EXPLORER_HISTORY_BACKFILL_BLOCKS = 0",
        fromLabel: "floor", fromVal: h.floor != null ? fmtNum(h.floor) : "—",
        toLabel: "target", toVal: "—", pct: 0, fillCls: "idle"
      });
    } else {
      histLine = waterlineHtml({
        title: "History backfill", tag: "backward " + fmtNum(h.windowBlocks) + " blk window",
        status: h.complete ? "Window complete"
          : (h.remaining != null ? fmtNum(h.remaining) + " blocks remaining" : "walking back"),
        fromLabel: "floor", fromVal: h.floor != null ? fmtNum(h.floor) : "—",
        toLabel: "target", toVal: h.targetFloor != null ? fmtNum(h.targetFloor) : "—",
        pct: h.progressPercent, fillCls: h.complete ? "good" : "warn"
      });
    }

    // --- Relationship aggregation waterline (rel watermark vs live) ---
    var rel = ex.relationships || {};
    var relPct = null;
    if (rel.block != null && ex.indexedBlock) {
      relPct = Math.max(0, Math.min(100, (rel.block / ex.indexedBlock) * 100));
    }
    // The live watermark itself can sit ahead of the node: say so beside
    // "caught up", signed against the node's executed head.
    var relVsNode = exPipe && !exLive && exPipe.vsNode != null ? ' · wm vs node ' + fmtSignedNum(exPipe.vsNode) : '';
    var relLine = waterlineHtml({
      title: "Relationship graph", tag: "counterparty aggregates",
      status: rel.block == null ? "Idle — no passes yet"
        : rel.blocksBehind === 0 ? 'Caught up to live watermark' + relVsNode
        : (rel.blocksBehind != null ? fmtNum(rel.blocksBehind) + " blocks behind live" + relVsNode : ""),
      fromLabel: "rel", fromVal: rel.block != null ? fmtNum(rel.block) : "—",
      toLabel: "live", toVal: ex.indexedBlock != null ? fmtNum(ex.indexedBlock) : "—",
      pct: relPct,
      fillCls: rel.blocksBehind === 0 ? "good" : rel.block == null ? "idle" : "warn"
    });

    body.innerHTML =
      '<div class="grid g4">' + cards + '</div>' +
      '<div class="card" style="margin-top:16px"><div class="lbl">Ingestion waterlines ' +
        '<span style="color:var(--dim);font-weight:400">(live tail vs bounded history vs relationship graph)</span></div>' +
        liveLines + histLine + relLine + '</div>';
  }

  function renderWorkers(m) {
    var ex = m.explorer;
    var body = $("workersBody");
    var hint = $("workersHint");
    if (!body) return;

    if (!ex || !ex.enabled || !ex.coreIndexerEnabled) {
      if (hint) hint.textContent = ex && ex.enabled ? "Ingestion engine off" : "Disabled";
      body.innerHTML = '<div class="card"><div class="swap-empty">' +
        'Explorer workers run only when the ingestion engine is enabled ' +
        '(EXPLORER_CORE_INDEXER_ENABLED=true).</div></div>';
      return;
    }
    if (hint) hint.textContent = "Enrichment · relationships · on-demand address backfill";

    function workerCard(lbl, val, foot, cls) {
      var valColor = cls === "bad" ? "color:var(--bad)" : cls === "warn" ? "color:var(--warn)" :
        cls === "good" ? "color:var(--good2)" : "";
      return '<div class="card"><div class="lbl">' + lbl + '</div>' +
        '<div class="val sm"' + (valColor ? ' style="' + valColor + '"' : "") + '>' + val + '</div>' +
        '<div class="foot">' + foot + '</div></div>';
    }

    var enrichedPct = ex.receiptsEnrichedPercent;
    var receiptCard = workerCard(
      "Receipt enrichment",
      enrichedPct != null ? enrichedPct.toFixed(1) + "%" : "—",
      (ex.receiptBackfillEnabled ? "ON · " : "OFF · ") + fmtNum(ex.receiptsMissing) + " txns pending gas/fee",
      ex.receiptBackfillEnabled ? (ex.receiptsMissing > 0 ? "warn" : "good") : ""
    );

    var rel = ex.relationships || {};
    var relCard = workerCard(
      "Relationship graph",
      rel.block != null ? fmtNum(rel.block) : "—",
      rel.block == null ? "no aggregation passes yet"
        : rel.blocksBehind === 0 ? "caught up to live watermark"
        : (rel.blocksBehind != null ? fmtNum(rel.blocksBehind) + " blocks behind live" : "aggregating"),
      rel.blocksBehind != null && rel.blocksBehind > 2000 ? "warn" : ""
    );

    var ab = ex.addressBackfill || { enabled: false, queueLength: 0, recent: [] };
    var recent = ab.recent || [];
    var abCard = workerCard(
      "Address backfill queue",
      fmtNum(ab.queueLength || 0),
      (ab.enabled ? "enabled" : "disabled") + " · " + fmtNum(recent.length) + " recent job" + (recent.length === 1 ? "" : "s"),
      ab.queueLength > 0 ? "warn" : ""
    );

    var queueRows;
    if (!recent.length) {
      queueRows = '<div class="empty" style="color:var(--dim);padding:10px 0">' +
        'No address backfills yet — on-demand jobs appear here when users open addresses with no indexed activity.</div>';
    } else {
      queueRows = recent.map(function (r) {
        var prog = r.blocksTotal > 0
          ? fmtNum(r.blocksDone) + " / " + fmtNum(r.blocksTotal) + " blk"
          : (r.txsFound ? fmtNum(r.txsFound) + " tx" : (r.at ? fmtAgo(r.at) : ""));
        var st = String(r.status || "idle");
        return '<div class="addr-row">' +
          '<span class="addr">' + esc(r.address) + '</span>' +
          '<span class="prog">' + prog + '</span>' +
          '<span class="st ' + esc(st) + '">' + esc(st) + '</span></div>';
      }).join("");
    }

    body.innerHTML =
      '<div class="grid g3">' + receiptCard + relCard + abCard + '</div>' +
      '<div class="card" style="margin-top:16px"><div class="lbl">Recent address backfills ' +
        '<span style="color:var(--dim);font-weight:400">(newest first)</span></div>' +
        '<div class="addr-queue">' + queueRows + '</div></div>';
  }

  function renderData(m) {
    var d = m.database;
    var grid = $("dataGrid"); grid.innerHTML = "";
    var tiles = [
      ["Tokens", d.tokens], ["Pairs", d.pairs], ["Swaps", d.swaps],
      ["Candles", d.candles], ["Hourly stats", d.pairHourly],
      ["Token listings", d.tokenListings], ["Launches", d.launches],
      ["Trader stats", d.traderStats], ["Swap archive", d.swapArchive]
    ];
    tiles.forEach(function (t) {
      var tile = el("div", "data-tile");
      tile.innerHTML = '<div class="n">' + fmtNum(t[1]) + '</div><div class="t">' + t[0] + '</div>';
      grid.appendChild(tile);
    });

    var ex = m.explorer;
    var dataHint = $("dataHint");
    var exGrid = $("explorerDataGrid");
    var exHead = $("explorerDataHead");
    var dexBackend = (m.config && m.config.dexDbBackend === "postgres") ? "postgres" : "sqlite";
    var dexBadge = '<span class="badge-tag ' + (dexBackend === "postgres" ? "pg" : "sqlite") + '">' + esc(dexBackend) + '</span>';
    if (ex && ex.enabled) {
      var backend = ex.dbBackend === "postgres" ? "postgres" : "sqlite";
      if (dataHint) {
        dataHint.innerHTML = 'DEX: ' + dexBadge + ' · Explorer: ' +
          '<span class="badge-tag ' + (backend === "postgres" ? "pg" : "sqlite") + '">' + esc(backend) + '</span>';
      }
      var c = ex.counts || {};
      var exTiles = [
        ["Blocks", c.blocks], ["Transactions", c.transactions], ["Token transfers", c.tokenTransfers],
        ["Native transfers", c.nativeTransfers], ["Contracts", c.contractCreations], ["Relationships", c.relationships]
      ].map(function (t) {
        return '<div class="data-tile"><div class="n">' + fmtNum(t[1]) + '</div><div class="t">' + t[0] + '</div></div>';
      }).join("");
      if (exGrid) exGrid.innerHTML = exTiles;
      if (exHead) exHead.style.display = "";
    } else {
      if (dataHint) dataHint.innerHTML = 'DEX: ' + dexBadge + ' · Indexed on-chain analytics store';
      if (exGrid) exGrid.innerHTML = "";
      if (exHead) exHead.style.display = "none";
    }
  }

  function renderInfra(m) {
    var p = m.process; var s = m.system; var st = m.storage;
    $("infraHint").textContent = s.platform + "/" + s.arch + " · " + s.cpuCount + " cores";
    var row = $("infraRow"); row.innerHTML = "";
    var rssPct = s.totalMemBytes > 0 ? (p.memory.rssBytes / s.totalMemBytes) * 100 : 0;
    [
      { lbl: "Process CPU", val: p.cpuPercent.toFixed(1) + "%", foot: "of one core · " + delta(p.cpuPercent, prev && prev.process.cpuPercent, "", true) },
      { lbl: "Process RSS", val: fmtBytes(p.memory.rssBytes), foot: rssPct.toFixed(1) + "% of host RAM" },
      { lbl: "Event-loop p99", val: p.eventLoopDelayMs.p99.toFixed(1) + "ms", foot: "task wait time — spikes during backfill are normal" },
      { lbl: "Host RAM", val: s.usedMemPercent.toFixed(0) + "%", foot: fmtBytes(s.totalMemBytes - s.freeMemBytes) + " used" },
      { lbl: "Database", val: fmtBytes(st.databaseBytes), foot: "WAL " + fmtBytes(st.components.walBytes) },
      { lbl: "Uptime", val: fmtDurLong(p.uptimeSec), foot: "pid " + p.pid + " · " + p.nodeVersion }
    ].forEach(function (it) {
      var c = el("div", "card");
      c.innerHTML = '<div class="lbl">' + it.lbl + '</div><div class="val sm">' + it.val + '</div><div class="foot">' + it.foot + '</div>';
      row.appendChild(c);
    });

    var cfg = m.config;
    $("configKv").innerHTML =
      kv("RPC host", cfg.rpcHost) + kv("API port", cfg.apiPort) +
      kv("Poll interval", cfg.pollIntervalMs + "ms") + kv("Log chunk", cfg.logChunkSize + " blocks") +
      kv("Backfill window", fmtNum(cfg.backfillBlocks) + " blocks") + kv("Confirmations", cfg.confirmations) +
      kv("RPC concurrency", cfg.rpcMaxConcurrency) + kv("RPC rate cap", cfg.rpcMaxRps + "/s") +
      kv("Swap retention", cfg.swapRetentionHours + "h") +
      kv("Candle retention", cfg.candleRetentionDays + "d") +
      kv("Fine candle retention", (cfg.candleFineRetentionDays != null ? cfg.candleFineRetentionDays : "—") + "d") +
      kv("DEX DB", cfg.dexDbBackend || "sqlite") +
      kv("Launch indexing", cfg.launchIndexing ? "enabled" : "disabled") +
      kv("DEX factories", cfg.dexFactories);
  }

  function kv(k, v) { return "<dt>" + k + "</dt><dd>" + v + "</dd>"; }

  function renderPeaks(m) {
    var pk = m.peaks;
    if (!pk) return;
    $("peaksHint").textContent = "Highest reached since " + fmtAgo(pk.since);
    var s = m.system;
    var rssPct = s && s.totalMemBytes > 0 ? (pk.rssBytes.value / s.totalMemBytes) * 100 : 0;
    var row = $("peaksRow"); row.innerHTML = "";
    [
      { lbl: "Peak process CPU", val: pk.cpuPercent.value.toFixed(0) + "%", foot: "of one core · " + fmtAgo(pk.cpuPercent.at),
        cls: pk.cpuPercent.value >= 70 ? "bad" : pk.cpuPercent.value >= 35 ? "warn" : "" },
      { lbl: "Peak vCPU recommended", val: pk.suggestedVcpu.value + " vCPU", foot: "capacity planner high-water · " + fmtAgo(pk.suggestedVcpu.at),
        cls: pk.suggestedVcpu.value >= 4 ? "bad" : pk.suggestedVcpu.value >= 2 ? "warn" : "" },
      { lbl: "Peak process RSS", val: fmtBytes(pk.rssBytes.value), foot: rssPct.toFixed(1) + "% of host RAM · " + fmtAgo(pk.rssBytes.at) },
      { lbl: "Peak host RAM", val: pk.hostRamPercent.value.toFixed(0) + "%", foot: "whole machine · " + fmtAgo(pk.hostRamPercent.at),
        cls: pk.hostRamPercent.value >= 90 ? "bad" : pk.hostRamPercent.value >= 75 ? "warn" : "" },
      { lbl: "Peak event-loop p99", val: pk.loopP99Ms.value.toFixed(0) + "ms", foot: "worst task wait · " + fmtAgo(pk.loopP99Ms.at),
        cls: pk.loopP99Ms.value >= 500 ? "bad" : pk.loopP99Ms.value >= 150 ? "warn" : "" },
      { lbl: "CPU spikes logged", val: fmtNum(pk.recentSpikes ? pk.recentSpikes.length : 0), foot: "bursts above the elevated threshold" }
    ].forEach(function (it) {
      var c = el("div", "card");
      var valColor = it.cls === "bad" ? "color:var(--bad)" : it.cls === "warn" ? "color:var(--warn)" : "";
      c.innerHTML = '<div class="lbl">' + it.lbl + '</div><div class="val sm"' + (valColor ? ' style="' + valColor + '"' : '') + '>' + it.val + '</div><div class="foot">' + it.foot + '</div>';
      row.appendChild(c);
    });

    var tb = document.querySelector("#spikeTable tbody"); tb.innerHTML = "";
    var spikes = pk.recentSpikes || [];
    if (!spikes.length) {
      var tr = el("tr");
      var td = el("td", null, "No CPU spikes recorded yet — nothing has crossed the elevated threshold.");
      td.colSpan = 7; td.style.color = "var(--dim)"; tr.appendChild(td); tb.appendChild(tr);
      return;
    }
    spikes.forEach(function (e) {
      var cpuCls = e.cpuPercent >= 90 ? "bad" : e.cpuPercent >= 70 ? "warn" : "";
      var tr = el("tr");
      tr.innerHTML =
        '<td>' + fmtClock(e.ts) + ' <span style="color:var(--dim)">' + fmtAgo(e.ts) + '</span></td>' +
        '<td class="num">' + fmtDur(e.durationMs / 1000) + '</td>' +
        '<td class="num"' + (cpuCls ? ' style="color:var(--' + cpuCls + ')"' : '') + '>' + e.cpuPercent.toFixed(0) + '%</td>' +
        '<td class="num">' + fmtBytes(e.rssBytes) + '</td>' +
        '<td class="num">' + e.hostRamPercent.toFixed(0) + '%</td>' +
        '<td class="num">' + e.loopP99Ms.toFixed(0) + 'ms</td>' +
        '<td class="num">' + e.suggestedVcpu + '</td>';
      tb.appendChild(tr);
    });
  }

  function fillTable(id, rows, key) {
    var tb = document.querySelector("#" + id + " tbody"); tb.innerHTML = "";
    if (!rows || !rows.length) {
      var tr = el("tr"); var td = el("td", null, "No activity yet");
      td.colSpan = 4; td.style.color = "var(--dim)"; tr.appendChild(td); tb.appendChild(tr); return;
    }
    rows.slice(0, 15).forEach(function (r) {
      var errPct = r.count > 0 ? (r.errors / r.count) * 100 : 0;
      var tr = el("tr");
      tr.innerHTML = '<td>' + r[key] + '</td>' +
        '<td class="num">' + fmtNum(r.count) + '</td>' +
        '<td class="num">' + (r.errors ? '<span style="color:var(--bad)">' + r.errors + '</span>' : "0") +
        (errPct > 0 ? '<span class="err-bar" style="width:' + Math.min(40, errPct) + 'px"></span>' : "") + '</td>' +
        '<td class="num">' + r.avgMs.toFixed(0) + "ms</td>";
      tb.appendChild(tr);
    });
  }

  function renderTraffic(m) {
    var to = m.trafficOps;
    var hintEl = $("trafficHint");
    var kpiRow = $("trafficKpiRow");
    var feed = $("trafficFeed");

    fillTable("apiTable", m.api.byRoute, "label");
    fillTable("rpcTable", m.rpc.byOp, "label");

    if (!to || !to.connected) {
      hintEl.textContent = "Waiting for traffic";
      kpiRow.innerHTML = '<div class="card wide"><div class="swap-empty">' +
        'No traffic events yet. Next.js middleware pushes page/API hits here; Nest API ' +
        'records in-process. Ensure NEST_OPS_MONITORING is on and the web app can reach this monitor.' +
        '</div></div>';
      $("trafficChartHint").textContent = "";
      $("legendTraffic").innerHTML = "";
      fillTrafficIpTable([]);
      fillTrafficPathTable([]);
      feed.innerHTML = '<div class="empty">No events yet.</div>';
      $("trafficFeedHint").textContent = "";
      return;
    }

    var pressure = to.pressure || "normal";
    hintEl.innerHTML = 'Live · last event ' + fmtAgo(to.lastEventAt) +
      ' · <span class="pressure-pill ' + esc(pressure) + '">' + esc(pressure) + '</span>';

    var errPct = to.errorRatePercent;
    var kpis = [
      {
        lbl: "Requests / min", val: fmtNum(to.rates.requestsPerMin),
        foot: fmtNum(to.totals.requests) + " total · " +
          fmtNum(to.totals.fromWeb) + " web · " + fmtNum(to.totals.fromNestApi) + " nest-api",
        cls: pressure === "critical" ? "bad" : pressure === "high" || pressure === "elevated" ? "warn" : ""
      },
      {
        lbl: "Unique origins / min", val: fmtNum(to.rates.uniqueIpsPerMin),
        foot: "truncated client IPs in the rolling window"
      },
      {
        lbl: "Top origin share", val: (to.topIpSharePercent != null ? to.topIpSharePercent.toFixed(0) : "0") + "%",
        foot: to.topIps && to.topIps[0] ? esc(to.topIps[0].ip) : "no dominant client",
        cls: to.topIpSharePercent >= 70 ? "bad" : to.topIpSharePercent >= 40 ? "warn" : "good"
      },
      {
        lbl: "Errors / min", val: fmtNum(to.rates.errorsPerMin),
        foot: fmtNum(to.totals.errors4xx) + " 4xx · " + fmtNum(to.totals.errors5xx) + " 5xx" +
          (errPct != null ? " · " + errPct.toFixed(1) + "% err rate" : ""),
        cls: to.rates.errors5xxPerMin >= 20 ? "bad" : to.rates.errorsPerMin >= 50 ? "warn" : ""
      }
    ];
    kpiRow.innerHTML = "";
    kpis.forEach(function (it) {
      var c = el("div", "card");
      var valColor = it.cls === "bad" ? "color:var(--bad)" : it.cls === "warn" ? "color:var(--warn)" :
        it.cls === "good" ? "color:var(--good2)" : "";
      c.innerHTML = '<div class="lbl">' + it.lbl + '</div>' +
        '<div class="val"' + (valColor ? ' style="' + valColor + '"' : "") + '>' + it.val + '</div>' +
        '<div class="foot">' + it.foot + '</div>';
      kpiRow.appendChild(c);
    });

    var pts = hist.trafficReq.length;
    $("trafficChartHint").textContent = pts > 1 ? "· " + pts + " pts" : "· collecting…";
    drawChart($("chartTraffic"), [
      { data: hist.trafficReq, color: "#22d3ee", label: "Req/min" },
      { data: hist.trafficErr, color: "#ef4444", label: "Err/min" },
      { data: hist.trafficUniqueIps, color: "#a78bfa", label: "Unique IPs/min" }
    ]);
    $("legendTraffic").innerHTML =
      '<span style="color:#22d3ee">Req/min</span>' +
      '<span style="color:#ef4444">Errors/min</span>' +
      '<span style="color:#a78bfa">Unique origins/min</span>';

    fillTrafficIpTable(to.topIps || []);
    fillTrafficPathTable(to.byPath || []);
    renderTrafficFeed(to.recent || []);
  }

  function fillTrafficIpTable(rows) {
    var tb = document.querySelector("#trafficIpTable tbody"); tb.innerHTML = "";
    if (!rows || !rows.length) {
      var tr = el("tr"); var td = el("td", null, "No client origins yet");
      td.colSpan = 3; td.style.color = "var(--dim)"; tr.appendChild(td); tb.appendChild(tr); return;
    }
    rows.slice(0, 10).forEach(function (r) {
      var share = r.sharePercent != null ? r.sharePercent : 0;
      var color = share >= 70 ? "var(--bad)" : share >= 40 ? "var(--warn)" : "var(--text)";
      var tr = el("tr");
      tr.innerHTML = '<td>' + esc(r.ip) + '</td>' +
        '<td class="num">' + fmtNum(r.count) + '</td>' +
        '<td class="num" style="color:' + color + '">' + share.toFixed(0) + '%</td>';
      tb.appendChild(tr);
    });
  }

  function fillTrafficPathTable(rows) {
    var tb = document.querySelector("#trafficPathTable tbody"); tb.innerHTML = "";
    if (!rows || !rows.length) {
      var tr = el("tr"); var td = el("td", null, "No paths yet");
      td.colSpan = 4; td.style.color = "var(--dim)"; tr.appendChild(td); tb.appendChild(tr); return;
    }
    rows.slice(0, 15).forEach(function (r) {
      var errPct = r.count > 0 ? (r.errors / r.count) * 100 : 0;
      var tr = el("tr");
      tr.innerHTML = '<td>' + esc(r.label) + '</td>' +
        '<td class="num">' + fmtNum(r.count) + '</td>' +
        '<td class="num">' + (r.errors ? '<span style="color:var(--bad)">' + r.errors + '</span>' : "0") +
        (errPct > 0 ? '<span class="err-bar" style="width:' + Math.min(40, errPct) + 'px"></span>' : "") + '</td>' +
        '<td class="num">' + (r.avgMs ? r.avgMs.toFixed(0) + "ms" : "—") + "</td>";
      tb.appendChild(tr);
    });
  }

  function renderTrafficFeed(events) {
    var feed = $("trafficFeed");
    $("trafficFeedHint").textContent = events && events.length ? "· newest first · errors prioritized" : "";
    if (!events || !events.length) {
      feed.innerHTML = '<div class="empty">No events yet.</div>';
      return;
    }
    var html = "";
    events.forEach(function (e) {
      var label = e.kind === "rate_limited" ? "429" : e.kind;
      var right = [];
      if (e.source) right.push(esc(e.source));
      if (e.status) right.push(e.status);
      if (e.uaClass) right.push(esc(e.uaClass));
      if (e.ip) right.push(esc(e.ip));
      if (e.durationMs != null) right.push(Math.round(e.durationMs) + "ms");
      var desc = (e.method ? esc(e.method) + " " : "") + esc(e.path);
      if (e.message) desc += ' <span class="muted">· ' + esc(e.message) + '</span>';
      html += '<div class="feed-row">' +
        '<span class="time">' + fmtClock(e.ts) + '</span>' +
        '<span class="tag ' + esc(e.kind) + '">' + esc(label) + '</span>' +
        '<span class="desc">' + desc + '</span>' +
        '<span class="meta">' + right.join(" · ") + '</span>' +
        '</div>';
    });
    feed.innerHTML = html;
  }

  function renderCapacity(m) {
    var c = m.capacity;
    $("capacityCard").innerHTML =
      '<div class="lbl">Recommended server (based on current load)</div>' +
      '<div class="rec">' +
      '<div class="rec-item"><div class="n">' + c.suggestedVcpu + '</div><div class="t">vCPU</div></div>' +
      '<div class="rec-item"><div class="n">' + c.suggestedRamGb + ' GB</div><div class="t">RAM</div></div>' +
      '<div class="rec-item"><div class="n">' + c.suggestedDiskGb + ' GB</div><div class="t">Disk (30d headroom)</div></div>' +
      (c.bytesPerSwap ? '<div class="rec-item"><div class="n">' + fmtBytes(c.bytesPerSwap) + '</div><div class="t">Per swap (disk)</div></div>' : "") +
      '</div><ul>' + c.notes.map(function (n) { return "<li>" + n + "</li>"; }).join("") + '</ul>';
  }

  function render(m) {
    $("hostMeta").textContent =
      m.system.cpuModel + " · " + m.system.cpuCount + " CPU · Node " + m.process.nodeVersion;
    renderAlerts(m);
    renderHero(m);
    renderChain(m);
    renderFleet(m);
    renderKpis(m);
    renderRpcBudget(m);
    renderCharts(m);
    renderExplorer(m);
    renderWorkers(m);
    renderStorageLine(m);
    renderPipeline(m);
    renderSwaps(m);
    renderTraffic(m);
    renderTreasury(m);
    renderData(m);
    renderInfra(m);
    renderPeaks(m);
    renderCapacity(m);
    prev = m;
  }

  function setLive(ok, text) {
    var el = $("live");
    el.className = "live " + (ok ? "ok" : "bad");
    $("liveText").textContent = text;
  }

  // --- Receipt backfill kill-switch -----------------------------------------
  // Opens OFF and is corrected from /controls.json (reflects meta/env) on first poll.
  var rcState = { available: false, enabled: false, busy: false, lastError: "" };

  function renderReceiptControl() {
    var box = $("receiptControl");
    if (!box) return;
    if (!rcState.available) { box.style.display = "none"; return; }
    box.style.display = "flex";
    box.className = "receipt-control" + (rcState.enabled ? "" : " off");
    var sub = rcState.enabled
      ? "Backfilling gas / fee / status for indexed transactions. Turn off to immediately stop all eth_getBlockReceipts calls (halves RPC usage). Existing data is kept."
      : "Off — saves RPC budget by making no eth_getBlockReceipts calls. Block/tx/log/transfer indexing is unaffected. Turn on before production once the RPC budget allows; stays off across restarts until then.";
    if (rcState.lastError) sub += ' <span style="color:#fca5a5">· ' + esc(rcState.lastError) + "</span>";
    box.innerHTML =
      '<div class="rc-info"><div class="rc-title">Receipt backfill ' +
        (rcState.enabled
          ? '<span style="color:var(--good2)">ON</span>'
          : '<span style="color:var(--warn)">OFF</span>') +
        (rcState.busy ? ' <span style="color:var(--dim)">· saving…</span>' : '') +
        '</div><div class="rc-sub">' + sub + '</div></div>' +
      '<label class="switch"><input type="checkbox" id="rcToggle"' +
        (rcState.enabled ? ' checked' : '') + (rcState.busy ? ' disabled' : '') +
        ' /><span class="slider"></span></label>';
    var toggle = $("rcToggle");
    if (toggle) toggle.addEventListener("change", function () { setReceiptEnabled(toggle.checked); });
  }

  function fetchReceiptControl() {
    var opsStamp = opsPollStamp();
    fetch("controls.json", { cache: "no-store" })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (j) {
        if (!j) return;
        noteControlsEditability(j);
        notePruneControl(j);
        // A panel bug must not take the kill-switches down with it.
        try { if (opsPollCurrent(opsStamp)) noteOpsNotify(j); } catch (e) { renderOpsNotifyBroken(e); }
        if (!j.receiptBackfill) return;
        rcState.available = !!j.receiptBackfill.available;
        if (!rcState.busy) rcState.enabled = !!j.receiptBackfill.enabled;
        renderReceiptControl();
      })
      .catch(function () { /* leave last known state */ });
  }

  function setReceiptEnabled(enabled) {
    rcState.busy = true; rcState.enabled = enabled; renderReceiptControl();
    opsFetch("controls/receipt-backfill", {
      method: "POST", cache: "no-store",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: enabled })
    })
      .then(function (r) {
        if (r.ok) return r.json();
        // Surface the server's own sentence (401 unauthorized / 403 reason) next
        // to the switch instead of a bare status code.
        return r.json().catch(function () { return {}; }).then(function (j) {
          throw new Error((j && j.error) || ("HTTP " + r.status));
        });
      })
      .then(function (j) {
        rcState.enabled = !!(j.receiptBackfill ? j.receiptBackfill.enabled : j.enabled);
        rcState.lastError = "";
      })
      .catch(function (e) { rcState.enabled = !enabled; rcState.lastError = e.message || String(e); }) // revert optimistic flip on failure
      .then(function () { rcState.busy = false; renderReceiptControl(); });
  }

  // --- Explorer storage line (Explorer Plan A, design §7) --------------------
  // The server composes the line (explorerStorage.ts); the page only shows it,
  // tinted by the worst signal it carries. Hidden while there is no record
  // (an explorer build without the partition manager). Proposed copy.
  function renderStorageLine(m) {
    var box = $("storageLine");
    if (!box) return;
    var st = m && m.explorer ? m.explorer.storage : null;
    if (!st || !st.line) { box.style.display = "none"; return; }
    var issues = st.issues || [];
    var bad = issues.some(function (i) { return i.level === "critical"; });
    var warn = !bad && (issues.length > 0 || !st.fresh);
    box.className = "storage-line" + (bad ? " bad" : warn ? " warn" : "");
    box.textContent = st.line;
    box.style.display = "block";
  }

  // --- Explorer prune kill-switch (owner ruling O9) -------------------------
  // The receipt switch's twin: opens OFF, corrected from /controls.json.
  // Sub-line copy is the owner-ruling default.
  var pcState = { available: false, enabled: false, busy: false, lastError: "" };

  function renderPruneControl() {
    var box = $("pruneControl");
    if (!box) return;
    if (!pcState.available) { box.style.display = "none"; return; }
    box.style.display = "flex";
    box.className = "receipt-control" + (pcState.enabled ? "" : " off");
    var sub = pcState.enabled
      ? "Deleting explorer logs, transfers and transactions older than the retention window, in lag-gated chunks. Turn off to pause a drain at its next chunk; pruned rows are re-derivable from the archive node."
      : "Off — no retention deletes run, so the explorer history tables keep growing. Stays off across restarts until turned back on.";
    if (pcState.lastError) sub += ' <span style="color:#fca5a5">· ' + esc(pcState.lastError) + "</span>";
    box.innerHTML =
      '<div class="rc-info"><div class="rc-title">Explorer retention pruner ' +
        (pcState.enabled
          ? '<span style="color:var(--good2)">ON</span>'
          : '<span style="color:var(--warn)">OFF</span>') +
        (pcState.busy ? ' <span style="color:var(--dim)">· saving…</span>' : '') +
        '</div><div class="rc-sub">' + sub + '</div></div>' +
      '<label class="switch"><input type="checkbox" id="pcToggle"' +
        (pcState.enabled ? ' checked' : '') + (pcState.busy ? ' disabled' : '') +
        ' /><span class="slider"></span></label>';
    var toggle = $("pcToggle");
    if (toggle) toggle.addEventListener("change", function () { setPruneEnabled(toggle.checked); });
  }

  function notePruneControl(j) {
    if (!j || !j.explorerPrune) return;
    pcState.available = !!j.explorerPrune.available;
    if (!pcState.busy) pcState.enabled = !!j.explorerPrune.enabled;
    renderPruneControl();
  }

  function setPruneEnabled(enabled) {
    pcState.busy = true; pcState.enabled = enabled; renderPruneControl();
    opsFetch("controls/explorer-prune", {
      method: "POST", cache: "no-store",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: enabled })
    })
      .then(function (r) {
        if (r.ok) return r.json();
        return r.json().catch(function () { return {}; }).then(function (j) {
          throw new Error((j && j.error) || ("HTTP " + r.status));
        });
      })
      .then(function (j) {
        pcState.enabled = !!(j.explorerPrune ? j.explorerPrune.enabled : j.enabled);
        pcState.lastError = "";
      })
      .catch(function (e) { pcState.enabled = !enabled; pcState.lastError = e.message || String(e); })
      .then(function () { pcState.busy = false; renderPruneControl(); });
  }

  // --- Ops pages: Status + Configure (owner rulings O1/O2/O5/O8/O11) ---------
  // Rides the 3 s /controls.json fetch above. Every string below is the
  // owner-ruling default copy (O1, 2026-09-30) unless the server supplies it.
  //
  // Secrets: the server only ever sends the masked config (last 4, host, public
  // ids; the Telegram chat id in full, O5). A webhook URL or bot token exists in
  // this page only while the operator types it into a password input; it is
  // read inside opsBuildPatch for the one POST and the inputs are emptied when
  // the save succeeds. Placeholders carry the masked form, never a value.
  var OPS_HINT_ENV = 'Values come from backend/.env; saving here overrides them until Reset.';
  var OPS_HINT_CHANNELS = 'Adding or removing a destination re-pages any still-active critical to the new set within about a minute.';
  var OPS_HINT_LOCKED = 'Set MONITOR_INGEST_TOKEN on the indexer box to edit here; env-only until then.';
  var OPS_HINT_MISMATCH = 'A saved secret does not open with this box’s key, so env applies — re-enter secrets, or Reset to env.';
  var OPS_TEST_LIMITED = 'One test per 10 seconds — try again shortly.';
  var OPS_ABSENT = 'This monitor build does not report ops paging (no opsNotify in /controls.json). Paging, if any, follows backend/.env.';
  var OPS_UNWIRED = 'Ops paging is not wired in this process.';
  // The second click of a double-click on Reset lands where Confirm is drawn,
  // and a reset deletes the only copy of a dashboard-saved secret. Confirm is
  // inert for OPS_RESET_ARM_MS after arming (longer than a double-click), never
  // takes a click that is part of a multi-click run, and the arm lapses.
  var OPS_RESET_ARM_MS = 800;
  var OPS_RESET_LAPSE_MS = 10000;
  var onState = {
    kind: '', view: null, editable: false, editableReason: '',
    base: null, dirty: false, busy: '',
    clear: { discord: false, telegram: false },
    typed: { discord: false, telegram: false },
    placeholders: { discord: '', telegram: '' },
    resetArmed: false, resetReady: false, resetArmedAt: 0, resetGen: 0,
    writeEpoch: 0, pollSeq: 0, pollApplied: 0,
    msg: '', msgTone: '', testMsg: '', testTone: '',
    fieldsKey: '', actionsKey: ''
  };

  function opsIsArr(x) { return Object.prototype.toString.call(x) === '[object Array]'; }
  function opsVal(id) {
    var i = $(id);
    if (!i || typeof i.value !== 'string') return '';
    return i.value.trim();
  }
  function opsChecked(id) { var i = $(id); return !!(i && i.checked === true); }
  function opsChannelName(fmt) {
    var names = { discord: 'Discord', telegram: 'Telegram', slack: 'Slack', ntfy: 'ntfy', generic: 'Webhook', log: 'Log' };
    return names[fmt] || String(fmt || 'destination');
  }
  function opsSource(v) {
    var c = v.config || {};
    return (v.source || c.source) === 'meta' ? 'meta' : 'env';
  }
  function opsKeyStatus(v) {
    var c = v.config || {};
    return v.keyStatus || c.keyStatus || '';
  }

  // The server builds the opsNotify view of /controls.json before it awaits the
  // reply's other reads, so a poll sent before a save or reset landed can be
  // answered after it with the pre-write config; a clean form would re-base on
  // that and the next save would send the old switches. writeEpoch moves when
  // a write is sent and again when its reply lands, and a poll's reply counts
  // only if no write moved it since the poll went out and no later poll's reply
  // has already been applied.
  function opsPollStamp() {
    onState.pollSeq += 1;
    return { seq: onState.pollSeq, epoch: onState.writeEpoch };
  }
  function opsPollCurrent(stamp) {
    if (!stamp || stamp.epoch !== onState.writeEpoch || stamp.seq < onState.pollApplied) return false;
    onState.pollApplied = stamp.seq;
    return true;
  }
  function opsWritePost(path, body) {
    onState.writeEpoch += 1;
    return opsFetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: body
    }).then(
      function (r) { onState.writeEpoch += 1; return opsReadJson(r); },
      function (e) { onState.writeEpoch += 1; throw e; }
    );
  }

  function noteOpsNotify(j) {
    var v = j ? j.opsNotify : null;
    if (v && typeof v === 'object' && v.config && typeof v.config === 'object') {
      onState.kind = 'full';
      onState.view = v;
    } else {
      onState.kind = v && typeof v === 'object' ? 'unwired' : 'absent';
      onState.view = null;
    }
    var view = onState.view;
    onState.editable = view && typeof view.editable === 'boolean' ? view.editable : !!(j && j.editable === true);
    onState.editableReason = (view && view.editableReason) || (j && j.editableReason) || '';
    renderOpsNotify();
  }

  function renderOpsNotifyBroken(e) {
    var box = $('opsNotifyStatus');
    if (box) box.innerHTML = '<div class="lbl">Status</div><div class="swap-empty">Panel failed to render: ' + esc(e && e.message ? e.message : String(e)) + '</div>';
  }

  // Status always follows the latest snapshot. Fields and actions are rebuilt
  // only while the form is clean and idle: a refresh must never overwrite what
  // the operator is typing.
  function renderOpsNotify() {
    var statusBox = $('opsNotifyStatus');
    var fieldsBox = $('opsNotifyFields');
    var actionsBox = $('opsNotifyActions');
    if (!statusBox || !fieldsBox || !actionsBox) return;
    if (onState.kind !== 'full') {
      var text = onState.kind === 'unwired' ? OPS_UNWIRED : OPS_ABSENT;
      statusBox.innerHTML = '<div class="lbl">Status</div><div class="swap-empty">' + esc(text) + '</div>';
      fieldsBox.innerHTML = '<div class="ops-hint">Nothing to configure here.</div>';
      actionsBox.innerHTML = '';
      onState.base = null; onState.dirty = false;
      onState.fieldsKey = ''; onState.actionsKey = '';
      return;
    }
    statusBox.innerHTML = opsStatusHtml(onState.view);
    if (onState.dirty || onState.busy) return;
    renderOpsFields();
    renderOpsActions();
  }

  function opsStatusHtml(v) {
    var c = v.config || {};
    var on = v.enabled === true;
    var pills = pill(on ? 'good' : 'warn', on ? 'Paging on' : 'Paging off');
    if (!onState.editable) pills += pill('info', 'env-only');
    if (v.configPending === true) pills += pill('info', 'change applies after this pass');
    var rows = opsIsArr(v.channels) ? v.channels : [];
    var chips = rows.map(opsChannelChip).join('');
    if (!rows.length) chips = pill('', v.format === 'log' ? 'log dry run · no destination' : 'no destination');
    var failures = rows.filter(function (r) {
      return r && r.lastResult && r.lastResult.ok === false && r.lastResult.detail;
    }).map(function (r) {
      return '<div class="ops-hint">' + esc(opsChannelName(r.format)) + ': ' + esc(r.lastResult.detail) + '</div>';
    }).join('');
    var src = opsSource(v) === 'meta' ? 'dashboard' : 'env';
    var rec = c.record && typeof c.record === 'object' ? c.record : null;
    if (src === 'dashboard' && rec && rec.updatedAt) src += ' · saved ' + fmtAgo(rec.updatedAt);
    else if (src === 'env' && rec) src += ' · a saved record exists but does not apply';
    var ks = opsKeyStatus(v);
    var keyHtml = ks === 'mismatch' ? '<span style="color:var(--bad)">re-enter secrets</span>'
      : ks === 'ok' ? 'ok'
      : ks === 'none' ? 'none · secrets cannot be stored here'
      : '—';
    var active = opsIsArr(v.active) ? v.active.length : 0;
    if (typeof v.activeOmitted === 'number') active += v.activeOmitted;
    var lastPage = v.lastSentAt ? fmtClock(v.lastSentAt) + ' · ' + fmtAgo(v.lastSentAt) : 'never';
    var heartbeat = v.heartbeat === true || c.heartbeat === true;
    return '<div class="lbl">Status</div>' +
      '<div class="pills">' + pills + '</div>' +
      '<div class="pills" style="margin-top:10px">' + chips + '</div>' + failures +
      '<dl class="kv" style="margin-top:14px">' +
        kv('Source', esc(src)) +
        kv('Key', keyHtml) +
        kv('Last page', esc(lastPage)) +
        kv('Last error', v.lastSendError ? '<span style="color:var(--bad)">' + esc(v.lastSendError) + '</span>' : '—') +
        kv('Active criticals', fmtNum(active)) +
        kv('Suppressed this hour', fmtNum(typeof v.suppressedThisHour === 'number' ? v.suppressedThisHour : 0)) +
        kv('Heartbeat', (heartbeat ? 'on' : 'off') + ' · set in .env') +
      '</dl>';
  }

  function opsChannelChip(r) {
    if (!r || typeof r !== 'object') return '';
    var res = r.lastResult && typeof r.lastResult === 'object' ? r.lastResult : null;
    var tone = !res ? 'info' : res.ok === true ? 'good' : 'bad';
    var word = !res ? 'no sends yet'
      : (res.ok === true ? 'ok' : 'failed' + (res.status ? ' ' + res.status : '')) + (res.at ? ' · ' + fmtAgo(res.at) : '');
    return pill(tone, esc(opsChannelName(r.format)) + ' · ' + esc(r.targetHost || '?') + ' · ' + esc(word));
  }

  function opsDiscordPlaceholder(dc, envSrc) {
    if (!dc.set) return 'Paste a Discord webhook URL';
    var parts = ['webhook' + (dc.webhookId ? ' ' + dc.webhookId : '')];
    if (dc.last4) parts.push('#…' + dc.last4);
    if (dc.host) parts.push(dc.host);
    if (envSrc) parts.push('from .env');
    return parts.join(' · ');
  }
  function opsTelegramPlaceholder(tg, envSrc) {
    if (!tg.set) return 'Paste a BotFather bot token';
    return (tg.botId || 'bot') + ':…' + (tg.last4 || '') + (envSrc ? ' · from .env' : '');
  }

  function opsErrHtml(slot) {
    return '<div class="ops-err" id="onErr' + slot + '"></div>';
  }

  function renderOpsFields() {
    var v = onState.view;
    var c = v.config;
    var cc = c.channels && typeof c.channels === 'object' ? c.channels : {};
    var dc = cc.discord && typeof cc.discord === 'object' ? cc.discord : {};
    var tg = cc.telegram && typeof cc.telegram === 'object' ? cc.telegram : {};
    var envSrc = opsSource(v) === 'env';
    var key = JSON.stringify([c, envSrc, opsKeyStatus(v), onState.editable, onState.editableReason]);
    if (key === onState.fieldsKey) return;
    var box = $('opsNotifyFields');
    if (!box) return;
    onState.fieldsKey = key;
    onState.clear = { discord: false, telegram: false };
    onState.typed = { discord: false, telegram: false };
    onState.placeholders = { discord: opsDiscordPlaceholder(dc, envSrc), telegram: opsTelegramPlaceholder(tg, envSrc) };
    onState.base = {
      envSrc: envSrc,
      enabled: c.enabled === true,
      remindHours: typeof c.remindHours === 'number' ? String(c.remindHours) : '',
      dcEnabled: dc.enabled === true,
      tgEnabled: tg.enabled === true,
      chatId: typeof tg.chatId === 'string' ? tg.chatId : ''
    };
    // Clear removes a STORED secret; an env value cannot be cleared from here.
    var canClearDc = !envSrc && dc.set === true;
    var canClearTg = !envSrc && tg.set === true;
    var lines = '';
    if (!onState.editable) lines += '<div class="ops-lock">' + esc(onState.editableReason || OPS_HINT_LOCKED) + '</div>';
    if (opsKeyStatus(v) === 'mismatch') lines += '<div class="ops-lock">' + esc(OPS_HINT_MISMATCH) + '</div>';
    if (envSrc) lines += '<div class="ops-hint">' + esc(OPS_HINT_ENV) + '</div>';
    box.innerHTML = lines +
      '<div class="ops-row">' +
        '<div class="ops-row-head"><span class="name">Paging</span>' +
          '<label class="switch" title="Master switch"><input type="checkbox" id="onEnabled" /><span class="slider"></span></label></div>' +
        opsErrHtml('Enabled') +
      '</div>' +
      '<div class="ops-row">' +
        '<div class="ops-row-head"><span class="name">Discord</span>' +
          '<label class="ops-check"><input type="checkbox" id="onDcOn" /> page this channel</label></div>' +
        '<div class="ops-field"><input type="password" class="ops-input" id="onDcUrl" autocomplete="new-password" spellcheck="false"' +
          ' placeholder="' + esc(onState.placeholders.discord) + '" />' +
          (canClearDc ? '<button type="button" class="ops-btn ghost" id="onDcClear">Clear</button>' : '') + '</div>' +
        opsErrHtml('Discord') +
      '</div>' +
      '<div class="ops-row">' +
        '<div class="ops-row-head"><span class="name">Telegram</span>' +
          '<label class="ops-check"><input type="checkbox" id="onTgOn" /> page this chat</label></div>' +
        '<div class="ops-field"><span class="ops-lbl">Bot token</span><input type="password" class="ops-input" id="onTgToken" autocomplete="new-password" spellcheck="false"' +
          ' placeholder="' + esc(onState.placeholders.telegram) + '" />' +
          (canClearTg ? '<button type="button" class="ops-btn ghost" id="onTgClear">Clear</button>' : '') + '</div>' +
        opsErrHtml('Telegram') +
        '<div class="ops-field"><span class="ops-lbl">Chat id</span><input type="text" class="ops-input" id="onTgChat" inputmode="numeric" autocomplete="off" spellcheck="false" placeholder="e.g. -1001234567890" /></div>' +
        opsErrHtml('Chat') +
      '</div>' +
      '<div class="ops-row">' +
        '<div class="ops-field" style="margin-top:0"><span class="ops-lbl">Remind every</span>' +
          '<input type="number" class="ops-input sm" id="onRemind" min="1" max="168" step="1" />' +
          '<span class="ops-lbl">hours while a critical persists (1–168)</span></div>' +
        opsErrHtml('Remind') +
        '<div class="ops-hint">' + esc(OPS_HINT_CHANNELS) + '</div>' +
      '</div>';
    // Values go in as properties, never as markup attributes.
    var b = onState.base;
    var wire = function (id, prop, value, evt, fn) {
      var i = $(id);
      if (!i) return;
      if (prop) i[prop] = value;
      i.disabled = !onState.editable;
      i[evt] = fn;
    };
    wire('onEnabled', 'checked', b.enabled, 'onchange', opsNoteInput);
    wire('onDcOn', 'checked', b.dcEnabled, 'onchange', opsNoteInput);
    wire('onTgOn', 'checked', b.tgEnabled, 'onchange', opsNoteInput);
    wire('onDcUrl', 'value', '', 'oninput', opsNoteInput);
    wire('onTgToken', 'value', '', 'oninput', opsNoteInput);
    wire('onTgChat', 'value', b.chatId, 'oninput', opsNoteInput);
    wire('onRemind', 'value', b.remindHours, 'oninput', opsNoteInput);
    if (canClearDc) wire('onDcClear', '', null, 'onclick', function () { opsToggleClear('discord'); });
    if (canClearTg) wire('onTgClear', '', null, 'onclick', function () { opsToggleClear('telegram'); });
  }

  function opsTestChannels(v) {
    var out = [];
    (opsIsArr(v.channels) ? v.channels : []).forEach(function (r) {
      if (r && (r.format === 'discord' || r.format === 'telegram') && out.indexOf(r.format) < 0) out.push(r.format);
    });
    return out;
  }
  function opsHasRecord(v) {
    var c = v.config || {};
    return opsSource(v) === 'meta' || !!(c.record && typeof c.record === 'object');
  }

  function renderOpsActions() {
    var v = onState.view;
    var box = $('opsNotifyActions');
    if (!v || !box) return;
    var tests = opsTestChannels(v);
    var hasRecord = opsHasRecord(v);
    if (!hasRecord && onState.resetArmed && onState.busy !== 'reset') opsDisarmReset();
    var key = JSON.stringify([tests, v.enabled === true, hasRecord, onState.editable, onState.busy, onState.resetArmed,
      onState.resetReady, onState.dirty, onState.msg, onState.msgTone, onState.testMsg, onState.testTone]);
    if (key === onState.actionsKey) return;
    onState.actionsKey = key;
    var locked = !onState.editable || !!onState.busy;
    var dis = locked ? ' disabled' : '';
    var testDis = locked || v.enabled !== true ? ' disabled' : '';
    var html = '<button type="button" class="ops-btn" id="onSave"' + dis + '>' + (onState.busy === 'save' ? 'Saving…' : 'Save') + '</button>';
    if (tests.length === 2) {
      html += '<button type="button" class="ops-btn ghost" id="onTestDiscord"' + testDis + '>Send test · Discord</button>' +
        '<button type="button" class="ops-btn ghost" id="onTestTelegram"' + testDis + '>Send test · Telegram</button>';
    } else {
      html += '<button type="button" class="ops-btn ghost" id="onTest"' + testDis + '>Send test</button>';
    }
    if (hasRecord && onState.resetArmed) {
      html += '<button type="button" class="ops-btn danger" id="onResetConfirm"' + (locked || !onState.resetReady ? ' disabled' : '') + '>Confirm reset</button>' +
        '<button type="button" class="ops-btn ghost" id="onResetCancel"' + (onState.busy ? ' disabled' : '') + '>Cancel</button>';
    } else if (hasRecord) {
      html += '<button type="button" class="ops-btn ghost" id="onReset"' + dis + '>Reset to env</button>';
    }
    if (onState.dirty) html += '<span class="ops-dirty">Unsaved changes</span>';
    box.innerHTML = '<div class="ops-actions">' + html + '</div>' +
      '<div class="ops-msg ' + esc(onState.msgTone) + '" id="onMsg">' + esc(onState.msg) + '</div>' +
      '<div class="ops-msg ' + esc(onState.testTone) + '" id="onTestMsg">' + esc(onState.testMsg) + '</div>';
    var wire = function (id, fn) { var btn = $(id); if (btn) btn.onclick = fn; };
    wire('onSave', opsSave);
    if (tests.length === 2) {
      wire('onTestDiscord', function () { opsSendTest('discord'); });
      wire('onTestTelegram', function () { opsSendTest('telegram'); });
    } else {
      wire('onTest', function () { opsSendTest(''); });
    }
    if (hasRecord && onState.resetArmed) {
      wire('onResetConfirm', opsConfirmReset);
      wire('onResetCancel', function () { opsDisarmReset(); renderOpsActions(); });
    } else if (hasRecord) {
      wire('onReset', opsArmReset);
    }
  }

  function opsArmReset() {
    if (onState.busy || !onState.editable) return;
    onState.resetGen += 1;
    var gen = onState.resetGen;
    onState.resetArmed = true;
    onState.resetReady = false;
    onState.resetArmedAt = Date.now();
    onState.msg = '';
    setTimeout(function () {
      if (onState.resetGen !== gen || !onState.resetArmed) return;
      onState.resetReady = true;
      renderOpsActions();
    }, OPS_RESET_ARM_MS);
    setTimeout(function () {
      if (onState.resetGen !== gen || !onState.resetArmed || onState.busy) return;
      opsDisarmReset();
      renderOpsActions();
    }, OPS_RESET_LAPSE_MS);
    renderOpsActions();
  }
  function opsDisarmReset() {
    onState.resetGen += 1;
    onState.resetArmed = false;
    onState.resetReady = false;
    onState.resetArmedAt = 0;
  }

  function opsFormDirty() {
    var b = onState.base;
    if (!b) return false;
    if (onState.clear.discord || onState.clear.telegram) return true;
    return opsChecked('onEnabled') !== b.enabled ||
      opsChecked('onDcOn') !== b.dcEnabled ||
      opsChecked('onTgOn') !== b.tgEnabled ||
      opsVal('onRemind') !== b.remindHours ||
      opsVal('onTgChat') !== b.chatId ||
      opsVal('onDcUrl') !== '' ||
      opsVal('onTgToken') !== '';
  }

  function opsNoteInput() {
    // A pasted destination switches its channel on: a stored but disabled
    // secret pages nobody, which is never what a paste means.
    var pairs = [['discord', 'onDcUrl', 'onDcOn'], ['telegram', 'onTgToken', 'onTgOn']];
    pairs.forEach(function (p) {
      var has = opsVal(p[1]) !== '';
      if (has && !onState.typed[p[0]]) { var cb = $(p[2]); if (cb) cb.checked = true; }
      onState.typed[p[0]] = has;
    });
    onState.dirty = opsFormDirty();
    renderOpsActions();
  }

  function opsToggleClear(ch) {
    var ids = ch === 'discord' ? ['onDcUrl', 'onDcOn', 'onDcClear', 'dcEnabled'] : ['onTgToken', 'onTgOn', 'onTgClear', 'tgEnabled'];
    var next = !onState.clear[ch];
    onState.clear[ch] = next;
    onState.typed[ch] = false;
    var input = $(ids[0]), cb = $(ids[1]), btn = $(ids[2]);
    if (input) {
      input.value = '';
      input.disabled = next || !onState.editable;
      input.placeholder = next ? 'Removed when you Save' : onState.placeholders[ch];
    }
    if (cb) cb.checked = next ? false : !!(onState.base && onState.base[ids[3]]);
    if (btn) btn.textContent = next ? 'Keep' : 'Clear';
    onState.dirty = opsFormDirty();
    renderOpsActions();
  }

  var OPS_ERR_SLOTS = ['Enabled', 'Discord', 'Telegram', 'Chat', 'Remind'];
  function opsSlotFor(field) {
    var f = typeof field === 'string' ? field : '';
    if (f === 'enabled') return 'Enabled';
    if (f === 'remindHours') return 'Remind';
    if (f === 'telegram.chatId') return 'Chat';
    if (f === 'discord' || f.indexOf('discord.') === 0) return 'Discord';
    if (f === 'telegram' || f.indexOf('telegram.') === 0) return 'Telegram';
    return '';
  }
  function opsSetError(slot, text) {
    var el = $('onErr' + slot);
    if (el) el.textContent = text;
  }
  function opsClearErrors() {
    OPS_ERR_SLOTS.forEach(function (slot) { var el = $('onErr' + slot); if (el) el.textContent = ''; });
  }
  function opsSetMsg(text, tone) { onState.msg = text; onState.msgTone = tone || ''; renderOpsActions(); }
  function opsReadJson(r) {
    return r.json().catch(function () { return {}; }).then(function (j) {
      return { ok: !!r.ok, status: r.status, j: j && typeof j === 'object' ? j : {} };
    });
  }

  // Patch semantics: an omitted field keeps the stored value, "" clears it, a
  // string replaces it. With env in force the record starts empty and replaces
  // env wholesale, so every switch the operator sees is sent as shown.
  function opsBuildPatch() {
    var b = onState.base;
    var body = {};
    var any = false;
    var en = opsChecked('onEnabled');
    if (b.envSrc || en !== b.enabled) { body.enabled = en; any = any || en !== b.enabled; }
    // A number input reads back "" for unparseable text, so "" is refused here
    // rather than sent (the server would take it as "restore the env value").
    var rhInput = $('onRemind');
    var rh = opsVal('onRemind');
    var badInput = !!(rhInput && rhInput.validity && rhInput.validity.badInput === true);
    if (badInput || rh !== b.remindHours) {
      var n = rh === '' ? NaN : Number(rh);
      if (badInput || !(Math.floor(n) === n && n >= 1 && n <= 168)) {
        return { error: { slot: 'Remind', text: 'Remind hours must be a whole number from 1 to 168.' } };
      }
      body.remindHours = n;
      any = true;
    }
    var dc = {};
    var dcAny = false;
    var dcOn = opsChecked('onDcOn');
    if (b.envSrc || dcOn !== b.dcEnabled) { dc.enabled = dcOn; dcAny = true; any = any || dcOn !== b.dcEnabled; }
    if (onState.clear.discord) { dc.webhookUrl = ''; dcAny = true; any = true; }
    else if (opsVal('onDcUrl') !== '') { dc.webhookUrl = opsVal('onDcUrl'); dcAny = true; any = true; }
    if (dcAny) body.discord = dc;
    var tg = {};
    var tgAny = false;
    var tgOn = opsChecked('onTgOn');
    if (b.envSrc || tgOn !== b.tgEnabled) { tg.enabled = tgOn; tgAny = true; any = any || tgOn !== b.tgEnabled; }
    if (onState.clear.telegram) { tg.botToken = ''; tgAny = true; any = true; }
    else if (opsVal('onTgToken') !== '') { tg.botToken = opsVal('onTgToken'); tgAny = true; any = true; }
    var chat = opsVal('onTgChat');
    if (chat !== b.chatId || (b.envSrc && chat !== '')) { tg.chatId = chat; tgAny = true; any = any || chat !== b.chatId; }
    if (tgAny) body.telegram = tg;
    return { body: body, any: any };
  }

  function opsWipeSecrets() {
    ['onDcUrl', 'onTgToken'].forEach(function (id) { var i = $(id); if (i) i.value = ''; });
    onState.typed = { discord: false, telegram: false };
  }

  function opsAdopt(j) {
    opsWipeSecrets();
    onState.dirty = false;
    onState.clear = { discord: false, telegram: false };
    onState.fieldsKey = '';
    var v = j && j.opsNotify;
    if (v && typeof v === 'object' && v.config && typeof v.config === 'object') {
      onState.kind = 'full';
      onState.view = v;
      if (typeof v.editable === 'boolean') onState.editable = v.editable;
      if (typeof v.editableReason === 'string') onState.editableReason = v.editableReason;
    }
  }

  function opsShowWriteError(res) {
    var j = res.j;
    var text = j.error || ('HTTP ' + res.status);
    if (j.platformCode !== undefined && j.platformCode !== null) text += ' (platform code ' + j.platformCode + ')';
    var slot = opsSlotFor(j.field);
    if (slot) {
      opsSetError(slot, text);
      opsSetMsg('Not saved — see the field above.', 'bad');
    } else {
      opsSetMsg(text, 'bad');
    }
  }

  function opsSave() {
    if (onState.busy || !onState.editable || !onState.base) return;
    opsClearErrors();
    var built = opsBuildPatch();
    if (built.error) { opsSetError(built.error.slot, built.error.text); opsSetMsg('Not saved — see the field above.', 'bad'); return; }
    if (!built.any) { opsSetMsg('Nothing to save.', ''); return; }
    var payload = JSON.stringify(built.body);
    built = null;
    opsDisarmReset();
    onState.busy = 'save';
    onState.msg = ''; onState.msgTone = '';
    renderOpsActions();
    opsWritePost('controls/ops-notify', payload)
      .then(function (res) {
        if (res.ok && res.j.ok === true) {
          opsAdopt(res.j);
          var changed = opsIsArr(res.j.changed) ? res.j.changed : [];
          onState.msg = changed.length ? 'Saved · ' + changed.join(', ') : 'Saved · no changes';
          onState.msgTone = 'good';
        } else {
          opsShowWriteError(res);
        }
      })
      .catch(function (e) { onState.msg = e && e.message ? e.message : String(e); onState.msgTone = 'bad'; })
      .then(function () { onState.busy = ''; renderOpsNotify(); renderOpsActions(); });
    payload = null;
  }

  function opsConfirmReset(ev) {
    if (onState.busy || !onState.editable || !onState.resetArmed || !onState.resetReady) return;
    if (Date.now() - onState.resetArmedAt < OPS_RESET_ARM_MS) return;
    if (ev && typeof ev.detail === 'number' && ev.detail > 1) return;
    opsClearErrors();
    onState.busy = 'reset';
    onState.msg = ''; onState.msgTone = '';
    renderOpsActions();
    opsWritePost('controls/ops-notify/reset', '{}')
      .then(function (res) {
        if (res.ok && res.j.ok === true) {
          opsAdopt(res.j);
          onState.msg = 'Reset · backend/.env applies again';
          onState.msgTone = 'good';
        } else {
          opsShowWriteError(res);
        }
      })
      .catch(function (e) { onState.msg = e && e.message ? e.message : String(e); onState.msgTone = 'bad'; })
      .then(function () { onState.busy = ''; opsDisarmReset(); renderOpsNotify(); renderOpsActions(); });
  }

  function opsDescribeTest(channels) {
    if (!opsIsArr(channels)) return '';
    return channels.map(function (ch) {
      if (!ch || typeof ch !== 'object') return '';
      var word = ch.ok === true ? 'ok' : 'failed' + (ch.status ? ' ' + ch.status : '') + (ch.detail ? ' (' + ch.detail + ')' : '');
      return opsChannelName(ch.format) + ' ' + word;
    }).filter(function (s) { return s; }).join(', ');
  }

  function opsSendTest(channel) {
    if (onState.busy || !onState.editable) return;
    opsDisarmReset();
    onState.busy = 'test';
    onState.testMsg = 'Sending test page…'; onState.testTone = '';
    renderOpsActions();
    opsFetch('controls/ops-notify/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(channel ? { channel: channel } : {})
    })
      .then(opsReadJson)
      .then(function (res) {
        var per = opsDescribeTest(res.j.channels);
        if (res.status === 429) {
          onState.testMsg = OPS_TEST_LIMITED; onState.testTone = 'bad';
        } else if (res.ok && res.j.ok === true) {
          onState.testMsg = 'Test sent' + (per ? ' · ' + per : ''); onState.testTone = 'good';
        } else {
          var text = res.j.detail || res.j.error || ('HTTP ' + res.status);
          onState.testMsg = 'Test failed · ' + text + (per ? ' · ' + per : ''); onState.testTone = 'bad';
        }
      })
      .catch(function (e) { onState.testMsg = e && e.message ? e.message : String(e); onState.testTone = 'bad'; })
      .then(function () { onState.busy = ''; renderOpsNotify(); renderOpsActions(); });
  }

  // Sidebar active state on scroll
  var navLinks = document.querySelectorAll(".nav a");
  window.addEventListener("scroll", function () {
    var sections = ["fleet","chain","rpcUsage","opsNotify","explorer","workers","pipeline","swaps","traffic","treasury","data","infra","peaks","capacity"];
    var current = sections[0];
    sections.forEach(function (id) {
      var sec = document.getElementById(id);
      if (sec && sec.getBoundingClientRect().top <= 120) current = id;
    });
    navLinks.forEach(function (a) {
      a.classList.toggle("active", a.getAttribute("href") === "#" + current);
    });
  });

  function seedHistory(points) {
    points.forEach(function (p) {
      push("cpu", p.cpuPercent);
      push("rss", p.rssMb);
      push("rpc", p.rpcPerMin);
      push("api", p.apiPerMin);
      push("swaps", p.swapsPerMin);
      push('liveBlocks', numOrNull(p.liveBlocksPerMin));
      push('replayBlocks', numOrNull(p.replayBlocksPerMin));
      push("loop", p.loopP99Ms);
      push("db", p.dbMb);
      push("swapAttempts", p.swapAttemptsPerMin != null ? p.swapAttemptsPerMin : 0);
      push("swapFailures", p.swapFailuresPerMin != null ? p.swapFailuresPerMin : 0);
      push("swapRateLimited", p.swapRateLimitedPerMin != null ? p.swapRateLimitedPerMin : 0);
      push("trafficReq", p.trafficReqPerMin != null ? p.trafficReqPerMin : 0);
      push("trafficErr", p.trafficErrPerMin != null ? p.trafficErrPerMin : 0);
      push("trafficUniqueIps", p.trafficUniqueIpsPerMin != null ? p.trafficUniqueIpsPerMin : 0);
      push("treasuryTotal", p.treasuryTotalUsd != null ? p.treasuryTotalUsd : 0);
      push("treasuryNative", p.treasuryNativeUsd != null ? p.treasuryNativeUsd : 0);
      push("treasuryNest", p.treasuryNestUsd != null ? p.treasuryNestUsd : 0);
    });
  }

  function boot() {
    fetch("metrics/history.json?hours=6", { cache: "no-store" })
      .then(function (r) { return r.ok ? r.json() : { points: [] }; })
      .then(function (h) {
        historyMeta = h;
        if (h.points && h.points.length) seedHistory(h.points);
        tick();
        setInterval(tick, 3000);
      })
      .catch(function () {
        tick();
        setInterval(tick, 3000);
      });
  }

  var metricsTickBusy = false;
  function tick() {
    if (metricsTickBusy) return; // don't pile up polls while a slow snapshot is in flight
    metricsTickBusy = true;
    fetch("metrics.json", { cache: "no-store" })
      .then(function (r) { if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); })
      .then(function (m) {
        render(m);
        setLive(true, "Live · " + new Date().toLocaleTimeString());
      })
      .catch(function (e) { setLive(false, "Unreachable · " + e.message); })
      .then(function () { metricsTickBusy = false; });
    fetchReceiptControl();
    wireRpcUsageControls();
  }
  renderOpsTokenChip();
  boot();
  window.addEventListener("resize", function () { if (prev) renderCharts(prev); });
})();
</script>
</body>
</html>`;

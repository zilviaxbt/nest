/**
 * Dedicated Nest Ops DB lookup page (SQL explorer + quick entity search).
 * Served at GET /db — separate from the main metrics dashboard.
 *
 * Self-contained HTML/CSS/JS. Uses absolute /db/* API paths so it works
 * whether the browser resolves the page as /db or /db/.
 */
export const DB_LOOKUP_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Nest Ops — DB Lookup</title>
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
    --text: #eef2f7;
    --muted: #7b8ba3;
    --dim: #4a5870;
    --accent: #6366f1;
    --accent2: #818cf8;
    --good2: #34d399;
    --warn: #f59e0b;
    --bad: #ef4444;
    --cyan: #22d3ee;
    --sidebar: 220px;
    --radius: 14px;
    --mono: "JetBrains Mono", ui-monospace, monospace;
    --sans: "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; background: var(--bg); color: var(--text);
    font: 13px/1.55 var(--sans); min-height: 100vh;
  }
  .layout { display: flex; min-height: 100vh; }
  .sidebar {
    width: var(--sidebar); flex-shrink: 0; background: var(--bg2);
    border-right: 1px solid var(--border); padding: 20px 0;
    position: sticky; top: 0; height: 100vh; display: flex; flex-direction: column;
  }
  .brand { padding: 0 20px 20px; border-bottom: 1px solid var(--border); margin-bottom: 12px; }
  .logo { display: flex; align-items: center; gap: 10px; font-weight: 700; font-size: 15px; }
  .mark {
    width: 28px; height: 28px; border-radius: 8px; background: linear-gradient(135deg, var(--accent), var(--cyan));
    display: grid; place-items: center; font: 700 13px var(--mono); color: #fff;
  }
  .tag { color: var(--dim); font-size: 11px; margin-top: 6px; }
  .nav { display: flex; flex-direction: column; gap: 2px; padding: 0 10px; flex: 1; }
  .nav-group {
    font: 700 10px var(--mono); letter-spacing: .14em; text-transform: uppercase;
    color: var(--dim); margin: 14px 10px 6px;
  }
  .nav a {
    display: flex; align-items: center; gap: 10px; padding: 8px 12px; border-radius: 8px;
    color: var(--muted); text-decoration: none; font-weight: 500;
  }
  .nav a:hover { background: var(--surface2); color: var(--text); }
  .nav a.active { background: rgba(99,102,241,.15); color: var(--text); }
  .nav .icon { width: 1.2em; text-align: center; opacity: .85; }
  .sidebar-foot {
    padding: 16px 20px; border-top: 1px solid var(--border);
    color: var(--dim); font-size: 11px; line-height: 1.4;
  }
  .main { flex: 1; min-width: 0; display: flex; flex-direction: column; }
  .topbar {
    display: flex; align-items: center; justify-content: space-between; gap: 16px;
    padding: 16px 28px; border-bottom: 1px solid var(--border); background: rgba(15,20,28,.85);
    backdrop-filter: blur(12px); position: sticky; top: 0; z-index: 10;
  }
  .topbar h1 { margin: 0; font-size: 18px; font-weight: 700; letter-spacing: -.02em; }
  .topbar .meta { color: var(--dim); font-size: 12px; margin-top: 2px; }
  .content { padding: 24px 28px 48px; flex: 1; max-width: 1600px; width: 100%; }
  .card {
    background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius);
    padding: 18px 20px; position: relative;
  }
  .card.sql-explorer { overflow: visible; z-index: 5; }
  .section-group-head {
    font: 700 10px var(--mono); letter-spacing: .14em; text-transform: uppercase;
    color: var(--dim); margin: 4px 0 -8px; padding-top: 8px;
  }
  table.data { width: 100%; border-collapse: collapse; }
  table.data th {
    text-align: left; color: var(--dim); font: 600 10px var(--mono);
    letter-spacing: .06em; text-transform: uppercase; padding: 8px 10px;
    border-bottom: 1px solid var(--border);
  }
  table.data th.num, table.data td.num { text-align: right; }
  table.data td {
    padding: 8px 10px; border-bottom: 1px solid rgba(35,45,63,.6); vertical-align: top;
  }
  table.data tr:last-child td { border-bottom: none; }
  table.data tr:hover td { background: rgba(255,255,255,.02); }
  .db-tabs { display: flex; gap: 4px; margin-bottom: 14px; border-bottom: 1px solid var(--border); }
  .db-tab {
    background: transparent; border: 0; border-bottom: 2px solid transparent;
    color: var(--dim); padding: 8px 12px; font: 600 12px var(--sans); cursor: pointer;
    margin-bottom: -1px;
  }
  .db-tab.active { color: var(--text); border-bottom-color: var(--accent); }
  .db-pane { display: none; }
  .db-pane.active { display: block; }
  .db-search-bar {
    display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-bottom: 16px;
  }
  .db-search-bar input[type="search"],
  .db-search-bar select,
  .sql-toolbar select {
    background: var(--bg2); border: 1px solid rgba(255,255,255,.12); border-radius: 6px;
    color: var(--text); padding: 8px 12px; font: 13px var(--mono);
  }
  .db-search-bar input[type="search"] { flex: 1; min-width: 220px; }
  .db-search-bar button, .sql-toolbar button {
    background: var(--accent); border: 0; border-radius: 6px; color: #fff;
    padding: 8px 14px; font-size: 13px; font-weight: 600; cursor: pointer;
  }
  .db-search-bar button:disabled, .sql-toolbar button:disabled { opacity: .55; cursor: wait; }
  .db-search-msg, .sql-status { color: var(--dim); font-size: 12px; margin: 0 0 12px; min-height: 1.2em; }
  .db-mono { font-family: var(--mono); font-size: 12px; word-break: break-all; }
  .sql-help {
    background: rgba(34,211,238,.06); border: 1px solid rgba(34,211,238,.2); border-radius: 8px;
    padding: 12px 14px; margin-bottom: 14px; font-size: 13px; color: var(--muted); line-height: 1.45;
  }
  .sql-help strong { color: var(--text); font-weight: 600; }
  .sql-help ol { margin: 8px 0 0; padding-left: 18px; }
  .sql-help li { margin: 4px 0; }
  .sql-toolbar {
    display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-bottom: 12px;
    overflow: visible; position: relative; z-index: 6;
  }
  .sql-toolbar select { min-width: 220px; max-width: 380px; appearance: auto; }
  .sql-toolbar .grow { flex: 1; min-width: 120px; color: var(--dim); font-size: 12px; }
  .sql-layout {
    display: grid; grid-template-columns: 240px 1fr; gap: 14px;
    min-height: calc(100vh - 280px);
  }
  @media (max-width: 900px) {
    .sidebar { display: none; }
    .sql-layout { grid-template-columns: 1fr; }
    .content { padding: 16px; }
  }
  .sql-tables {
    background: var(--bg2); border: 1px solid var(--border); border-radius: 8px;
    overflow: auto; max-height: calc(100vh - 300px); min-height: 280px; padding: 6px 0;
  }
  .sql-table-item {
    display: flex; justify-content: space-between; gap: 8px; align-items: center;
    width: 100%; background: transparent; border: 0; color: var(--text);
    padding: 7px 12px; font: 12px var(--mono); text-align: left; cursor: pointer;
  }
  .sql-table-item:hover, .sql-table-item.active { background: rgba(255,255,255,.04); }
  .sql-table-item .cnt { color: var(--dim); font-size: 10px; }
  .sql-editor-wrap { display: flex; flex-direction: column; gap: 10px; min-width: 0; min-height: 0; }
  .sql-editor {
    width: 100%; min-height: 160px; height: 22vh; resize: vertical;
    background: var(--bg2); border: 1px solid var(--border); border-radius: 8px;
    color: var(--text); padding: 12px; font: 13px/1.45 var(--mono);
  }
  .sql-results {
    border: 1px solid var(--border); border-radius: 8px; overflow: auto;
    max-height: calc(100vh - 420px); min-height: 200px; background: var(--bg2); flex: 1;
  }
  .sql-results table.data { margin: 0; }
  .sql-results th, .sql-results td {
    white-space: nowrap; max-width: 360px; overflow: hidden; text-overflow: ellipsis;
  }
  .sql-side-lbl {
    font: 700 10px var(--mono); letter-spacing: .12em; text-transform: uppercase;
    color: var(--dim); padding: 4px 0;
  }
  .sql-empty {
    padding: 36px 16px; text-align: center; color: var(--dim); font-size: 13px; line-height: 1.5;
  }
  #opsTokenChip { margin-bottom: 10px; }
  .pill {
    display: inline-flex; align-items: center; gap: 6px; padding: 5px 12px; cursor: pointer;
    border-radius: 999px; font-size: 12px; font-weight: 600; border: 1px solid var(--border);
    background: var(--surface3);
  }
  .pill .dot { width: 6px; height: 6px; border-radius: 50%; }
  .pill.good { border-color: rgba(16,185,129,.3); color: var(--good2); }
  .pill.good .dot { background: var(--good2); }
  .pill.info { border-color: rgba(99,102,241,.3); color: var(--accent2); }
  .pill.info .dot { background: var(--accent); }
</style>
</head>
<body>
<div class="layout">
  <aside class="sidebar">
    <div class="brand">
      <div class="logo"><div class="mark">N</div><div>Nest Ops</div></div>
      <div class="tag">Database tools</div>
    </div>
    <nav class="nav">
      <a href="/"><span class="icon">◉</span> Operations Center</a>
      <div class="nav-group">Database</div>
      <a href="/db" class="active"><span class="icon">⌕</span> DB lookup</a>
    </nav>
    <div class="sidebar-foot">
      <!-- Same ops token chip as the main dashboard: POST /db/sql is gated
           exactly like the controls (token, or loopback bind; 403 otherwise). -->
      <div id="opsTokenChip" title="x-nest-ops-token for this tab — click to set or clear"></div>
      Read-only SQL + entity search<br />
      localhost only · SELECT only
    </div>
  </aside>

  <div class="main">
    <header class="topbar">
      <div>
        <h1>DB lookup</h1>
        <div class="meta">Browse tables, run read-only SQL, or search tokens / pairs / explorer entities</div>
      </div>
    </header>

    <div class="content">
      <div class="db-tabs" role="tablist">
        <button type="button" class="db-tab active" data-db-tab="sql">SQL explorer</button>
        <button type="button" class="db-tab" data-db-tab="lookup">Quick lookup</button>
      </div>

      <div class="db-pane active" id="dbPaneSql">
        <div class="sql-help">
          <strong>How to use</strong>
          <ol>
            <li>Pick a database (<strong>DEX Postgres</strong> for tokens/pairs/swaps; <strong>Explorer Postgres</strong> for blocks/txs).</li>
            <li><strong>Click a table</strong> on the left to load and run a preview.</li>
            <li>Or edit SQL and press <strong>Run query</strong> (Ctrl/Cmd+Enter). Read-only: SELECT only.</li>
          </ol>
        </div>
        <div class="card sql-explorer">
          <div class="sql-toolbar">
            <label style="color:var(--dim);font-size:12px">Database</label>
            <select id="sqlSource" aria-label="Database source"></select>
            <button type="button" id="sqlRunBtn">Run query</button>
            <span class="grow" id="sqlStatus">Loading databases…</span>
          </div>
          <div class="sql-layout">
            <div>
              <div class="sql-side-lbl">Tables — click to browse</div>
              <div class="sql-tables" id="sqlTableList"><div style="padding:12px;color:var(--dim);font-size:12px">Loading tables…</div></div>
            </div>
            <div class="sql-editor-wrap">
              <div class="sql-side-lbl">SQL query</div>
              <textarea id="sqlEditor" class="sql-editor" spellcheck="false">SELECT * FROM tokens LIMIT 100</textarea>
              <div class="sql-side-lbl">Results</div>
              <div class="sql-results">
                <div class="sql-empty" id="sqlEmpty">Click a table on the left, or press <strong style="color:var(--text)">Run query</strong>.</div>
                <table class="data" id="sqlResultTable" style="display:none"><thead></thead><tbody></tbody></table>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div class="db-pane" id="dbPaneLookup">
        <div class="card">
          <form class="db-search-bar" id="dbSearchForm" autocomplete="off">
            <input id="dbSearchInput" type="search" placeholder="Symbol, name, 0x address, tx hash, or block #" maxlength="200" />
            <select id="dbSearchKind" aria-label="Search scope">
              <option value="all">All stores</option>
              <option value="dex">DEX only</option>
              <option value="explorer">Explorer only</option>
            </select>
            <button type="submit" id="dbSearchBtn">Search</button>
          </form>
          <div class="db-search-msg" id="dbSearchMsg">Enter a query to look up indexed entities.</div>
          <div class="section-group-head" style="margin:8px 0 10px">DEX tokens</div>
          <table class="data" id="dbTokenTable"><thead><tr>
            <th>Symbol</th><th>Name</th><th>Address</th>
            <th class="num">Price</th><th class="num">MCap</th><th class="num">Liq</th><th class="num">Vol 24h</th>
          </tr></thead><tbody></tbody></table>
          <div class="section-group-head" style="margin:20px 0 10px">DEX pairs</div>
          <table class="data" id="dbPairTable"><thead><tr>
            <th>Pair</th><th>Address</th>
            <th class="num">Price</th><th class="num">Liq</th><th class="num">Vol 24h</th><th class="num">Txns</th>
          </tr></thead><tbody></tbody></table>
          <div class="section-group-head" style="margin:20px 0 10px">Explorer</div>
          <table class="data" id="dbExplorerTable"><thead><tr>
            <th>Type</th><th>Label</th><th>Detail</th>
          </tr></thead><tbody></tbody></table>
        </div>
      </div>
    </div>
  </div>
</div>
<script>
(function () {
  function $(id) { return document.getElementById(id); }
  function esc(s) {
    if (s == null) return "";
    return String(s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function fmtNum(n) {
    if (n == null || !isFinite(n)) return "—";
    if (n >= 1e9) return (n / 1e9).toFixed(2) + "B";
    if (n >= 1e6) return (n / 1e6).toFixed(2) + "M";
    if (n >= 1e3) return (n / 1e3).toFixed(1) + "K";
    return Math.round(n).toLocaleString();
  }
  function fmtUsd(n) {
    if (n == null) return "—";
    return "$" + n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  var dbSearchBusy = false;
  var sqlBusy = false;
  var sqlActiveTable = "";

  // --- Ops token (x-nest-ops-token) -----------------------------------------
  // Mirror of the dashboard helper: sessionStorage-only token, attached to every
  // mutating POST; on a 401 prompt once, store, retry once; a cancelled prompt
  // returns the 401 unchanged. Storage access is wrapped because a private
  // window or blocked site data can throw.
  var OPS_TOKEN_KEY = "nestOpsToken";
  function readOpsToken() {
    try { return window.sessionStorage.getItem(OPS_TOKEN_KEY) || ""; } catch (e) { return ""; }
  }
  function writeOpsToken(value) {
    try {
      if (value) window.sessionStorage.setItem(OPS_TOKEN_KEY, value);
      else window.sessionStorage.removeItem(OPS_TOKEN_KEY);
    } catch (e) { /* storage blocked: the token is simply not remembered */ }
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
    box.innerHTML = '<span class="pill ' + (has ? "good" : "info") + '"><span class="dot"></span>token · ' +
      (has ? "set" : "unset") + "</span>";
    var chip = box.querySelector(".pill");
    if (chip) chip.onclick = function () { promptOpsToken(); };
  }

  function dbEmptyRow(cols, text) {
    return '<tr><td colspan="' + cols + '" style="color:var(--dim)">' + esc(text) + "</td></tr>";
  }

  function setDbTab(which) {
    document.querySelectorAll(".db-tab").forEach(function (btn) {
      btn.classList.toggle("active", btn.getAttribute("data-db-tab") === which);
    });
    $("dbPaneSql").classList.toggle("active", which === "sql");
    $("dbPaneLookup").classList.toggle("active", which === "lookup");
  }
  document.querySelectorAll(".db-tab").forEach(function (btn) {
    btn.addEventListener("click", function () {
      setDbTab(btn.getAttribute("data-db-tab") || "sql");
    });
  });

  function renderDbLookup(data) {
    var tokenBody = $("dbTokenTable").querySelector("tbody");
    var pairBody = $("dbPairTable").querySelector("tbody");
    var exBody = $("dbExplorerTable").querySelector("tbody");
    var tokens = data.tokens || [];
    var pairs = data.pairs || [];
    var explorer = data.explorer || [];

    tokenBody.innerHTML = tokens.length
      ? tokens.map(function (t) {
          return "<tr>" +
            "<td>" + esc(t.symbol) + "</td>" +
            "<td>" + esc(t.name) + "</td>" +
            '<td class="db-mono">' + esc(t.address) + "</td>" +
            '<td class="num">' + fmtUsd(t.priceUsd) + "</td>" +
            '<td class="num">' + fmtUsd(t.marketCapUsd) + "</td>" +
            '<td class="num">' + fmtUsd(t.liquidityUsd) + "</td>" +
            '<td class="num">' + fmtUsd(t.volume24hUsd) + "</td>" +
            "</tr>";
        }).join("")
      : dbEmptyRow(7, "No tokens");

    pairBody.innerHTML = pairs.length
      ? pairs.map(function (p) {
          return "<tr>" +
            "<td>" + esc(p.baseSymbol) + "/" + esc(p.quoteSymbol) + "</td>" +
            '<td class="db-mono">' + esc(p.address) + "</td>" +
            '<td class="num">' + fmtUsd(p.priceUsd) + "</td>" +
            '<td class="num">' + fmtUsd(p.liquidityUsd) + "</td>" +
            '<td class="num">' + fmtUsd(p.volume24hUsd) + "</td>" +
            '<td class="num">' + fmtNum(p.txns24h) + "</td>" +
            "</tr>";
        }).join("")
      : dbEmptyRow(6, "No pairs");

    if (!data.explorerAvailable) {
      exBody.innerHTML = dbEmptyRow(3, "Explorer store disabled in this deployment");
    } else {
      exBody.innerHTML = explorer.length
        ? explorer.map(function (r) {
            return "<tr>" +
              "<td>" + esc(r.type) + "</td>" +
              "<td>" + esc(r.label) + "</td>" +
              '<td class="db-mono">' + esc(r.detail) + "</td>" +
              "</tr>";
          }).join("")
        : dbEmptyRow(3, "No explorer matches");
    }

    var total = tokens.length + pairs.length + explorer.length;
    var msg = $("dbSearchMsg");
    if (!data.query) {
      msg.textContent = "Enter a query to look up indexed entities.";
    } else if (total === 0) {
      msg.textContent = 'No matches for "' + data.query + '".';
    } else {
      msg.textContent =
        total + " hit" + (total === 1 ? "" : "s") +
        " · " + tokens.length + " token" + (tokens.length === 1 ? "" : "s") +
        ", " + pairs.length + " pair" + (pairs.length === 1 ? "" : "s") +
        (data.explorerAvailable ? ", " + explorer.length + " explorer" : "");
    }
  }

  function runDbSearch() {
    if (dbSearchBusy) return;
    var q = ($("dbSearchInput").value || "").trim();
    var kind = $("dbSearchKind").value || "all";
    var btn = $("dbSearchBtn");
    var msg = $("dbSearchMsg");
    if (!q) {
      renderDbLookup({ query: "", tokens: [], pairs: [], explorer: [], explorerAvailable: true });
      return;
    }
    dbSearchBusy = true;
    btn.disabled = true;
    msg.textContent = "Searching…";
    fetch("/db/search?q=" + encodeURIComponent(q) + "&kind=" + encodeURIComponent(kind) + "&limit=20", {
      cache: "no-store"
    })
      .then(function (r) {
        if (!r.ok) return r.json().then(function (j) {
          throw new Error((j && j.error) || ("HTTP " + r.status));
        });
        return r.json();
      })
      .then(function (data) { renderDbLookup(data); })
      .catch(function (e) {
        msg.textContent = "Search failed: " + (e.message || String(e));
      })
      .then(function () {
        dbSearchBusy = false;
        btn.disabled = false;
      });
  }

  $("dbSearchForm").addEventListener("submit", function (e) {
    e.preventDefault();
    runDbSearch();
  });

  function quoteSqlIdent(name) {
    return '"' + String(name).replace(/"/g, "") + '"';
  }

  function showSqlEmpty(html) {
    $("sqlEmpty").style.display = "block";
    $("sqlEmpty").innerHTML = html;
    $("sqlResultTable").style.display = "none";
  }

  function showSqlTable() {
    $("sqlEmpty").style.display = "none";
    $("sqlResultTable").style.display = "table";
  }

  function renderSqlTables(tables) {
    var box = $("sqlTableList");
    if (!tables || !tables.length) {
      box.innerHTML = '<div style="padding:12px;color:var(--dim);font-size:12px">No tables in this database</div>';
      return;
    }
    box.innerHTML = tables.map(function (t) {
      var cnt = t.rowCount != null ? fmtNum(t.rowCount) : "";
      return '<button type="button" class="sql-table-item' +
        (t.name === sqlActiveTable ? " active" : "") +
        '" data-table="' + esc(t.name) + '">' +
        "<span>" + esc(t.name) + "</span>" +
        (cnt ? '<span class="cnt">~' + esc(cnt) + "</span>" : "") +
        "</button>";
    }).join("");
    box.querySelectorAll(".sql-table-item").forEach(function (btn) {
      btn.addEventListener("click", function () {
        browseSqlTable(btn.getAttribute("data-table") || "");
      });
    });
  }

  function browseSqlTable(name) {
    if (!name) return;
    sqlActiveTable = name;
    $("sqlTableList").querySelectorAll(".sql-table-item").forEach(function (b) {
      b.classList.toggle("active", b.getAttribute("data-table") === name);
    });
    $("sqlEditor").value = "SELECT * FROM " + quoteSqlIdent(name) + " LIMIT 100";
    runSqlQuery();
  }

  function pickDefaultSource(sources) {
    var ids = sources.map(function (s) { return s.id; });
    if (ids.indexOf("dex-pg") >= 0) return "dex-pg";
    if (ids.indexOf("explorer-pg") >= 0) return "explorer-pg";
    return ids[0] || "sqlite";
  }

  function loadSqlSources() {
    $("sqlStatus").textContent = "Loading databases…";
    return fetch("/db/sources", { cache: "no-store" })
      .then(function (r) { return r.ok ? r.json() : Promise.reject(new Error("HTTP " + r.status)); })
      .then(function (j) {
        var sel = $("sqlSource");
        var sources = (j && j.sources) || [];
        var preferred = pickDefaultSource(sources);
        sel.innerHTML = sources.map(function (s) {
          return '<option value="' + esc(s.id) + '"' +
            (s.id === preferred ? " selected" : "") + ">" +
            esc(s.label) + "</option>";
        }).join("");
        if (!sources.length) {
          $("sqlStatus").textContent = "No SQL sources available — is the indexer running?";
          showSqlEmpty("No database sources available.");
          return;
        }
        $("sqlStatus").textContent = "Ready — click a table or press Run query";
        return loadSqlTables();
      })
      .catch(function (e) {
        $("sqlStatus").textContent = "Failed to load databases";
        $("sqlTableList").innerHTML =
          '<div style="padding:12px;color:#fca5a5;font-size:12px">Failed to load sources: ' +
          esc(e.message || String(e)) + "</div>";
        showSqlEmpty("Could not reach the SQL console. Restart the backend indexer if this persists.");
      });
  }

  function loadSqlTables() {
    var source = $("sqlSource").value || "sqlite";
    sqlActiveTable = "";
    $("sqlTableList").innerHTML =
      '<div style="padding:12px;color:var(--dim);font-size:12px">Loading tables…</div>';
    $("sqlStatus").textContent = "Loading tables from " + source + "…";
    return fetch("/db/tables?source=" + encodeURIComponent(source), { cache: "no-store" })
      .then(function (r) {
        if (!r.ok) return r.json().then(function (j) {
          throw new Error((j && j.error) || ("HTTP " + r.status));
        });
        return r.json();
      })
      .then(function (j) {
        var tables = j.tables || [];
        renderSqlTables(tables);
        $("sqlStatus").textContent =
          tables.length + " table" + (tables.length === 1 ? "" : "s") +
          " — click one to preview rows";
      })
      .catch(function (e) {
        $("sqlStatus").textContent = "Failed to list tables";
        $("sqlTableList").innerHTML =
          '<div style="padding:12px;color:#fca5a5;font-size:12px">' +
          esc(e.message || String(e)) + "</div>";
      });
  }

  function renderSqlResult(data) {
    showSqlTable();
    var thead = $("sqlResultTable").querySelector("thead");
    var tbody = $("sqlResultTable").querySelector("tbody");
    var cols = data.columns || [];
    var rows = data.rows || [];
    if (!cols.length && rows[0]) cols = Object.keys(rows[0]);
    if (!cols.length && !rows.length) {
      showSqlEmpty("Query returned no rows.");
      return;
    }
    thead.innerHTML = "<tr>" + cols.map(function (c) { return "<th>" + esc(c) + "</th>"; }).join("") + "</tr>";
    tbody.innerHTML = rows.length
      ? rows.map(function (row) {
          return "<tr>" + cols.map(function (c) {
            var v = row[c];
            return '<td class="db-mono" title="' + esc(v == null ? "" : String(v)) + '">' +
              esc(v == null ? "NULL" : String(v)) + "</td>";
          }).join("") + "</tr>";
        }).join("")
      : dbEmptyRow(cols.length || 1, "No rows");
  }

  function runSqlQuery() {
    if (sqlBusy) return;
    var sql = ($("sqlEditor").value || "").trim();
    var source = $("sqlSource").value || "sqlite";
    var btn = $("sqlRunBtn");
    var status = $("sqlStatus");
    if (!sql) {
      status.textContent = "Type a SELECT query first";
      showSqlEmpty("Type a SELECT query in the box above, then press Run query.");
      return;
    }
    sqlBusy = true;
    btn.disabled = true;
    status.textContent = "Running query…";
    opsFetch("/db/sql", {
      method: "POST",
      cache: "no-store",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ source: source, sql: sql, limit: 200 })
    })
      .then(function (r) {
        return r.json().then(function (j) {
          if (!r.ok) throw new Error((j && j.error) || ("HTTP " + r.status));
          return j;
        });
      })
      .then(function (data) {
        renderSqlResult(data);
        status.textContent =
          data.rowCount + " row" + (data.rowCount === 1 ? "" : "s") +
          (data.truncated ? " (truncated at limit)" : "") +
          " in " + data.elapsedMs + " ms · source " + source;
      })
      .catch(function (e) {
        showSqlTable();
        $("sqlResultTable").querySelector("thead").innerHTML = "";
        $("sqlResultTable").querySelector("tbody").innerHTML =
          dbEmptyRow(1, e.message || String(e));
        status.textContent = "Query failed: " + (e.message || String(e));
      })
      .then(function () {
        sqlBusy = false;
        btn.disabled = false;
      });
  }

  $("sqlRunBtn").addEventListener("click", runSqlQuery);
  $("sqlSource").addEventListener("change", loadSqlTables);
  $("sqlEditor").addEventListener("keydown", function (e) {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      runSqlQuery();
    }
  });

  renderOpsTokenChip();
  loadSqlSources();
})();
</script>
</body>
</html>`;

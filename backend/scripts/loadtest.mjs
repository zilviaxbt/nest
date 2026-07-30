// Dependency-free load tester for the Nest API. Measures how the read API holds
// up under concurrent load (the "hundreds of users" goal) so scaling decisions
// (multi-worker, caching, Postgres) are driven by numbers, not guesses.
//
// Usage (PowerShell):
//   node scripts/loadtest.mjs                          # defaults: 100 conn, 15s, :4000
//   $env:LT_CONNS=300; $env:LT_DURATION=20; node scripts/loadtest.mjs
//   $env:LT_BASE="http://localhost:4000/api"; node scripts/loadtest.mjs
//
// It replays a weighted mix of representative hot endpoints. Discovers real
// pair/token addresses from /gainers at startup so the mix hits populated rows.

const BASE = process.env.LT_BASE || "http://localhost:4000/api";
const CONNS = Number(process.env.LT_CONNS || 100);
const DURATION_S = Number(process.env.LT_DURATION || 15);
const WARMUP_MS = Number(process.env.LT_WARMUP_MS || 1000);

/** Weighted endpoint mix (weight = relative share of requests). */
function buildMix({ pair, token }) {
  const mix = [
    { w: 3, path: `/stats` },
    { w: 5, path: `/pairs?sort=volume&limit=50` },
    { w: 3, path: `/listed-tokens?sort=volume&limit=50` },
    { w: 3, path: `/gainers?limit=50` },
    { w: 3, path: `/losers?limit=50` },
    { w: 2, path: `/trending?limit=50` },
  ];
  if (pair) {
    mix.push({ w: 5, path: `/pairs/${pair}/stats` });
    mix.push({ w: 3, path: `/pairs/${pair}/trades?limit=50` });
    mix.push({ w: 2, path: `/pairs/${pair}` });
  }
  if (token) {
    mix.push({ w: 3, path: `/explorer/tokens/${token}/holders?limit=50` });
    mix.push({ w: 2, path: `/tokens/${token}/trades?limit=50` });
    mix.push({ w: 2, path: `/explorer/tokens/${token}/bubble-map?maxNodes=40` });
  }
  // Expand weights into a flat pick list.
  const flat = [];
  for (const m of mix) for (let i = 0; i < m.w; i++) flat.push(m.path);
  return flat;
}

function pct(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

async function discoverTargets() {
  try {
    const res = await fetch(`${BASE}/gainers?limit=1`);
    if (!res.ok) return {};
    const rows = await res.json();
    const row = Array.isArray(rows) ? rows[0] : null;
    return { pair: row?.address ?? null, token: row?.base?.address ?? null };
  } catch {
    return {};
  }
}

async function main() {
  const targets = await discoverTargets();
  const mix = buildMix(targets);
  console.log(`Nest API load test`);
  console.log(`  base=${BASE} conns=${CONNS} duration=${DURATION_S}s`);
  console.log(`  discovered pair=${targets.pair ?? "-"} token=${targets.token ?? "-"}`);
  console.log(`  endpoints in mix: ${new Set(mix).size}`);

  const latencies = []; // ms, successful (2xx) only
  const perPath = new Map(); // path -> { n, err, sum, max }
  let ok = 0;
  let err = 0;
  let bytes = 0;
  let stop = false;

  const record = (path, ms, good, size) => {
    let s = perPath.get(path);
    if (!s) {
      s = { n: 0, err: 0, sum: 0, max: 0 };
      perPath.set(path, s);
    }
    s.n++;
    s.sum += ms;
    if (ms > s.max) s.max = ms;
    if (good) {
      ok++;
      latencies.push(ms);
      bytes += size;
    } else {
      err++;
      s.err++;
    }
  };

  const REQ_TIMEOUT_MS = Number(process.env.LT_TIMEOUT_MS || 20000);

  async function worker() {
    while (!stop) {
      const path = mix[(Math.random() * mix.length) | 0];
      const t0 = performance.now();
      try {
        const res = await fetch(`${BASE}${path}`, { signal: AbortSignal.timeout(REQ_TIMEOUT_MS) });
        const buf = await res.arrayBuffer();
        record(path, performance.now() - t0, res.ok, buf.byteLength);
      } catch {
        // Timeouts/aborts count as errors (a request that slow is a failure for a user).
        record(path, performance.now() - t0, false, 0);
      }
    }
  }

  // Warmup (populate caches) — not counted. Bounded so a slow cold endpoint
  // can't stall the whole run before it starts.
  const warm = [];
  for (const p of new Set(mix)) {
    warm.push(
      fetch(`${BASE}${p}`, { signal: AbortSignal.timeout(REQ_TIMEOUT_MS) })
        .then((r) => r.arrayBuffer())
        .catch(() => {}),
    );
  }
  await Promise.allSettled(warm);
  await new Promise((r) => setTimeout(r, WARMUP_MS));

  const started = performance.now();
  const workers = Array.from({ length: CONNS }, () => worker());
  setTimeout(() => {
    stop = true;
  }, DURATION_S * 1000);
  await Promise.all(workers);
  const elapsed = (performance.now() - started) / 1000;

  latencies.sort((a, b) => a - b);
  const total = ok + err;
  console.log(`\n─── Results (${elapsed.toFixed(1)}s) ───`);
  console.log(`  requests:   ${total}   (ok ${ok}, err ${err}, err-rate ${((err / total) * 100).toFixed(2)}%)`);
  console.log(`  throughput: ${(total / elapsed).toFixed(0)} req/s   (${(bytes / 1024 / 1024 / elapsed).toFixed(2)} MB/s)`);
  console.log(`  latency ms: p50 ${pct(latencies, 50).toFixed(1)}  p90 ${pct(latencies, 90).toFixed(1)}  p95 ${pct(latencies, 95).toFixed(1)}  p99 ${pct(latencies, 99).toFixed(1)}  max ${(latencies.at(-1) ?? 0).toFixed(1)}`);
  console.log(`\n─── Per-endpoint (avg ms / count / errors) ───`);
  const rows = [...perPath.entries()].sort((a, b) => b[1].sum / b[1].n - a[1].sum / a[1].n);
  for (const [path, s] of rows) {
    console.log(`  ${(s.sum / s.n).toFixed(1).padStart(8)}  n=${String(s.n).padStart(6)}  err=${String(s.err).padStart(4)}  max=${s.max.toFixed(0).padStart(6)}  ${path}`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

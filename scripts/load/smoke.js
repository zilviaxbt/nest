/**
 * k6 smoke / abuse baseline for Nest BFF routes.
 *
 * Install: https://k6.io/docs/get-started/installation/
 * Run against a local or staging Next.js instance:
 *
 *   k6 run -e BASE_URL=http://localhost:3000 scripts/load/smoke.js
 *
 * Pass criteria (tune before go-live):
 *   - http_req_failed < 1% under normal load
 *   - p95 http_req_duration < 2s for cheap reads
 *   - chat/swap write storms return 429 rather than 5xx
 */

import http from "k6/http";
import { check, sleep } from "k6";
import { Rate } from "k6/metrics";

const failRate = new Rate("failed_requests");

export const options = {
  scenarios: {
    cheap_reads: {
      executor: "constant-arrival-rate",
      rate: 40,
      timeUnit: "1s",
      duration: "30s",
      preAllocatedVUs: 20,
      maxVUs: 80,
      exec: "cheapReads",
    },
    write_burst: {
      executor: "constant-arrival-rate",
      rate: 20,
      timeUnit: "1s",
      duration: "15s",
      startTime: "5s",
      preAllocatedVUs: 10,
      maxVUs: 40,
      exec: "writeBurst",
    },
  },
  thresholds: {
    failed_requests: ["rate<0.05"],
    "http_req_duration{scenario:cheap_reads}": ["p(95)<2000"],
  },
};

const BASE = __ENV.BASE_URL || "http://localhost:3000";

export function cheapReads() {
  const endpoints = [
    `${BASE}/api/health`,
    `${BASE}/api/pools?limit=50`,
    `${BASE}/api/live-trades?limit=5`,
    `${BASE}/api/news?limit=10`,
  ];
  const url = endpoints[Math.floor(Math.random() * endpoints.length)];
  const res = http.get(url);
  const ok = check(res, {
    "status is 2xx or 429": (r) => (r.status >= 200 && r.status < 300) || r.status === 429,
  });
  failRate.add(!ok);
  sleep(0.05);
}

export function writeBurst() {
  // Chat post without a valid session — must be rejected (401/400/429), never 5xx.
  const room = "0x0000000000000000000000000000000000000001";
  const res = http.post(
    `${BASE}/api/chat/${room}/messages`,
    JSON.stringify({
      address: "0x0000000000000000000000000000000000000002",
      body: "k6 load smoke",
      sessionToken: "0".repeat(64),
    }),
    { headers: { "Content-Type": "application/json" } },
  );
  const ok = check(res, {
    "write rejected safely": (r) =>
      r.status === 400 || r.status === 401 || r.status === 429,
  });
  failRate.add(!ok);
  sleep(0.1);
}

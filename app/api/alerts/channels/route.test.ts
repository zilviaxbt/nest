import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CHANNELS_CACHE_MS, resetChannelsCacheForTests } from "@/app/api/alerts/_lib/channels";
import { GET } from "@/app/api/alerts/channels/route";
import { fetchUpstream, UpstreamTimeoutError } from "@/lib/http/fetch-upstream";
import { resetMemoryRateLimits } from "@/lib/rate-limit";

// The BFF must never reach a live backend from a test; UpstreamTimeoutError stays
// real so relayAlerts' instanceof branch is the one production takes.
vi.mock("@/lib/http/fetch-upstream", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/http/fetch-upstream")>();
  return { ...actual, fetchUpstream: vi.fn() };
});
const upstream = vi.mocked(fetchUpstream);

const AVAILABLE = {
  telegram: { available: true, botUsername: "NestAlertsBot" },
  discord: { available: true },
};

beforeEach(() => {
  upstream.mockReset();
  resetMemoryRateLimits();
  resetChannelsCacheForTests();
});

afterEach(() => {
  vi.useRealTimers();
});

function get(headers: Record<string, string> = {}): NextRequest {
  return new NextRequest("http://localhost/api/alerts/channels", { headers });
}

/** What the backend answered. */
function upstreamJson(status: number, body: unknown): void {
  upstream.mockResolvedValueOnce(
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    }),
  );
}

function upstreamCall(): { url: string; method?: string; headers: Record<string, string> } {
  const call = upstream.mock.calls.at(-1);
  if (!call) throw new Error("the backend was never called");
  const [url, init] = call as [string, RequestInit];
  return { url, method: init?.method, headers: (init?.headers ?? {}) as Record<string, string> };
}

describe("GET /api/alerts/channels", () => {
  it("needs no session: an anonymous visitor gets the capability, relayed from the backend's config route", async () => {
    upstreamJson(200, AVAILABLE);

    const res = await GET(get());

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(AVAILABLE);
    const call = upstreamCall();
    expect(call.method).toBe("GET");
    // No owner: the capability is config, not anybody's data.
    expect(call.url).toBe("http://localhost:4000/api/alerts/channels");
  });

  it("is publicly cacheable for a minute (it is the same for every visitor)", async () => {
    upstreamJson(200, AVAILABLE);
    const res = await GET(get());
    expect(res.headers.get("Cache-Control")).toBe("public, s-maxage=60, stale-while-revalidate=60");
  });

  it("serves the memoised answer for 60 s, then asks the backend again", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_800_000_000_000);
    upstreamJson(200, AVAILABLE);
    await GET(get());
    expect(upstream).toHaveBeenCalledTimes(1);

    vi.setSystemTime(1_800_000_000_000 + CHANNELS_CACHE_MS - 1);
    const cached = await GET(get());
    expect(await cached.json()).toEqual(AVAILABLE);
    expect(upstream).toHaveBeenCalledTimes(1);

    vi.setSystemTime(1_800_000_000_000 + CHANNELS_CACHE_MS);
    upstreamJson(200, { telegram: { available: false, botUsername: null }, discord: { available: false } });
    const fresh = await GET(get());
    expect(upstream).toHaveBeenCalledTimes(2);
    expect(await fresh.json()).toEqual({
      telegram: { available: false, botUsername: null },
      discord: { available: false },
    });
  });

  it("passes on exactly the capability fields — nothing else in an upstream body reaches the browser", async () => {
    upstreamJson(200, {
      telegram: { available: true, botUsername: "NestAlertsBot", token: "123456789:secret" },
      discord: { available: false, webhookUrl: "https://discord.com/api/webhooks/1/x" },
      extra: "nope",
    });
    const res = await GET(get());
    expect(await res.json()).toEqual({
      telegram: { available: true, botUsername: "NestAlertsBot" },
      discord: { available: false },
    });
  });

  it("an available Telegram without a usable username is not offered", async () => {
    upstreamJson(200, { telegram: { available: true, botUsername: null }, discord: { available: true } });
    const res = await GET(get());
    expect(await res.json()).toEqual({
      telegram: { available: false, botUsername: null },
      discord: { available: true },
    });
  });

  it("an unreadable capability is upstream trouble: 502, private, not cached", async () => {
    upstreamJson(200, { telegram: "yes" });
    const bad = await GET(get());
    expect(bad.status).toBe(502);
    expect(await bad.json()).toEqual({ error: "Alerts service is unavailable" });
    expect(bad.headers.get("Cache-Control")).toBe("private, no-store");

    upstreamJson(200, AVAILABLE);
    const good = await GET(get());
    expect(good.status).toBe(200);
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  it("hides upstream trouble behind 502 / 504 and never caches a failure", async () => {
    upstreamJson(500, { error: "pg pool exhausted" });
    const down = await GET(get());
    expect(down.status).toBe(502);
    expect(await down.json()).toEqual({ error: "Alerts service is unavailable" });

    upstream.mockRejectedValueOnce(new UpstreamTimeoutError("http://x", 10_000));
    const slow = await GET(get());
    expect(slow.status).toBe(504);
    expect(await slow.json()).toEqual({ error: "Alerts service did not respond in time" });

    upstream.mockRejectedValueOnce(new Error("ECONNREFUSED"));
    expect((await GET(get())).status).toBe(502);

    // A backend without the route (alerts disabled) is a pass-through 404, also uncached.
    upstreamJson(404, { error: "not found" });
    expect((await GET(get())).status).toBe(404);
    expect(upstream).toHaveBeenCalledTimes(4);
  });

  it("is rate-limited per IP before the cache or the backend is consulted", async () => {
    upstreamJson(200, AVAILABLE);
    const ip = { "x-forwarded-for": "203.0.113.9" };
    for (let i = 0; i < 120; i += 1) expect((await GET(get(ip))).status).toBe(200);
    const limited = await GET(get(ip));
    expect(limited.status).toBe(429);
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it("sends the server-only API token upstream, never anything from the browser", async () => {
    upstreamJson(200, AVAILABLE);
    await GET(get({ cookie: "nest=1", "x-nest-session": "client-token" }));
    const { headers } = upstreamCall();
    expect(headers).not.toHaveProperty("x-nest-session");
    expect(headers).not.toHaveProperty("cookie");
  });
});

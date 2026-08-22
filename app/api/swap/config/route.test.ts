import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { GET } from "@/app/api/swap/config/route";
import { resetMemoryRateLimits } from "@/lib/rate-limit";

// Real swap services need full env/config; the route only relays getConfig().
vi.mock("@/swap", () => ({
  getSwapServices: () => ({ swapService: { getConfig: () => ({ enabled: true }) } }),
  isSwapError: () => false,
}));

function req(): NextRequest {
  return new NextRequest("http://localhost/api/swap/config");
}

beforeEach(() => {
  resetMemoryRateLimits();
});

describe("GET /api/swap/config", () => {
  it("returns the config", async () => {
    const res = await GET(req());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ enabled: true });
  });

  it("rate limits after 120 requests/min per IP", async () => {
    for (let i = 0; i < 120; i++) {
      expect((await GET(req())).status).toBe(200);
    }
    const limited = await GET(req());
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ error: "Too many requests." });
  });
});

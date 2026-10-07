import { NextRequest } from "next/server";
import { afterEach, describe, expect, it } from "vitest";

import { POST } from "@/app/api/chat/nickname/route";
import { resetMemoryChatAuth } from "@/lib/chat/auth";
import { rateLimit, resetMemoryRateLimits } from "@/lib/rate-limit";

function post(body: string): NextRequest {
  return new NextRequest("http://localhost/api/chat/nickname", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });
}

afterEach(() => {
  resetMemoryChatAuth();
  resetMemoryRateLimits();
});

describe("POST /api/chat/nickname", () => {
  it("invalid signatures do not consume the victim's wallet quota", async () => {
    const address = "0x00000000000000000000000000000000000000aa";
    for (let i = 0; i < 6; i++) {
      const response = await POST(post(JSON.stringify({ address, nickname: "moonwalker", nonce: "n".repeat(32), signature: "0xinvalid" })));
      expect(response.status).toBe(400);
    }
    for (let i = 0; i < 5; i++) expect(await rateLimit(`chat-nickname:addr:${address}`, 5, 60_000)).toBe(true);
  });

  it("rejects an oversized body before parsing (4KB cap)", async () => {
    // Without the cap this would be a zod 400 (nickname too long), not a 413.
    const res = await POST(
      post(
        JSON.stringify({
          address: "0x00000000000000000000000000000000000000aa",
          nickname: "x".repeat(5000),
          nonce: "n".repeat(32),
          signature: "0xsig",
        }),
      ),
    );
    expect(res.status).toBe(413);
  });

  it("still parses small bodies (zod handles the shape)", async () => {
    const res = await POST(post(JSON.stringify({})));
    expect(res.status).toBe(400);
  });
});

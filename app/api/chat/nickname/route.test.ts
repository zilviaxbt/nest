import { NextRequest } from "next/server";
import { afterEach, describe, expect, it } from "vitest";

import { POST } from "@/app/api/chat/nickname/route";
import { resetMemoryChatAuth } from "@/lib/chat/auth";
import { resetMemoryRateLimits } from "@/lib/rate-limit";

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

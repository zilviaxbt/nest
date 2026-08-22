import { NextRequest } from "next/server";
import { afterEach, describe, expect, it } from "vitest";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

import { POST } from "@/app/api/chat/nonce/route";
import { resetMemoryChatAuth } from "@/lib/chat/auth";
import { resetMemoryRateLimits } from "@/lib/rate-limit";

function post(body: string): NextRequest {
  return new NextRequest("http://localhost/api/chat/nonce", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });
}

afterEach(() => {
  resetMemoryChatAuth();
  resetMemoryRateLimits();
});

describe("POST /api/chat/nonce", () => {
  it("issues a nonce for a valid address", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const res = await POST(post(JSON.stringify({ address: account.address })));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { nonce: string };
    expect(typeof body.nonce).toBe("string");
  });

  it("rejects an oversized body before parsing (4KB cap)", async () => {
    // Without the cap this would be a zod 400 (address too long), not a 413.
    const res = await POST(post(JSON.stringify({ address: "x".repeat(5000) })));
    expect(res.status).toBe(413);
  });

  it("rejects malformed JSON with a 400", async () => {
    const res = await POST(post("{not json"));
    expect(res.status).toBe(400);
  });
});

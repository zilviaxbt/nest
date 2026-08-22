import { NextRequest } from "next/server";
import { afterEach, describe, expect, it } from "vitest";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

import { POST } from "@/app/api/chat/session/route";
import { issueChatNonce, resetMemoryChatAuth } from "@/lib/chat/auth";
import { buildChatSessionSignMessage } from "@/lib/chat/sign-message";
import { resetMemoryRateLimits } from "@/lib/rate-limit";

function post(body: string): NextRequest {
  return new NextRequest("http://localhost/api/chat/session", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });
}

afterEach(() => {
  resetMemoryChatAuth();
  resetMemoryRateLimits();
});

describe("POST /api/chat/session", () => {
  it("still mints a session for a valid signed nonce", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const nonce = await issueChatNonce(account.address);
    const signature = await account.signMessage({
      message: buildChatSessionSignMessage({ address: account.address, nonce }),
    });
    const res = await POST(post(JSON.stringify({ address: account.address, nonce, signature })));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { sessionToken: string };
    expect(typeof body.sessionToken).toBe("string");
  });

  it("rejects an oversized body before verifying anything (4KB cap)", async () => {
    // Without the cap this would be a zod 400 (signature too long), not a 413.
    const res = await POST(
      post(
        JSON.stringify({
          address: "0x00000000000000000000000000000000000000aa",
          nonce: "n".repeat(32),
          signature: "0x" + "ab".repeat(3000),
        }),
      ),
    );
    expect(res.status).toBe(413);
  });
});

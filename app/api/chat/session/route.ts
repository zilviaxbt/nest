import { NextRequest } from "next/server";
import { z } from "zod";

import { apiError } from "@/lib/api-error";
import { createChatSession } from "@/lib/chat/auth";
import { getClientIp } from "@/lib/http/client-ip";
import { readJsonBody } from "@/lib/http/read-json-body";
import { rateLimit } from "@/lib/rate-limit";

const bodySchema = z.object({
  address: z.string().min(1).max(200),
  nonce: z.string().min(16).max(64),
  signature: z.string().min(1).max(500),
});

/**
 * Exchange a one-time wallet signature for a chat session token.
 * Subsequent message POSTs use the token — no per-message signing.
 */
export async function POST(request: NextRequest) {
  try {
    const ip = getClientIp(request);
    if (!(await rateLimit(`chat-session:ip:${ip}`, 20, 60_000, { onRedisFailure: "fail-closed" }))) {
      return apiError(new Error("Too many requests"), 429);
    }

    const body = await readJsonBody(request);
    if (!body.ok) return body.response;

    const parsed = bodySchema.safeParse(body.data);
    if (!parsed.success) {
      return Response.json(
        { error: "Invalid parameters", details: parsed.error.flatten() },
        { status: 400 },
      );
    }

    const session = await createChatSession(parsed.data);
    if (!session) {
      return Response.json({ error: "Invalid signature or nonce" }, { status: 401 });
    }

    return Response.json(
      {
        sessionToken: session.token,
        address: session.address,
        expiresAt: session.expiresAt,
        expiresInSeconds: session.expiresInSeconds,
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (e) {
    console.error("POST /api/chat/session", e);
    return apiError(
      e,
      e instanceof Error && /banned/i.test(e.message)
        ? 403
        : e instanceof Error && /invalid/i.test(e.message)
          ? 400
          : 500,
    );
  }
}

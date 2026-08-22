import { NextRequest } from "next/server";
import { z } from "zod";

import { apiError } from "@/lib/api-error";
import { issueChatNonce } from "@/lib/chat/auth";
import { getClientIp } from "@/lib/http/client-ip";
import { readJsonBody } from "@/lib/http/read-json-body";
import { rateLimit } from "@/lib/rate-limit";

const bodySchema = z.object({
  address: z.string().min(1).max(200),
});

export async function POST(request: NextRequest) {
  try {
    const ip = getClientIp(request);
    if (!(await rateLimit(`chat-nonce:ip:${ip}`, 30, 60_000))) {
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

    const nonce = await issueChatNonce(parsed.data.address);
    return Response.json(
      { nonce, expiresInSeconds: 300 },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (e) {
    console.error("POST /api/chat/nonce", e);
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

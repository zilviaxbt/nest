import { NextRequest } from "next/server";
import { z } from "zod";

import { apiError } from "@/lib/api-error";
import { canPostToAnnouncements } from "@/lib/chat/dev-wallet";
import { claimNicknameWithSignature } from "@/lib/chat/nickname";
import {
  CHAT_NICKNAME_MAX_LENGTH,
  nicknameValidationMessage,
  validateChatNickname,
} from "@/lib/chat/nickname-reserved";
import { getNicknameByAddress } from "@/lib/chat/nickname-store";
import { getClientIp } from "@/lib/http/client-ip";
import { readJsonBody } from "@/lib/http/read-json-body";
import { rateLimit } from "@/lib/rate-limit";

const getSchema = z.object({
  address: z.string().min(1).max(200),
});

const postSchema = z.object({
  address: z.string().min(1).max(200),
  nickname: z.string().min(1).max(CHAT_NICKNAME_MAX_LENGTH),
  nonce: z.string().min(16).max(64),
  signature: z.string().min(1).max(500),
});

/**
 * GET — current nickname for an address (if any).
 * POST — claim/change nickname with a wallet signature + one-time nonce.
 */
export async function GET(request: NextRequest) {
  try {
    const parsed = getSchema.safeParse({
      address: request.nextUrl.searchParams.get("address") ?? undefined,
    });
    if (!parsed.success) {
      return Response.json({ error: "Address is required" }, { status: 400 });
    }

    const record = await getNicknameByAddress(parsed.data.address);
    return Response.json(
      {
        address: parsed.data.address,
        nickname: record?.nickname ?? null,
        updatedAt: record?.updatedAt ?? null,
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (e) {
    console.error("GET /api/chat/nickname", e);
    return apiError(e, e instanceof Error && /invalid/i.test(e.message) ? 400 : 500);
  }
}

export async function POST(request: NextRequest) {
  try {
    const ip = getClientIp(request);
    if (!(await rateLimit(`chat-nickname:ip:${ip}`, 10, 60_000, { onRedisFailure: "fail-closed" }))) {
      return apiError(new Error("Too many requests"), 429);
    }

    const body = await readJsonBody(request);
    if (!body.ok) return body.response;

    const parsed = postSchema.safeParse(body.data);
    if (!parsed.success) {
      return Response.json(
        { error: "Invalid parameters", details: parsed.error.flatten() },
        { status: 400 },
      );
    }

    const preview = validateChatNickname(parsed.data.nickname, {
      bypassReserved: canPostToAnnouncements(parsed.data.address),
    });
    if (!preview.ok) {
      return Response.json({ error: nicknameValidationMessage(preview) }, { status: 400 });
    }

    const record = await claimNicknameWithSignature(parsed.data, async (address) => {
      if (!(await rateLimit(`chat-nickname:addr:${address.toLowerCase()}`, 5, 60_000, {
        onRedisFailure: "fail-closed",
      }))) throw new Error("Too many requests");
    });
    return Response.json(
      {
        address: record.address,
        nickname: record.nickname,
        updatedAt: record.updatedAt,
      },
      { status: 201, headers: { "Cache-Control": "no-store" } },
    );
  } catch (e) {
    console.error("POST /api/chat/nickname", e);
    const msg = e instanceof Error ? e.message : "Failed to set nickname";
    const status = /too many requests/i.test(msg) ? 429 : /banned/i.test(msg)
      ? 403
      : /taken|reserved|invalid|required|must be|only use|nonce|signature/i.test(msg)
        ? 400
        : 500;
    return apiError(e, status);
  }
}

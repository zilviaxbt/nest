import { NextRequest } from "next/server";
import { z } from "zod";

import { resolveWalletSession } from "@/app/api/_lib/session";
import { apiError } from "@/lib/api-error";
import { resolveChatSession } from "@/lib/chat/auth";
import {
  LINK_BLOCKED_MESSAGE,
  findBlockedContent,
  sanitizeChatBody,
} from "@/lib/chat/content-filter";
import {
  DUPLICATE_BLOCKED_MESSAGE,
  TEMP_MUTED_MESSAGE,
  checkDuplicate,
  isTempMuted,
  registerSpamStrike,
} from "@/lib/chat/spam-guard";
import { canReadDmRoom } from "@/lib/chat/dm-auth";
import { dmSendUsesRequestBucket } from "@/lib/chat/dm-request-store";
import { canReadGuildRoomAsMember } from "@/lib/chat/guild-auth";
import { getNicknamesByAddresses } from "@/lib/chat/nickname-store";
import { appendChatMessage, listChatMessages } from "@/lib/chat/store";
import { getClientIp } from "@/lib/http/client-ip";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";
import { readJsonBody } from "@/lib/http/read-json-body";
import { parseGuildIdFromRoom } from "@/lib/guild/chat";
import { canModerateChat } from "@/lib/moderation/auth";
import {
  classifyUserAgent,
  normalizeTrafficPath,
  reportTrafficEvent,
  truncateClientIp,
} from "@/lib/observability/traffic-reporter";
import { rateLimit } from "@/lib/rate-limit";
import { isDmRoom } from "@/lib/social/dm";

const querySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).optional().default(100),
});

const postSchema = z.object({
  address: z.string().min(1).max(200),
  body: z.string().min(1).max(500),
  sessionToken: z.string().min(32).max(128),
});

type RouteContext = { params: Promise<{ roomId: string }> };

function postStatusForError(e: unknown): number {
  if (e instanceof Error && /not authorized|muted|banned|unanswered message requests/i.test(e.message)) {
    return 403;
  }
  if (e instanceof Error && /invalid|empty|must be|signature|nonce|session/i.test(e.message)) {
    return 400;
  }
  return 500;
}

export async function GET(request: NextRequest, context: RouteContext) {
  try {
    const { roomId } = await context.params;

    // Generous: every open chat panel polls this every 5s, and users share NAT IPs.
    const limited = await enforceRateLimit(request, "chat-read", 600);
    if (limited) return limited;

    const { searchParams } = request.nextUrl;
    const parsed = querySchema.safeParse({
      limit: searchParams.get("limit") ?? undefined,
    });
    if (!parsed.success) {
      return Response.json(
        { error: "Invalid parameters", details: parsed.error.flatten() },
        { status: 400 },
      );
    }

    // Private rooms are authorized by the session header, never by a claimed
    // address and never by a token in the query string. Any `?address=` is used
    // only to scope the read, and is ignored for authorization.
    const isPrivateRoom = isDmRoom(roomId) || parseGuildIdFromRoom(roomId) !== null;
    const viewerAddress = isPrivateRoom ? await resolveWalletSession(request) : null;

    if (isDmRoom(roomId)) {
      if (!viewerAddress || !canReadDmRoom(viewerAddress, roomId)) {
        return Response.json({ error: "Not authorized" }, { status: 403 });
      }
    } else if (parseGuildIdFromRoom(roomId)) {
      const allowed =
        viewerAddress !== null &&
        (canReadGuildRoomAsMember(viewerAddress, roomId) || canModerateChat(viewerAddress));
      if (!allowed) {
        return Response.json({ error: "Not authorized" }, { status: 403 });
      }
    }

    const messages = await listChatMessages(roomId, parsed.data.limit);
    const nicknames = await getNicknamesByAddresses(messages.map((m) => m.address));
    const enriched = messages.map((m) => ({
      ...m,
      nickname: nicknames[m.address.toLowerCase()] ?? null,
    }));
    return Response.json({ messages: enriched });
  } catch (e) {
    console.error("GET /api/chat/[roomId]/messages", e);
    return apiError(e, e instanceof Error && /invalid/i.test(e.message) ? 400 : 500);
  }
}

export async function POST(request: NextRequest, context: RouteContext) {
  try {
    const { roomId } = await context.params;
    const ip = getClientIp(request);

    if (!(await rateLimit(`chat-post:ip:${ip}`, 20, 60_000, { onRedisFailure: "fail-closed" }))) {
      reportTrafficEvent({
        source: "web",
        kind: "rate_limited",
        method: "POST",
        path: normalizeTrafficPath(request.nextUrl.pathname),
        status: 429,
        ip: truncateClientIp(ip),
        uaClass: classifyUserAgent(request.headers.get("user-agent")),
        message: "bucket=chat-post",
      });
      return apiError(new Error("Too many requests"), 429);
    }

    const raw = await readJsonBody(request);
    if (!raw.ok) return raw.response;

    const parsed = postSchema.safeParse(raw.data);
    if (!parsed.success) {
      return Response.json(
        { error: "Invalid parameters", details: parsed.error.flatten() },
        { status: 400 },
      );
    }

    const { address, body, sessionToken } = parsed.data;

    const sessionAddress = await resolveChatSession(sessionToken, address);
    if (!sessionAddress) {
      return Response.json({ error: "Chat session expired. Please authorize again." }, { status: 401 });
    }

    if (
      !(await rateLimit(`chat-post:addr:${sessionAddress.toLowerCase()}`, 30, 60_000, {
        onRedisFailure: "fail-closed",
      }))
    ) {
      return apiError(new Error("Too many requests"), 429);
    }

    // Spam guard — everything below runs AFTER authentication, so strikes and
    // temp mutes can only ever be earned by the wallet that actually posted.
    if (await isTempMuted(sessionAddress)) {
      return Response.json({ error: TEMP_MUTED_MESSAGE }, { status: 403 });
    }

    const cleanBody = sanitizeChatBody(body);
    if (!cleanBody) {
      return Response.json({ error: "Message is empty." }, { status: 400 });
    }

    const blockedContent = findBlockedContent(cleanBody);
    if (blockedContent) {
      const nowMuted = await registerSpamStrike(sessionAddress);
      return Response.json(
        { error: nowMuted ? TEMP_MUTED_MESSAGE : LINK_BLOCKED_MESSAGE },
        { status: nowMuted ? 403 : 400 },
      );
    }

    if ((await checkDuplicate(sessionAddress, cleanBody)) === "duplicate") {
      const nowMuted = await registerSpamStrike(sessionAddress);
      return Response.json(
        { error: nowMuted ? TEMP_MUTED_MESSAGE : DUPLICATE_BLOCKED_MESSAGE },
        { status: nowMuted ? 403 : 400 },
      );
    }

    // Messages into a not-yet-accepted non-friend thread ride a much tighter
    // bucket than normal DMs: request spam burns out fast without touching
    // friend or accepted conversations. Advisory check here; the authoritative
    // state transitions live in the store (applyDmSend).
    if (
      isDmRoom(roomId) &&
      dmSendUsesRequestBucket(sessionAddress, roomId) &&
      !(await rateLimit(`chat-dm-request:addr:${sessionAddress.toLowerCase()}`, 5, 5 * 60_000, {
        onRedisFailure: "fail-closed",
      }))
    ) {
      return apiError(new Error("Too many requests"), 429);
    }

    const message = await appendChatMessage(roomId, sessionAddress, cleanBody);
    const nicknames = await getNicknamesByAddresses([sessionAddress]);
    return Response.json(
      {
        message: {
          ...message,
          nickname: nicknames[sessionAddress.toLowerCase()] ?? null,
        },
      },
      { status: 201 },
    );
  } catch (e) {
    console.error("POST /api/chat/[roomId]/messages", e);
    return apiError(e, postStatusForError(e));
  }
}

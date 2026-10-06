/**
 * Proven wallet identity for API routes.
 *
 * The session is minted by /api/chat/nonce + /api/chat/session and implemented in
 * lib/chat/auth.ts, but it is not chat-specific: friends, profiles, alerts and
 * moderation all authenticate with it, so call sites use these neutrally named
 * wrappers.
 *
 * The token is a 24h bearer credential, so it travels in a header — never in a
 * query string, which would leak it into access logs, history and Referer.
 */

import type { NextRequest } from "next/server";

import { apiError } from "@/lib/api-error";
import { resolveChatSession } from "@/lib/chat/auth";
import { SESSION_HEADER } from "@/lib/chat/session-header";
import { canModerateChat } from "@/lib/moderation/auth";

export { SESSION_HEADER };

export type WalletSessionResult =
  | { ok: true; address: `0x${string}` }
  | { ok: false; response: Response };

export function readSessionToken(request: NextRequest): string | null {
  const token = request.headers.get(SESSION_HEADER)?.trim();
  return token ? token : null;
}

/**
 * Wallet address this request has proven, or null when there is no live session.
 * Header only — a token in a query string ends up in access logs.
 */
export async function resolveWalletSession(
  request: NextRequest,
): Promise<`0x${string}` | null> {
  const token = readSessionToken(request);
  if (!token) return null;
  return resolveChatSession(token);
}

/**
 * Identity for routes that act on behalf of a wallet: the address comes from the
 * session, never from the request. Banned wallets resolve to no session.
 */
export async function requireWalletSession(request: NextRequest): Promise<WalletSessionResult> {
  const address = await resolveWalletSession(request);
  if (!address) {
    return {
      ok: false,
      response: apiError(
        new Error("Wallet session required. Authorize once with your wallet, then retry."),
        401,
      ),
    };
  }
  return { ok: true, address };
}

/**
 * Same, for moderator-only routes. Throws so the route's catch block maps the
 * status, matching how the moderation handlers already report failures.
 */
export async function requireModeratorWalletSession(
  request: NextRequest,
): Promise<`0x${string}`> {
  const address = await resolveWalletSession(request);
  if (!address) throw new Error("Chat session expired. Authorize chat once, then try again.");
  if (!canModerateChat(address)) throw new Error("Not authorized to moderate chat");
  return address;
}

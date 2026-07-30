import { readChatSession, writeChatSession } from "@/lib/chat/session-client";
import { buildChatSessionSignMessage } from "@/lib/chat/sign-message";

import type { FriendsStatusResponse, MessagePrivacy } from "./types";
import { SESSION_HEADER } from "@/lib/chat/session-header";


type SignMessage = (message: string) => Promise<string | null>;

async function parseJson<T>(res: Response): Promise<T> {
  const data = (await res.json()) as T & { error?: string };
  if (!res.ok) {
    const error = new Error(data.error ?? "Request failed") as Error & { status?: number };
    error.status = res.status;
    throw error;
  }
  return data;
}

/** True when the server rejected our session token and a new one is needed. */
export function isSessionRejected(err: unknown): boolean {
  return (err as { status?: number } | null)?.status === 401;
}

/**
 * Reuse the stored wallet session, minting one with a single signature when
 * absent. Friends reads and mutations are authorized by this token, not by a
 * sent address.
 */
export async function ensureWalletSession(
  address: string,
  signMessage: SignMessage,
): Promise<string> {
  const existing = readChatSession(address);
  if (existing) return existing.token;

  const nonceRes = await fetch("/api/chat/nonce", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ address }),
  });
  const nonceData = (await nonceRes.json()) as { nonce?: string; error?: string };
  if (!nonceRes.ok || !nonceData.nonce) {
    throw new Error(nonceData.error ?? "Failed to start authorization");
  }

  const signature = await signMessage(
    buildChatSessionSignMessage({ address, nonce: nonceData.nonce }),
  );
  if (!signature) throw new Error("Wallet signature required");

  const sessionRes = await fetch("/api/chat/session", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ address, nonce: nonceData.nonce, signature }),
  });
  const sessionData = (await sessionRes.json()) as {
    sessionToken?: string;
    expiresAt?: number;
    error?: string;
  };
  if (!sessionRes.ok || !sessionData.sessionToken || !sessionData.expiresAt) {
    throw new Error(sessionData.error ?? "Failed to authorize");
  }

  writeChatSession({
    token: sessionData.sessionToken,
    address,
    expiresAt: sessionData.expiresAt,
  });
  return sessionData.sessionToken;
}

function sessionHeaders(sessionToken: string): HeadersInit {
  return { "Content-Type": "application/json", [SESSION_HEADER]: sessionToken };
}

export async function fetchFriendsStatus(
  sessionToken: string,
  signal?: AbortSignal,
): Promise<FriendsStatusResponse> {
  const res = await fetch("/api/friends", {
    headers: { [SESSION_HEADER]: sessionToken },
    signal,
  });
  return parseJson(res);
}

export async function updateMessagePrivacy(
  sessionToken: string,
  messagePrivacy: MessagePrivacy,
): Promise<void> {
  const res = await fetch("/api/friends/settings", {
    method: "PUT",
    headers: sessionHeaders(sessionToken),
    body: JSON.stringify({ messagePrivacy }),
  });
  await parseJson(res);
}

export async function sendFriendRequest(sessionToken: string, toAddress: string): Promise<void> {
  const res = await fetch("/api/friends/request", {
    method: "POST",
    headers: sessionHeaders(sessionToken),
    body: JSON.stringify({ toAddress }),
  });
  await parseJson(res);
}

export async function respondToFriendRequest(
  sessionToken: string,
  requestId: string,
  accept: boolean,
): Promise<void> {
  const res = await fetch("/api/friends/request/respond", {
    method: "POST",
    headers: sessionHeaders(sessionToken),
    body: JSON.stringify({ requestId, accept }),
  });
  await parseJson(res);
}

export async function removeFriend(sessionToken: string, friendAddress: string): Promise<void> {
  const res = await fetch("/api/friends/remove", {
    method: "POST",
    headers: sessionHeaders(sessionToken),
    body: JSON.stringify({ friendAddress }),
  });
  await parseJson(res);
}

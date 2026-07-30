import { readChatSession, writeChatSession } from "@/lib/chat/session-client";
import { buildChatSessionSignMessage } from "@/lib/chat/sign-message";

import type { GuildMemberView, GuildPublicSummary, GuildStatusResponse } from "./types";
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
 * absent. Guild mutations are authorized by this token, not by a sent address.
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

export async function fetchGuildStatus(address: string, signal?: AbortSignal): Promise<GuildStatusResponse> {
  const res = await fetch(`/api/guild?address=${encodeURIComponent(address)}`, { signal });
  return parseJson(res);
}

export async function searchGuilds(query: string, signal?: AbortSignal): Promise<GuildPublicSummary[]> {
  const res = await fetch(`/api/guild?q=${encodeURIComponent(query)}`, { signal });
  const data = await parseJson<{ guilds: GuildPublicSummary[] }>(res);
  return data.guilds;
}

export async function createGuild(sessionToken: string, name: string): Promise<GuildMemberView> {
  const res = await fetch("/api/guild/create", {
    method: "POST",
    headers: sessionHeaders(sessionToken),
    body: JSON.stringify({ name }),
  });
  const data = await parseJson<{ guild: GuildMemberView }>(res);
  return data.guild;
}

export async function inviteToGuild(
  sessionToken: string,
  guildId: string,
  toAddress: string,
): Promise<void> {
  const res = await fetch("/api/guild/invite", {
    method: "POST",
    headers: sessionHeaders(sessionToken),
    body: JSON.stringify({ guildId, toAddress }),
  });
  await parseJson(res);
}

export async function respondToInvite(
  sessionToken: string,
  inviteId: string,
  accept: boolean,
): Promise<GuildMemberView | null> {
  const res = await fetch("/api/guild/invite/respond", {
    method: "POST",
    headers: sessionHeaders(sessionToken),
    body: JSON.stringify({ inviteId, accept }),
  });
  const data = await parseJson<{ guild: GuildMemberView | null }>(res);
  return data.guild;
}

export async function requestJoinGuild(sessionToken: string, guildId: string): Promise<void> {
  const res = await fetch("/api/guild/join-request", {
    method: "POST",
    headers: sessionHeaders(sessionToken),
    body: JSON.stringify({ guildId }),
  });
  await parseJson(res);
}

export async function respondToJoinRequest(
  sessionToken: string,
  requestId: string,
  accept: boolean,
): Promise<void> {
  const res = await fetch("/api/guild/join-request/respond", {
    method: "POST",
    headers: sessionHeaders(sessionToken),
    body: JSON.stringify({ requestId, accept }),
  });
  await parseJson(res);
}

export async function leaveGuild(sessionToken: string): Promise<void> {
  const res = await fetch("/api/guild/leave", {
    method: "POST",
    headers: { [SESSION_HEADER]: sessionToken },
  });
  await parseJson(res);
}

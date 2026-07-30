import type { GuildMemberView, GuildPublicSummary, GuildStatusResponse } from "./types";

async function parseJson<T>(res: Response): Promise<T> {
  const data = (await res.json()) as T & { error?: string };
  if (!res.ok) throw new Error(data.error ?? "Request failed");
  return data;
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

export async function createGuild(address: string, name: string): Promise<GuildMemberView> {
  const res = await fetch("/api/guild/create", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ address, name }),
  });
  const data = await parseJson<{ guild: GuildMemberView }>(res);
  return data.guild;
}

export async function inviteToGuild(fromAddress: string, guildId: string, toAddress: string): Promise<void> {
  const res = await fetch("/api/guild/invite", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ fromAddress, guildId, toAddress }),
  });
  await parseJson(res);
}

export async function respondToInvite(
  address: string,
  inviteId: string,
  accept: boolean,
): Promise<GuildMemberView | null> {
  const res = await fetch("/api/guild/invite/respond", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ address, inviteId, accept }),
  });
  const data = await parseJson<{ guild: GuildMemberView | null }>(res);
  return data.guild;
}

export async function requestJoinGuild(address: string, guildId: string): Promise<void> {
  const res = await fetch("/api/guild/join-request", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ address, guildId }),
  });
  await parseJson(res);
}

export async function respondToJoinRequest(
  founderAddress: string,
  requestId: string,
  accept: boolean,
): Promise<void> {
  const res = await fetch("/api/guild/join-request/respond", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ founderAddress, requestId, accept }),
  });
  await parseJson(res);
}

export async function leaveGuild(address: string): Promise<void> {
  const res = await fetch("/api/guild/leave", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ address }),
  });
  await parseJson(res);
}

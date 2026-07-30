import type { FriendsStatusResponse, MessagePrivacy } from "./types";

async function parseJson<T>(res: Response): Promise<T> {
  const data = (await res.json()) as T & { error?: string };
  if (!res.ok) throw new Error(data.error ?? "Request failed");
  return data;
}

export async function fetchFriendsStatus(address: string, signal?: AbortSignal): Promise<FriendsStatusResponse> {
  const res = await fetch(`/api/friends?address=${encodeURIComponent(address)}`, { signal });
  return parseJson(res);
}

export async function updateMessagePrivacy(address: string, messagePrivacy: MessagePrivacy): Promise<void> {
  const res = await fetch("/api/friends/settings", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ address, messagePrivacy }),
  });
  await parseJson(res);
}

export async function sendFriendRequest(fromAddress: string, toAddress: string): Promise<void> {
  const res = await fetch("/api/friends/request", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ fromAddress, toAddress }),
  });
  await parseJson(res);
}

export async function respondToFriendRequest(
  address: string,
  requestId: string,
  accept: boolean,
): Promise<void> {
  const res = await fetch("/api/friends/request/respond", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ address, requestId, accept }),
  });
  await parseJson(res);
}

export async function removeFriend(address: string, friendAddress: string): Promise<void> {
  const res = await fetch("/api/friends/remove", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ address, friendAddress }),
  });
  await parseJson(res);
}

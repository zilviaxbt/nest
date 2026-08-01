/**
 * Browser fetchers for the DM message-request endpoints. Same session idiom as
 * lib/social/client: reads and mutations are authorized by the wallet session
 * token in a header, never by a sent address.
 */

import { SESSION_HEADER } from "@/lib/chat/session-header";

import type { DmThreadsResponse } from "./dm-requests";

async function parseJson<T>(res: Response): Promise<T> {
  const data = (await res.json()) as T & { error?: string };
  if (!res.ok) {
    const error = new Error(data.error ?? "Request failed") as Error & { status?: number };
    error.status = res.status;
    throw error;
  }
  return data;
}

export async function fetchDmThreads(
  sessionToken: string,
  signal?: AbortSignal,
): Promise<DmThreadsResponse> {
  const res = await fetch("/api/chat/dm/threads", {
    headers: { [SESSION_HEADER]: sessionToken },
    signal,
  });
  return parseJson(res);
}

export async function respondToDmRequest(
  sessionToken: string,
  peerAddress: string,
  accept: boolean,
): Promise<void> {
  const res = await fetch("/api/chat/dm/requests/respond", {
    method: "POST",
    headers: { "Content-Type": "application/json", [SESSION_HEADER]: sessionToken },
    body: JSON.stringify({ peerAddress, accept }),
  });
  await parseJson(res);
}

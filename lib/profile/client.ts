/**
 * Browser helpers for the profile API — mirrors lib/social/client.ts.
 * Client-safe: no Node imports; types come from the shared DTO module.
 */

import { SESSION_HEADER } from "@/lib/chat/session-header";
import type { AddressNftsResponse } from "@/lib/explorer/types";
import type { NftAvatar, ProfileWithClaim } from "@/lib/profile/types";

async function parseJson<T>(res: Response): Promise<T> {
  const data = (await res.json()) as T & { error?: string };
  if (!res.ok) {
    const error = new Error(
      (data as { error?: string } | null)?.error ?? "Request failed",
    ) as Error & { status?: number };
    error.status = res.status;
    throw error;
  }
  return data;
}

/** Public profile for an address, or null when unclaimed. */
export async function fetchProfile(
  address: string,
  signal?: AbortSignal,
): Promise<ProfileWithClaim | null> {
  const res = await fetch(`/api/profile?address=${encodeURIComponent(address)}`, { signal });
  return parseJson<ProfileWithClaim | null>(res);
}

/** The wallet's NFTs via the BFF explorer proxy (avatar picker source). */
export async function fetchWalletNfts(
  address: string,
  signal?: AbortSignal,
): Promise<AddressNftsResponse> {
  const res = await fetch(
    `/api/explorer/addresses/${encodeURIComponent(address)}/nfts?limit=100`,
    { signal },
  );
  return parseJson<AddressNftsResponse>(res);
}

export interface SaveProfileInput {
  address: string;
  displayName: string;
  bio: string;
  /** undefined = keep current avatar; null = clear; object = claim this NFT. */
  avatar?: Pick<NftAvatar, "contract" | "tokenId"> | null;
  /** First claim only. */
  nonce?: string;
  signature?: string;
}

/** Claim or update the session wallet's profile. */
export async function saveProfileRequest(
  sessionToken: string,
  input: SaveProfileInput,
): Promise<ProfileWithClaim> {
  const res = await fetch("/api/profile", {
    method: "POST",
    headers: { "Content-Type": "application/json", [SESSION_HEADER]: sessionToken },
    body: JSON.stringify(input),
  });
  return parseJson<ProfileWithClaim>(res);
}

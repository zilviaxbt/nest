/**
 * Browser helpers for the profile API — mirrors lib/social/client.ts.
 * Client-safe: no Node imports; types come from the shared DTO module.
 */

import { SESSION_HEADER } from "@/lib/chat/session-header";
import type { AddressNftsResponse } from "@/lib/explorer/types";
import type {
  NftAvatar,
  ProfileBatchResponse,
  ProfileDirectoryResponse,
  ProfileWithClaim,
} from "@/lib/profile/types";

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

/**
 * Claimed profiles for up to 50 wallets in one call, keyed by LOWERCASED
 * address (unclaimed wallets absent). Feed chat/friends avatar rows from this
 * instead of N single-profile fetches.
 */
export async function fetchProfilesBatch(
  addresses: string[],
  signal?: AbortSignal,
): Promise<ProfileBatchResponse> {
  const res = await fetch(
    `/api/profile/batch?addresses=${encodeURIComponent(addresses.join(","))}`,
    { signal },
  );
  return parseJson<ProfileBatchResponse>(res);
}

/** Recently-claimed profiles (newest first) for the public directory. */
export async function fetchProfileDirectory(
  limit = 20,
  offset = 0,
  signal?: AbortSignal,
): Promise<ProfileDirectoryResponse> {
  const res = await fetch(`/api/profile/directory?limit=${limit}&offset=${offset}`, { signal });
  return parseJson<ProfileDirectoryResponse>(res);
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
  /**
   * Owner-declared social handles. Per field: undefined = keep current,
   * null/empty = clear, string = "@handle"/handle/profile URL (server
   * normalizes to the bare handle or rejects — handles only are stored).
   */
  links?: { x?: string | null; telegram?: string | null };
  /** Initial claim or repair of a legacy profile whose proof is missing. */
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

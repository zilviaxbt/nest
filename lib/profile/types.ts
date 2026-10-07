/**
 * Public profile DTOs shared by the store, API routes and client components.
 * Safe for client + server (no Node/Redis imports).
 *
 * These shapes are a cross-agent contract — change them additively only.
 */

/** Avatar claim: an NFT the wallet owns. imageUrl is resolved at save time. */
export interface NftAvatar {
  contract: string;
  tokenId: string;
  imageUrl: string | null;
  /**
   * When ownership was last re-confirmed against the NFT index (lazy re-check
   * on read; absent on rows saved before the field existed — those fall back
   * to the profile's updatedAt until the next save preserves that older stamp).
   */
  recheckedAt?: number;
}

/**
 * Owner-declared social handles — HANDLES ONLY, never URLs. Outbound links
 * are constructed at render time from the validated handle
 * (lib/profile/social-links.ts xUrl/telegramUrl), so a stored value can never
 * smuggle an arbitrary href. Declared by the verified wallet owner but NOT
 * platform-verified — the UI must say so.
 */
export interface ProfileLinks {
  /** X (Twitter) handle, no "@": 1–15 word chars. */
  x?: string;
  /** Telegram handle, no "@": 5–32 word chars, letter-first. */
  telegram?: string;
}

/** What strangers see on the explorer. All content is validated server-side. */
export interface PublicProfile {
  address: string;
  displayName: string;
  bio: string;
  avatar: NftAvatar | null;
  claimedAt: number;
  updatedAt: number;
  /** Absent on profiles that never declared any social handle. */
  links?: ProfileLinks;
}

/**
 * The one-time wallet signature that claimed the profile, stored verbatim so
 * anyone can re-verify it (viem `verifyMessage`) without trusting our server.
 */
export interface ProfileClaimProof {
  message: string;
  signature: string;
  signedAt: number;
}

/** GET /api/profile payload: the public profile plus its claim proof. */
export type ProfileWithClaim = PublicProfile & { claim: ProfileClaimProof | null };

/**
 * GET /api/profile/batch payload: claimed profiles keyed by LOWERCASED
 * address; wallets without a profile are simply absent (mirrors getProfiles).
 */
export interface ProfileBatchResponse {
  profiles: Record<string, PublicProfile>;
}

/** GET /api/profile/directory payload: recently claimed profiles, newest first. */
export interface ProfileDirectoryResponse {
  items: PublicProfile[];
  total: number;
}

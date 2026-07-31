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
}

/** What strangers see on the explorer. All content is validated server-side. */
export interface PublicProfile {
  address: string;
  displayName: string;
  bio: string;
  avatar: NftAvatar | null;
  claimedAt: number;
  updatedAt: number;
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

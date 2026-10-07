import { NextRequest } from "next/server";
import { verifyMessage } from "viem";
import { z } from "zod";

import { requireWalletSession } from "@/app/api/_lib/session";
import { apiError } from "@/lib/api-error";
import { consumeChatNonce } from "@/lib/chat/auth";
import { explorerClient } from "@/lib/explorer/client";
import { publicCache } from "@/lib/http/cache-headers";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";
import { readJsonBody } from "@/lib/http/read-json-body";
import { refreshStaleAvatars } from "@/lib/profile/avatar-recheck";
import { buildProfileClaimMessage } from "@/lib/profile/sign-message";
import { profileSlug } from "@/lib/profile/slug";
import { normalizeTelegramHandle, normalizeXHandle } from "@/lib/profile/social-links";
import {
  getProfile,
  getProfileByName,
  getProfileClaimProof,
  ProfileNameTakenError,
  saveProfile,
  type NftAvatar,
  type PublicProfile,
} from "@/lib/profile/store";
import type { ProfileLinks, ProfileWithClaim } from "@/lib/profile/types";
import {
  PROFILE_BIO_MAX_LENGTH,
  PROFILE_DISPLAY_NAME_MAX_LENGTH,
  profileValidationMessage,
  validateProfileBio,
  validateProfileDisplayName,
} from "@/lib/profile/validation";
import { rateLimit } from "@/lib/rate-limit";

const getSchema = z.object({
  address: z.string().min(1).max(200),
});

const postSchema = z.object({
  address: z.string().min(1).max(200),
  // Generous raw caps — real limits are enforced post-sanitization below.
  displayName: z.string().min(1).max(PROFILE_DISPLAY_NAME_MAX_LENGTH * 4),
  bio: z
    .string()
    .max(PROFILE_BIO_MAX_LENGTH * 4)
    .optional()
    .default(""),
  // undefined = keep current avatar; null = clear it; object = claim this NFT.
  avatar: z
    .object({ contract: z.string().min(1).max(100), tokenId: z.string().min(1).max(100) })
    .nullable()
    .optional(),
  // Owner-declared social handles. Per field: undefined = keep current,
  // null/empty = clear, string = "@handle" / handle / profile URL — validated
  // below via lib/profile/social-links (handles ONLY are stored, never URLs).
  links: z
    .object({
      x: z.string().max(300).nullable().optional(),
      telegram: z.string().max(300).nullable().optional(),
    })
    .optional(),
  // Required on first claim only (fresh signature over the claim message).
  nonce: z.string().min(16).max(64).optional(),
  signature: z.string().min(1).max(500).optional(),
});


async function profileResponseBody(profile: PublicProfile): Promise<ProfileWithClaim> {
  const claim = await getProfileClaimProof(profile.address);
  return { ...profile, claim };
}

/**
 * GET — a wallet's public profile (or JSON null when unclaimed). Public data,
 * short CDN cache like other explorer data routes.
 */
export async function GET(request: NextRequest) {
  try {
    const limited = await enforceRateLimit(request, "profile-read", 240);
    if (limited) return limited;

    const parsed = getSchema.safeParse({
      address: request.nextUrl.searchParams.get("address") ?? undefined,
    });
    if (!parsed.success) {
      return Response.json({ error: "Address is required" }, { status: 400 });
    }

    const profile = await getProfile(parsed.data.address);
    if (!profile) {
      return Response.json(null, { headers: publicCache(10, 30) });
    }
    // Lazy avatar hygiene: stale ownership gets re-checked (and a sold avatar
    // nulled + persisted) before serving. Bounded so it can never dominate the
    // response path; failures serve the stored profile unchanged.
    const [served] = await refreshStaleAvatars([profile], 2);
    return Response.json(await profileResponseBody(served), {
      headers: publicCache(10, 30),
    });
  } catch (e) {
    console.error("GET /api/profile", e);
    return apiError(e, e instanceof Error && /invalid/i.test(e.message) ? 400 : 500);
  }
}

/**
 * POST — claim or update the session wallet's profile.
 *
 * Identity comes from the wallet session header (same idiom as /api/friends);
 * the body address must match it. First claim additionally requires a fresh
 * signed claim message (chat nonce infra + viem verifyMessage) which is stored
 * verbatim for public verifiability. Avatar claims are ownership-verified
 * against the backend NFT index — never trusted from the client.
 */
export async function POST(request: NextRequest) {
  try {
    const limited = await enforceRateLimit(request, "profile-write", 30);
    if (limited) return limited;

    const session = await requireWalletSession(request);
    if (!session.ok) return session.response;

    const payload = await readJsonBody(request);
    if (!payload.ok) return payload.response;

    const parsed = postSchema.safeParse(payload.data);
    if (!parsed.success) {
      return Response.json(
        { error: "Invalid parameters", details: parsed.error.flatten() },
        { status: 400 },
      );
    }
    const body = parsed.data;

    // The session proves the wallet; the body only names which profile the
    // client thinks it is editing. They must agree.
    if (body.address.toLowerCase() !== session.address.toLowerCase()) {
      return Response.json(
        { error: "Session wallet does not match the profile address" },
        { status: 403 },
      );
    }
    const address = session.address;

    if (
      !(await rateLimit(`profile-write:addr:${address.toLowerCase()}`, 10, 60_000, {
        onRedisFailure: "fail-closed",
      }))
    ) {
      return apiError(new Error("Too many requests"), 429);
    }

    const name = validateProfileDisplayName(body.displayName);
    if (!name.ok) {
      return Response.json({ error: profileValidationMessage("displayName", name) }, { status: 400 });
    }
    const bio = validateProfileBio(body.bio);
    if (!bio.ok) {
      return Response.json({ error: profileValidationMessage("bio", bio) }, { status: 400 });
    }

    // Advisory name-availability check BEFORE the claim signature/nonce is
    // consumed — a first-time claimer shouldn't burn a signed nonce on a name
    // that was never available. Authoritative enforcement (race-proof) stays
    // inside saveProfile's write path; this just fails the obvious case early.
    if (profileSlug(name.value)) {
      const nameOwner = await getProfileByName(name.value);
      if (nameOwner && nameOwner.address.toLowerCase() !== address.toLowerCase()) {
        return Response.json({ error: "That name is taken" }, { status: 409 });
      }
    }

    const existing = await getProfile(address);
    const now = Date.now();

    // Social handles: per field, undefined keeps the current value, null/empty
    // clears it, and a string must normalize to a bare handle or the save 400s
    // with the lib's reason. Only the validated HANDLE is ever stored — links
    // are constructed from it at render time, never taken from the client.
    // Resolved BEFORE the claim signature so a bad handle can't burn a signed
    // nonce (same philosophy as the advisory name check above).
    let xHandle = existing?.links?.x;
    let telegramHandle = existing?.links?.telegram;
    if (body.links) {
      if (body.links.x !== undefined) {
        if (body.links.x === null || body.links.x.trim() === "") {
          xHandle = undefined;
        } else {
          const result = normalizeXHandle(body.links.x);
          if (!result.ok) return Response.json({ error: result.reason }, { status: 400 });
          xHandle = result.handle;
        }
      }
      if (body.links.telegram !== undefined) {
        if (body.links.telegram === null || body.links.telegram.trim() === "") {
          telegramHandle = undefined;
        } else {
          const result = normalizeTelegramHandle(body.links.telegram);
          if (!result.ok) return Response.json({ error: result.reason }, { status: 400 });
          telegramHandle = result.handle;
        }
      }
    }
    const links: ProfileLinks | undefined =
      xHandle || telegramHandle
        ? { ...(xHandle ? { x: xHandle } : {}), ...(telegramHandle ? { telegram: telegramHandle } : {}) }
        : undefined;

    // First claim requires a fresh wallet signature over the claim message —
    // the session alone is not enough to mint a *verifiable* public identity.
    let claimProof: { message: string; signature: string; signedAt: number } | null = null;
    // Existing rows from a partial legacy claim can attach a fresh proof too.
    if (!existing || (!(await getProfileClaimProof(address)) && (body.nonce || body.signature))) {
      if (!body.nonce || !body.signature) {
        return Response.json(
          { error: "Claiming a profile requires a signed claim message" },
          { status: 400 },
        );
      }
      const message = buildProfileClaimMessage({ address, nonce: body.nonce });
      let valid = false;
      try {
        valid = await verifyMessage({
          address,
          message,
          signature: body.signature as `0x${string}`,
        });
      } catch {
        valid = false;
      }
      if (!valid) {
        return Response.json({ error: "Invalid signature" }, { status: 400 });
      }
      if (!(await consumeChatNonce(address, body.nonce))) {
        return Response.json({ error: "Invalid or expired nonce" }, { status: 400 });
      }
      claimProof = { message, signature: body.signature, signedAt: now };
    }

    // Avatar: undefined keeps the current one, null clears, object must be
    // ownership-verified against the backend NFT index right now.
    let avatar: NftAvatar | null;
    if (body.avatar === undefined) {
      avatar = existing?.avatar ? {
        ...existing.avatar,
        recheckedAt: existing.avatar.recheckedAt ?? existing.updatedAt,
      } : null;
    } else if (body.avatar === null) {
      avatar = null;
    } else {
      // Authorization-grade check: uncached (a display cache warmed by public
      // page views must never answer an auth decision) and paged through the
      // wallet's full collection, so owning >100 NFTs doesn't block the rest.
      const requested = body.avatar;
      const owned = await explorerClient.findOwnedNft(address, requested.contract, requested.tokenId);
      if (!owned) {
        // Fail closed: "not found" and "index unreachable" both land here —
        // an avatar is never granted on anything less than verified ownership.
        return Response.json(
          {
            error:
              "Could not verify this wallet owns that NFT — it isn't in the wallet's indexed collection (or the NFT index is briefly unavailable; try again shortly)",
          },
          { status: 403 },
        );
      }
      avatar = { contract: owned.contract, tokenId: owned.tokenId, imageUrl: owned.imageUrl, recheckedAt: now };
    }

    const profile: PublicProfile = {
      address,
      displayName: name.value,
      bio: bio.value,
      avatar,
      claimedAt: existing?.claimedAt ?? now,
      updatedAt: now,
      ...(links ? { links } : {}),
    };

    // Profile and proof are one row/write, so a later index failure cannot leave
    // an identity permanently missing its already-consumed signature proof.
    await saveProfile(profile, claimProof ?? undefined);

    return Response.json(await profileResponseBody(profile), {
      status: existing ? 200 : 201,
      headers: { "Cache-Control": "no-store" },
    });
  } catch (e) {
    // Race-lost claim (another wallet won the slug between the advisory check
    // and the write): clean body, ProfileEditor shows the string verbatim.
    if (e instanceof ProfileNameTakenError) {
      return Response.json({ error: "That name is taken" }, { status: 409 });
    }
    console.error("POST /api/profile", e);
    const msg = e instanceof Error ? e.message : "Failed to save profile";
    const status = /banned/i.test(msg)
      ? 403
      : /invalid|required|must be|cannot|nonce|signature|reserved/i.test(msg)
        ? 400
        : 500;
    return apiError(e, status);
  }
}

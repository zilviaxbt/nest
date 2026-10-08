/**
 * Lazy avatar ownership re-check (the documented v1 debt: sold NFTs kept
 * rendering). On profile READS, avatars whose last ownership check is older
 * than ~6h are re-verified against the NFT index: still owned → stamp
 * `recheckedAt`; sold → null the avatar and persist; index down → change
 * NOTHING (no stamp, so the next read retries). This is hygiene, not
 * authorization — losing an avatar to an outage would be wrong, and an avatar
 * grants nothing, so every failure mode resolves to "keep what we have".
 *
 * Server-only — imports the store and the explorer client.
 */

import { explorerClient } from "@/lib/explorer/client";
import { getProfile, patchProfileAvatar, type PublicProfile } from "@/lib/profile/store";

/** How long a save-time or read-time ownership check stays fresh. */
export const AVATAR_RECHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

/**
 * Paging bound for one re-check. The route-level budget is "no more than
 * about one lookup of added latency"; these are the CACHED display pages
 * (typically warm), so a few of them stay well inside it while still covering
 * 300-NFT wallets. Beyond the bound we refuse to guess (→ "unknown").
 */
const MAX_RECHECK_PAGES = 3;
const RECHECK_PAGE_SIZE = 100;

type OwnershipStatus = "owned" | "not_owned" | "unknown";

/**
 * Three-state ownership probe. `findOwnedNft` cannot serve here: it folds
 * "not owned" and "index unreachable" into one null because its POST caller
 * must fail closed either way — but this path must KEEP the avatar on outage
 * and only null it on a confirmed sale, so the two must be distinguishable.
 * `addressNfts` distinguishes them (null response = unreachable, successful
 * page-through without a hit = not owned). Its short display cache is fine
 * for hygiene: this path only ever DEMOTES an avatar, never grants one —
 * grants still go through the uncached, authorization-grade findOwnedNft.
 */
async function checkAvatarOwnership(
  address: string,
  contract: string,
  tokenId: string,
): Promise<OwnershipStatus> {
  const wantContract = contract.toLowerCase();
  for (let page = 0; page < MAX_RECHECK_PAGES; page++) {
    const res = await explorerClient.addressNfts(
      address,
      RECHECK_PAGE_SIZE,
      page * RECHECK_PAGE_SIZE,
    );
    if (!res) return "unknown"; // index unreachable — never punish an outage
    const hit = res.items.some(
      (n) => n.contract.toLowerCase() === wantContract && n.tokenId === tokenId,
    );
    if (hit) return "owned";
    if ((page + 1) * RECHECK_PAGE_SIZE >= res.total || res.items.length < RECHECK_PAGE_SIZE) {
      return "not_owned"; // full collection paged, token absent — confirmed sold
    }
  }
  return "unknown"; // collection larger than the paging budget — refuse to guess
}

/** Stale = has an avatar whose last ownership check is older than the interval. */
export function avatarNeedsRecheck(profile: PublicProfile, now = Date.now()): boolean {
  if (!profile.avatar) return false;
  // Rows saved before recheckedAt existed fall back to updatedAt — the save
  // itself was an ownership check.
  const lastChecked = profile.avatar.recheckedAt ?? profile.updatedAt;
  return now - lastChecked > AVATAR_RECHECK_INTERVAL_MS;
}

/**
 * Re-check stale avatars in-place before serving `profiles`, persisting any
 * outcome, and return the profiles to serve (same order; non-stale and
 * over-budget entries pass through untouched). `maxRechecks` bounds the added
 * read-path latency per request. A re-check must never add failure modes: any
 * error inside one leaves that profile exactly as stored.
 */
export async function refreshStaleAvatars(
  profiles: PublicProfile[],
  maxRechecks: number,
  now = Date.now(),
): Promise<PublicProfile[]> {
  const out: PublicProfile[] = [];
  let budget = maxRechecks;

  for (const profile of profiles) {
    if (budget <= 0 || !profile.avatar || !avatarNeedsRecheck(profile, now)) {
      out.push(profile);
      continue;
    }
    budget -= 1;
    try {
      const status = await checkAvatarOwnership(
        profile.address,
        profile.avatar.contract,
        profile.avatar.tokenId,
      );
      if (status === "owned") {
        const avatar = { ...profile.avatar, recheckedAt: now };
        const applied = await patchProfileAvatar(profile.address, avatar, profile.avatar);
        out.push((await getProfile(profile.address)) ?? (applied ? { ...profile, avatar } : profile));
      } else if (status === "not_owned") {
        const applied = await patchProfileAvatar(profile.address, null, profile.avatar);
        out.push((await getProfile(profile.address)) ?? (applied ? { ...profile, avatar: null } : profile));
      } else {
        out.push(profile); // unknown: keep, do not stamp — retried next read
      }
    } catch {
      out.push(profile); // hygiene never breaks the read path
    }
  }
  return out;
}

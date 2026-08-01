/**
 * Pure display derivations for profile directory cards (/social Community)
 * and the explorer's recently-claimed strip. No React, no side effects —
 * unit-tested in directory-display.test.ts.
 *
 * Safe for client + server (composes over lib/explorer/format only).
 */

import { timeAgo } from "@/lib/explorer/format";

/**
 * First-page size shared by /social's server render and the client-side
 * "Show more" paging — lives here (not in the component) so the server page
 * can import it without pulling a "use client" module across the boundary.
 */
export const PROFILE_DIRECTORY_PAGE_SIZE = 12;

/**
 * "Claimed 5m ago" card label. Profile timestamps are unix MILLISECONDS
 * (Date.now() at claim time) while the explorer's timeAgo idiom takes
 * seconds — this is the one place that converts. Unusable timestamps
 * (0/missing/NaN) return null so cards omit the line instead of rendering
 * "Claimed —".
 */
export function claimedAgoLabel(claimedAtMs: number | null | undefined): string | null {
  if (!claimedAtMs || !Number.isFinite(claimedAtMs) || claimedAtMs <= 0) return null;
  return `Claimed ${timeAgo(Math.floor(claimedAtMs / 1000))}`;
}

/**
 * First non-empty line of a bio, trimmed, for one-line card previews (bios
 * allow up to 4 newlines). Empty/whitespace-only bios → "" so cards skip the
 * row entirely.
 */
export function bioPreview(bio: string | null | undefined): string {
  if (!bio) return "";
  for (const line of bio.split("\n")) {
    const trimmed = line.trim();
    if (trimmed) return trimmed;
  }
  return "";
}

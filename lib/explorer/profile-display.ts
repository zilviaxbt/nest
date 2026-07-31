/**
 * Pure display derivations for claimed profiles on the explorer.
 * No React, no side effects — unit-tested in profile-display.test.ts.
 */

import { shortenAddress } from "./format";

/**
 * Page <title> for an address page: claimed profiles read
 * "DisplayName (0x1234…abcd)" so they are findable by name; unclaimed
 * addresses fall back to "<kind> 0x1234…abcd". Display names are validated
 * and sanitized server-side at claim time — this only composes.
 */
export function addressPageTitle(
  displayName: string | null | undefined,
  address: string,
  kind = "Address",
): string {
  const name = displayName?.trim();
  const short = shortenAddress(address);
  return name ? `${name} (${short})` : `${kind} ${short}`;
}

/**
 * Avatar fallback monogram: initials of the first two words of the display
 * name (a single-word name contributes just its first character), uppercased;
 * "?" when there is nothing usable.
 */
export function profileMonogram(displayName: string | null | undefined): string {
  const name = displayName?.trim();
  if (!name) return "?";
  const initials = name
    .split(/\s+/)
    .slice(0, 2)
    .map((w) => w[0])
    .join("");
  return initials ? initials.toUpperCase() : "?";
}

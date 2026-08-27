/**
 * Pure display derivations for NFT tiles (NftGrid, collection views).
 * No React, no side effects — unit-tested in nft-display.test.ts.
 */

import type { NftItem } from "./types";

/**
 * Tile caption / link title: "Collection Name #123", falling back through
 * symbol to a bare "#tokenId" when the contract exposes neither.
 */
export function nftDisplayName(item: Pick<NftItem, "name" | "symbol" | "tokenId">): string {
  const label = item.name?.trim() || item.symbol?.trim();
  return label ? `${label} #${item.tokenId}` : `#${item.tokenId}`;
}

/**
 * Token ids are uint256 decimal strings — some collections use hashes with 70+
 * digits. Middle-truncate past `max` so captions never blow up the tile.
 */
export function formatTokenId(tokenId: string, max = 10): string {
  if (tokenId.length <= max) return tokenId;
  const keep = Math.max(2, Math.floor((max - 1) / 2));
  return `${tokenId.slice(0, keep)}…${tokenId.slice(-keep)}`;
}

/**
 * Monogram for the placeholder tile: the collection symbol (≤4 chars), else
 * initials of the first two words of the name, else "NFT".
 */
export function nftMonogram(item: Pick<NftItem, "name" | "symbol">): string {
  const symbol = item.symbol?.trim();
  if (symbol) return symbol.slice(0, 4).toUpperCase();
  const name = item.name?.trim();
  if (name) {
    const initials = name
      .split(/\s+/)
      .slice(0, 2)
      .map((w) => w[0])
      .join("");
    if (initials) return initials.toUpperCase();
  }
  return "NFT";
}

/**
 * Placeholder gradients reuse the badge palette already in the explorer
 * (purple/blue/cyan/fuchsia/indigo/sky) at whisper opacity — no new colors.
 * Deterministic per (contract, tokenId) so a tile keeps its look across
 * renders and pages.
 */
const PLACEHOLDER_GRADIENTS = [
  "from-purple-500/20 via-purple-500/5 to-blue-500/15",
  "from-blue-500/20 via-blue-500/5 to-cyan-500/15",
  "from-fuchsia-500/20 via-fuchsia-500/5 to-purple-500/15",
  "from-cyan-500/20 via-cyan-500/5 to-sky-500/15",
  "from-indigo-500/20 via-indigo-500/5 to-fuchsia-500/15",
  "from-sky-500/20 via-sky-500/5 to-indigo-500/15",
] as const;

export function placeholderGradient(contract: string, tokenId: string): string {
  const key = `${contract.toLowerCase()}|${tokenId}`;
  let hash = 0;
  for (let i = 0; i < key.length; i++) {
    hash = (hash * 31 + key.charCodeAt(i)) | 0;
  }
  return PLACEHOLDER_GRADIENTS[Math.abs(hash) % PLACEHOLDER_GRADIENTS.length];
}

/**
 * Hosts allowed by next.config `images.remotePatterns` (keep in sync). NFT
 * image URLs from tokenURI can point anywhere; next/image's optimizer throws
 * for hosts outside the allowlist, so those fall back to a plain <img>.
 */
const NEXT_IMAGE_HOSTS = new Set([
  "assets.coingecko.com",
  "coin-images.coingecko.com",
  "dd.dexscreener.com",
  "cdn.dexscreener.com",
  "raw.githubusercontent.com",
  "robinhoodchain.blockscout.com",
  "ipfs.io",
  "cloudflare-ipfs.com",
  "gateway.pinata.cloud",
  // LaunchImageJob's gateway rotation includes dweb.link since 2026-08-27
  // (cloudflare-ipfs.com died; stored URLs may now point here).
  "dweb.link",
]);

const NEXT_IMAGE_WILDCARD_SUFFIXES = [".blockscout.com", ".ipfs.io"];

/** Whether `url` may go through next/image (https + allowlisted host). */
export function isNextImageAllowed(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  const host = parsed.hostname.toLowerCase();
  if (NEXT_IMAGE_HOSTS.has(host)) return true;
  return NEXT_IMAGE_WILDCARD_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

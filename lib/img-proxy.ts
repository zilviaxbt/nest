/**
 * IPFS image proxying — why token logos "randomly" vanished (2026-08-23).
 *
 * Many token logos live on IPFS, stored as public-gateway URLs (ipfs.io,
 * pinata) or raw ipfs:// URIs. Public gateways aggressively rate-limit: a
 * screener page requesting dozens of row images at once gets 429/504'd, the
 * <img> errors, and the letter-avatar fallback renders — data present,
 * pixels missing. The fix is to serve those images from OUR origin:
 * `/api/ipfs/[...path]` fetches once server-side (with gateway fallbacks)
 * and caches — IPFS content is immutable by construction, so cached forever.
 *
 * `proxiedImageUrl` is the rewrite applied at the serving choke points
 * (nest-indexer adapter's logoUrl, the token-images BFF). Non-IPFS URLs
 * pass through untouched.
 */

/** Known public IPFS gateways whose /ipfs/<cid-path> we re-home to our proxy. */
const GATEWAY_RE =
  /^https?:\/\/(?:ipfs\.io|gateway\.pinata\.cloud|[a-z0-9-]+\.mypinata\.cloud|cloudflare-ipfs\.com|dweb\.link|w3s\.link|nftstorage\.link|4everland\.io)\/ipfs\/(.+)$/i;

/** ipfs://CID or ipfs://ipfs/CID (both appear in the wild). */
const IPFS_SCHEME_RE = /^ipfs:\/\/(?:ipfs\/)?(.+)$/i;

/** CID-path sanity: CID segment then optional path, no traversal or query games. */
const CID_PATH_RE = /^[a-zA-Z0-9]{32,128}(?:\/[a-zA-Z0-9._-]+)*$/;

export function validIpfsPath(path: string): boolean {
  return path.length <= 1024 && CID_PATH_RE.test(path) &&
    path.split("/").every((segment) => segment !== "." && segment !== "..");
}

/** Extract the ipfs path (cid[/file…]) from any recognized IPFS-ish URL. */
export function ipfsPathOf(url: string | null | undefined): string | null {
  const trimmed = url?.trim();
  if (!trimmed) return null;
  const m = GATEWAY_RE.exec(trimmed) ?? IPFS_SCHEME_RE.exec(trimmed);
  if (!m) return null;
  // Strip query/fragment the gateway URL may carry — the CID identifies the
  // content; gateway params (size hints) don't survive re-homing.
  const path = m[1].split(/[?#]/, 1)[0];
  return validIpfsPath(path) ? path : null;
}

/**
 * Rewrite an IPFS-gateway (or ipfs://) image URL onto our own proxy route.
 * Anything unrecognized returns unchanged — including null.
 */
export function proxiedImageUrl<T extends string | null | undefined>(url: T): string | T {
  const path = ipfsPathOf(url ?? null);
  return path ? `/api/ipfs/${path}` : url;
}

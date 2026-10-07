import { createHash, timingSafeEqual } from "node:crypto";
import { ISO_3166_ALPHA2 } from "@/lib/geo/iso-3166-alpha2";

/**
 * The requester's country, as asserted by Nest's own Cloudflare edge.
 *
 * SERVER-ONLY (Node runtime): it holds the edge secret comparison, so it must
 * never be reachable from a client component (swap/config/client-graph.test.ts).
 *
 * The header is written ONLY by the Cloudflare Request Header Transform Rule
 * "nest-edge-geo" (runbook: deploy/droplet/README.md → Swap region block), whose
 * "Set dynamic" action overwrites any copy a client sent:
 *
 *     x-nest-edge-geo: v1|<ip.src.country>|<shared secret>
 *
 * The secret binds the value to that rule, so a request that reaches the app any
 * other way (localhost, a WireGuard peer, another proxy, a forged header) carries
 * no valid secret and resolves to an unknown country. Nothing else is ever read
 * for this purpose: not CF-IPCountry, X-Forwarded-For, X-Real-IP, Accept-Language,
 * the browser's timezone, or any body or query field.
 */
export const EDGE_GEO_HEADER = "x-nest-edge-geo";
const MAX_HEADER_LENGTH = 256;

export type EdgeCountryReason =
  | "edge" // verified: the country is trustworthy
  | "no_secret" // SWAP_EDGE_GEO_SECRET unset on this deployment
  | "missing" // header absent or empty
  | "malformed" // not exactly v1|CC|SECRET, a duplicate (comma-joined), or too long
  | "bad_secret" // secret mismatch (forged, or a rotation half-done)
  | "unknown_code"; // XX, T1, EU, lower-case, empty, or not an assigned ISO 3166-1 code

export interface EdgeCountry {
  /** ISO 3166-1 alpha-2, upper case; null when the country is unknown. */
  country: string | null;
  reason: EdgeCountryReason;
}

/** Constant time over fixed-length digests: no early exit, no length leak. */
export function secretsMatch(provided: string, expected: string): boolean {
  const digest = (s: string) => createHash("sha256").update(s, "utf8").digest();
  return timingSafeEqual(digest(provided), digest(expected));
}

/**
 * Parse the edge header against the configured secrets (two during a rotation).
 * Never throws on header content and never echoes it: callers log the reason only.
 */
export function resolveEdgeCountry(value: string | null, secrets: readonly string[]): EdgeCountry {
  if (secrets.length === 0) return { country: null, reason: "no_secret" };
  if (!value) return { country: null, reason: "missing" };
  // A repeated header arrives comma-joined; no single valid value contains a comma.
  if (value.length > MAX_HEADER_LENGTH || value.includes(",")) return { country: null, reason: "malformed" };
  const parts = value.split("|");
  if (parts.length !== 3 || parts[0] !== "v1") return { country: null, reason: "malformed" };
  const code = parts[1]!;
  let ok = false;
  for (const s of secrets) ok = secretsMatch(parts[2]!, s) || ok; // every configured secret is compared
  if (!ok) return { country: null, reason: "bad_secret" };
  if (!ISO_3166_ALPHA2.has(code)) return { country: null, reason: "unknown_code" };
  return { country: code, reason: "edge" };
}

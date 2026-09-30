import { timingSafeEqual } from "node:crypto";

/**
 * Compares a caller-supplied secret against the configured one in constant
 * time, so response timing cannot be used to guess the secret byte by byte.
 *
 * Shared by the public API's `x-nest-api-token` check (ApiServer) and the ops
 * dashboard's `x-nest-ops-token` check (MonitoringServer). It was lifted out of
 * ApiServer unchanged when the dashboard token started guarding writes that
 * matter; there must be exactly one of these in the codebase.
 *
 * A length mismatch returns false without calling `timingSafeEqual` (which
 * throws on unequal lengths). That leaks the secret's LENGTH through timing,
 * which is the accepted trade-off of every length-checked constant-time
 * compare — the alternative is padding both sides, and the token lengths here
 * are already public convention (long random strings).
 */
export function secretsMatch(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

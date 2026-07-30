/**
 * When true, premium gates are disabled and all users are treated as premium.
 * - `NEXT_PUBLIC_PREMIUM_BYPASS=true` — force unlock (local/staging)
 * - `NEXT_PUBLIC_PREMIUM_BYPASS=false` — force lock even in dev
 * - unset in development — bypass enabled by default for local work
 * - unset in production — locked (set env explicitly to unlock staging)
 */
export function isPremiumBypassEnabled(): boolean {
  const flag = process.env.NEXT_PUBLIC_PREMIUM_BYPASS;
  if (flag === "1" || flag === "true") return true;
  if (flag === "0" || flag === "false") return false;
  return process.env.NODE_ENV === "development";
}

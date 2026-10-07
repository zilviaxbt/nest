/**
 * SERVER-ONLY. Never import from `swap/config/swap-config.ts`, `swap/rpc/*`,
 * `lib/swap/*` or any module reachable from a client component.
 *
 * Region configuration for the Stock Token swap block. It lives apart from
 * swap-config.ts on purpose: swap-config.ts is in the browser bundle
 * (lib/liquidity/actions.ts → swap/rpc/rpc-clients.ts → swap-config.ts), and
 * this module must not ship the country list, the registry or the
 * "no secret configured" warning to visitors. swap/config/client-graph.test.ts
 * pins that separation.
 *
 * Built lazily on first use and cached for the life of the process, so a change
 * takes effect with `pm2 restart` and no code change. An invalid value never
 * throws into a route: the config FAILS CLOSED FOR STOCK TOKENS ONLY. No edge
 * secret and no dev override is trusted, so every requester's country is
 * unknown and every Stock Token swap is refused, while swaps of every other
 * token keep working; `region.config_invalid` is logged with each problem as
 * `Invalid Nest Swap region configuration: <VAR>: <rule>`, never the value (one
 * of them is a secret). A malformed SWAP_STOCK_TOKENS_EXTRA entry is reported
 * and its well-formed neighbours still apply; every token address readable from
 * it is blocked anyway, on chains 1 and 4663, and named in the problem (public
 * data). Only those named addresses are known to be blocked, so the problem
 * always says any other listing in the entry is NOT blocked, and the
 * region.config_invalid effect then names that exception.
 *
 *   SWAP_STOCK_TOKEN_EXTRA_BLOCKED_COUNTRIES
 *                                       comma/space-separated ISO alpha-2 codes ADDED to
 *                                       DEFAULT_STOCK_TOKEN_BLOCKED_COUNTRIES; it can never remove one
 *                                       (every default code is a stated legal restriction, so dropping
 *                                       one is a reviewed code change, never an env edit)
 *   SWAP_EDGE_GEO_SECRET                1 secret (2, comma-separated, only during a rotation); must
 *                                       equal the Cloudflare rule's; unset = every country is unknown
 *   SWAP_DEV_COUNTRY                    local development only: pretend every request comes from here;
 *                                       refused when NODE_ENV=production (staging runs production too)
 *   SWAP_STOCK_TOKENS_EXTRA             emergency add-only Stock Tokens until the registry is
 *                                       regenerated: chainId:address:SYMBOL,…
 */

import { isAddress } from "viem";
import { ISO_3166_ALPHA2 } from "@/lib/geo/iso-3166-alpha2";
import { swapLogger } from "../observability/logger";

/**
 * Default restricted list (docs: the swap region block spec, Appendix B):
 * - US and its territories (17 CFR 230.902(l): "'United States' means the United
 *   States of America, its territories and possessions…"), which geolocate under
 *   their own codes: PR, GU, VI, AS, MP, UM;
 * - CA, GB, CH, AE (Robinhood: "subject to restrictions in other jurisdictions,
 *   including without limitation Canada, the United Kingdom, Switzerland, UAE");
 * - the issuer's Prohibited Investors list (docs.robinhood.com/rhj/restricted-jurisdictions):
 *   CU, IR, KP, SY, RU, BY, UA, SD, SS, MM, VE. Blocking UA and RU whole also
 *   covers Crimea, Sevastopol and the occupied oblasts however their IPs geolocate.
 */
export const DEFAULT_STOCK_TOKEN_BLOCKED_COUNTRIES: readonly string[] = [
  "US", "PR", "GU", "VI", "AS", "MP", "UM",
  "CA", "GB", "CH", "AE",
  "CU", "IR", "KP", "SY", "RU", "BY", "UA", "SD", "SS", "MM", "VE",
];

/** Chains a Stock Token can be listed on (mirrors swap/domain/chains.ts). */
const EXTRA_CHAIN_IDS: ReadonlySet<number> = new Set([1, 4663]);
const SECRET_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;
const EXTRA_SYMBOL_PATTERN = /^[A-Za-z0-9._-]{1,16}$/;
/** Any EVM address inside a malformed extras entry (case-insensitive, not part of a longer hex run). */
const ADDRESS_IN_ENTRY = /0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g;
const MAX_SECRETS = 2;

/** Marks a malformed extras entry from which no address could be read: its token is NOT blocked. */
export const UNREADABLE_EXTRA = "no address could be read from it, so its token is NOT blocked";
/**
 * Ends every other malformed-entry problem. One entry can hold several listings
 * (joined with ';', say) and only the readable addresses are known, so the
 * report never implies the rest are blocked.
 */
export const PARTLY_READ_EXTRA = "any other listing in this entry is NOT blocked";
/** Present in every malformed-extras problem: the effect line then names the exception. */
const NOT_BLOCKED = "is NOT blocked";

export interface StockTokenExtra {
  readonly chainId: number;
  /** Lower-case. */
  readonly address: string;
  /** Null for an address recovered from a malformed entry: display falls back to the on-chain symbol. */
  readonly symbol: string | null;
}

export interface RegionConfig {
  readonly blockedCountries: ReadonlySet<string>;
  readonly edgeGeoSecrets: readonly string[];
  readonly devCountry?: string;
  /** Keyed `${chainId}:${lower-case address}`, exactly like tokenKey(). */
  readonly stockTokenExtras: ReadonlyMap<string, StockTokenExtra>;
  /**
   * Set when any region variable is invalid: one `Invalid Nest Swap region
   * configuration: <VAR>: <rule>` per problem, never the value. While set, the
   * block fails closed for Stock Tokens (edgeGeoSecrets is empty and devCountry
   * unset, so every country is unknown) and every other swap is untouched.
   */
  readonly invalid?: readonly string[];
}

function fail(variable: string, rule: string): never {
  throw new Error(`Invalid Nest Swap region configuration: ${variable}: ${rule}`);
}

/** Validates one country code without echoing it; `where` names its position. */
function countryCode(variable: string, raw: string, where: string): string {
  const code = raw.toUpperCase();
  if (code === "UK") fail(variable, `${where} is UK, which is not an ISO 3166-1 code; use GB`);
  if (!ISO_3166_ALPHA2.has(code)) fail(variable, `${where} is not an assigned ISO 3166-1 alpha-2 code`);
  return code;
}

/**
 * The default list plus any extra codes. Add-only by construction: an operator
 * who sets "VG" meaning to add the BVI must not silently unblock the 21 other
 * default jurisdictions, as a replacing list would.
 */
function parseBlockedCountries(raw: string | undefined): ReadonlySet<string> {
  const VAR = "SWAP_STOCK_TOKEN_EXTRA_BLOCKED_COUNTRIES";
  const entries = (raw ?? "").split(/[\s,]+/).filter((s) => s.length > 0);
  const extra = entries.map((e, i) => countryCode(VAR, e, `entry ${i + 1}`));
  return new Set([...DEFAULT_STOCK_TOKEN_BLOCKED_COUNTRIES, ...extra]);
}

function parseSecrets(raw: string | undefined): readonly string[] {
  const VAR = "SWAP_EDGE_GEO_SECRET";
  if (!raw || raw.trim() === "") return [];
  const parts = raw.split(",").map((s) => s.trim());
  if (parts.length > MAX_SECRETS) fail(VAR, `at most ${MAX_SECRETS} comma-separated secrets (2 only during a rotation)`);
  parts.forEach((s, i) => {
    if (!SECRET_PATTERN.test(s)) fail(VAR, `secret ${i + 1} must be 32-128 base64url characters [A-Za-z0-9_-]`);
  });
  return [...new Set(parts)];
}

function parseDevCountry(raw: string | undefined, isProd: boolean): string | undefined {
  const VAR = "SWAP_DEV_COUNTRY";
  if (!raw || raw.trim() === "") return undefined;
  if (isProd) fail(VAR, "is not allowed when NODE_ENV=production (staging runs production too)");
  return countryCode(VAR, raw.trim(), "the value");
}

/**
 * Parses each entry on its own, so its well-formed neighbours still apply (an
 * emergency listing must not be lost to a typo in the next one). A malformed
 * entry still names a token the operator meant to block, so every address that
 * can be read out of it is blocked anyway, on every supported chain
 * (over-blocking is the safe direction), and the problem names it; an entry with
 * no readable address is reported as NOT blocked.
 */
function parseExtras(
  raw: string | undefined,
  problems: string[],
): ReadonlyMap<string, StockTokenExtra> {
  const VAR = "SWAP_STOCK_TOKENS_EXTRA";
  const out = new Map<string, StockTokenExtra>();
  const entries = (raw ?? "").split(/[\s,]+/).filter((s) => s.length > 0);
  entries.forEach((entry, i) => {
    try {
      const where = `entry ${i + 1}`;
      const parts = entry.split(":");
      if (parts.length !== 3) fail(VAR, `${where} must be chainId:address:SYMBOL`);
      const [chainRaw, address, symbol] = parts as [string, string, string];
      const chainId = /^\d+$/.test(chainRaw) ? Number(chainRaw) : NaN;
      if (!EXTRA_CHAIN_IDS.has(chainId)) fail(VAR, `${where} chainId must be 1 or 4663`);
      if (!isAddress(address)) fail(VAR, `${where} address is not a valid (checksummed or lower-case) address`);
      if (!EXTRA_SYMBOL_PATTERN.test(symbol)) fail(VAR, `${where} SYMBOL must match [A-Za-z0-9._-]{1,16}`);
      const lower = address.toLowerCase();
      out.set(`${chainId}:${lower}`, { chainId, address: lower, symbol });
    } catch (e) {
      const found = [...new Set((entry.match(ADDRESS_IN_ENTRY) ?? []).map((a) => a.toLowerCase()))];
      for (const address of found) {
        for (const chainId of EXTRA_CHAIN_IDS) {
          const key = `${chainId}:${address}`;
          // A well-formed entry for the same token keeps its symbol.
          if (!out.has(key)) out.set(key, { chainId, address, symbol: null });
        }
      }
      problems.push(
        found.length > 0
          ? `${(e as Error).message}; blocked anyway on chains 1 and 4663: ${found.join(", ")}; ${PARTLY_READ_EXTRA}`
          : `${(e as Error).message}; ${UNREADABLE_EXTRA}`,
      );
    }
  });
  return out;
}

function build(): RegionConfig {
  const env = process.env;
  const isProd = env.NODE_ENV === "production";
  const problems: string[] = [];
  // Each variable is parsed on its own, so every bad one is reported by name.
  const attempt = <T>(parse: () => T, fallback: T): T => {
    try {
      return parse();
    } catch (e) {
      problems.push((e as Error).message);
      return fallback;
    }
  };
  const blockedCountries = attempt<ReadonlySet<string>>(
    () => parseBlockedCountries(env.SWAP_STOCK_TOKEN_EXTRA_BLOCKED_COUNTRIES),
    new Set(DEFAULT_STOCK_TOKEN_BLOCKED_COUNTRIES),
  );
  const edgeGeoSecrets = attempt<readonly string[]>(() => parseSecrets(env.SWAP_EDGE_GEO_SECRET), []);
  const devCountry = attempt<string | undefined>(() => parseDevCountry(env.SWAP_DEV_COUNTRY, isProd), undefined);
  const stockTokenExtras = parseExtras(env.SWAP_STOCK_TOKENS_EXTRA, problems);
  if (problems.length === 0) return { blockedCountries, edgeGeoSecrets, devCountry, stockTokenExtras };
  // Fail closed for Stock Tokens only: trust no edge secret and no dev override,
  // so every requester's country is unknown and refused for them; every other
  // swap never consults this config's verdict and keeps working.
  return { blockedCountries, edgeGeoSecrets: [], devCountry: undefined, stockTokenExtras, invalid: problems };
}

let cached: RegionConfig | null = null;

export function getRegionConfig(): RegionConfig {
  if (cached) return cached;
  const cfg = build();
  cached = cfg;
  // Field names stay clear of the logger's `secret` redaction pattern.
  swapLogger.info("region.config", {
    blockedCountries: [...cfg.blockedCountries].join(","),
    edgeGeoConfigured: cfg.edgeGeoSecrets.length > 0,
    devCountry: cfg.devCountry,
    stockTokenExtras: cfg.stockTokenExtras.size,
    valid: !cfg.invalid,
  });
  if (cfg.invalid) {
    const someNotBlocked = cfg.invalid.some((p) => p.includes(NOT_BLOCKED));
    swapLogger.error("region.config_invalid", {
      problems: [...cfg.invalid],
      effect: someNotBlocked
        ? "every Stock Token swap is refused in every country until this is fixed, EXCEPT any token in a malformed SWAP_STOCK_TOKENS_EXTRA entry that the problems do not name as blocked anyway: those stay tradable everywhere; other swaps are unaffected"
        : "every Stock Token swap is refused in every country until this is fixed; other swaps are unaffected",
    });
  } else if (process.env.NODE_ENV === "production" && cfg.edgeGeoSecrets.length === 0) {
    swapLogger.warn("region.edge_geo_unconfigured", { effect: "every Stock Token swap is refused" });
  }
  return cfg;
}

/** Test-only reset so different env fixtures can be exercised. */
export function resetRegionConfigCache(): void {
  cached = null;
}

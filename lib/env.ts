import { z } from "zod";

/**
 * Shared runtime configuration, validated once at module load.
 *
 * An unset variable is fine and takes its documented default; a variable that is
 * set to an unusable value is a deployment bug and throws with the offending key
 * names. Nothing is ever silently swapped for a default it was not given.
 *
 * Reached from client components too (lib/pair-reverse, lib/explorer/flags), but
 * only the NEXT_PUBLIC_* keys carry values in the browser and those are inlined
 * at build time — so a bad one fails `next build` server-side before any bundle
 * that could throw is shipped.
 */

const optionalUrl = z
  .string()
  .optional()
  .transform((v) => (v && v.length > 0 ? v : undefined));

const optionalAddress = z
  .string()
  .optional()
  .transform((v) => (v && v.length > 0 ? v : undefined));

const envSchema = z.object({
  ACTIVE_CHAIN: z.enum(["robinhood", "ethereum", "base"]).default("robinhood"),
  RPC_URL: optionalUrl,
  CHAIN_ID: z.coerce.number().default(0),
  NATIVE_CURRENCY_NAME: z.string().default("Ether"),
  NATIVE_CURRENCY_SYMBOL: z.string().default("ETH"),
  NATIVE_CURRENCY_DECIMALS: z.coerce.number().default(18),
  EXPLORER_URL: optionalUrl,
  EXPLORER_API_URL: optionalUrl,
  EXPLORER_API_KEY: z.string().optional(),
  /**
   * Blockscout instance for Ethereum-mainnet wallet balances (swap token
   * autofill). The public instance works unauthenticated; self-host or proxy
   * if rate limits bite.
   */
  ETHEREUM_BLOCKSCOUT_URL: z
    .string()
    .optional()
    .transform((v) =>
      v && v.length > 0 ? v.replace(/\/$/, "") : "https://eth.blockscout.com"
    ),
  INDEXER_URL: optionalUrl,
  /**
   * Base URL of our self-hosted Nest backend REST API (server-side only).
   * Defaults to the local backend started via `npm run dev` in ./backend.
   */
  NEST_API_URL: z
    .string()
    .optional()
    .transform((v) => (v && v.length > 0 ? v.replace(/\/$/, "") : "http://localhost:4000/api")),
  /**
   * Shared secret for the Nest backend's optional API gate, sent as
   * `x-nest-api-token` and matching `API_AUTH_TOKEN` there. Unset means the gate
   * is off, which is the supported default. Server-only and deliberately not
   * NEXT_PUBLIC_: a public name would inline the secret into the browser bundle.
   */
  NEST_API_TOKEN: z.string().optional(),
  /** nest | dexscreener | http | placeholder — default nest (our own backend) */
  INDEXER_PROVIDER: z
    .enum(["nest", "dexscreener", "http", "placeholder"])
    .optional()
    .default("nest"),
  /** DexScreener chainId path segment (e.g. robinhood, ethereum, base) */
  DEXSCREENER_CHAIN_ID: z.string().optional().default("robinhood"),
  PRICE_API_URL: optionalUrl,
  DEX_FACTORY_ADDRESS: optionalAddress,
  DEX_ROUTER_ADDRESS: optionalAddress,
  WRAPPED_NATIVE_ADDRESS: optionalAddress,
  MULTICALL_ADDRESS: optionalAddress,
  DEX_URL: optionalUrl,
  /** NOXA Fun (or other) launchpad */
  LAUNCHPAD_URL: optionalUrl,
  LAUNCH_FACTORY_ADDRESS: optionalAddress,
  /** Robinhood NOXA graduation target is 4.2 ETH */
  LAUNCH_GRADUATION_TARGET_ETH: z.coerce.number().default(4.2),
  /** How far back to scan TokenLaunched (newest NOXA RH launches can be >1M blocks old) */
  LAUNCH_LOOKBACK_BLOCKS: z.coerce.number().default(2_000_000),
  PREMIUM_TOKEN_ADDRESS: optionalAddress,
  PREMIUM_RECIPIENT: optionalAddress,
  PREMIUM_AMOUNT: z.coerce.number().default(0),
  PREMIUM_WINDOW_DAYS: z.coerce.number().default(30),
  NEXT_PUBLIC_APP_URL: optionalUrl,
  NEXT_PUBLIC_EXPLORER_URL: optionalUrl,
  NEXT_PUBLIC_DEX_URL: optionalUrl,
  NEXT_PUBLIC_PREMIUM_TOKEN_SYMBOL: z.string().default("NEST"),
  CACHE_TTL_SECONDS: z.coerce.number().default(60),
  /**
   * Redis for shared rate limits / cache across Next.js instances.
   * Leave unset for local single-process in-memory fallback.
   */
  REDIS_URL: optionalUrl,
  /** Nest Explorer public feature flags (UX only — backend enforces security). */
  NEXT_PUBLIC_EXPLORER_ENABLED: z.string().optional().default("true"),
  NEXT_PUBLIC_EXPLORER_LIVE_ACTIVITY_ENABLED: z.string().optional().default("true"),
  NEXT_PUBLIC_EXPLORER_GRAPH_ENABLED: z.string().optional().default("true"),
  /** EIP-155 chain id used by explorer links/labels (Robinhood Chain = 4663). */
  NEXT_PUBLIC_EXPLORER_CHAIN_ID: z.coerce.number().default(4663),
  /**
   * Which forwarded headers a proxy in front of this deployment overwrites, and
   * may therefore be believed when resolving the client IP:
   *   none            — believe nothing; every request shares one limiter bucket
   *   cloudflare      — cf-connecting-ip only
   *   x-real-ip       — x-real-ip only
   *   x-forwarded-for — x-forwarded-for only
   *   all             — cf-connecting-ip, then x-real-ip, then x-forwarded-for
   * Set this to `none` (or to the single header your proxy rewrites) whenever the
   * Next server itself is reachable from the internet: anything else lets a
   * client pick its own rate-limit bucket.
   *
   * The unset default stays `all` until every deployment is confirmed to set the
   * variable: a `none` default would put all visitors of a deployment that never
   * set it into one bucket. Production logs once at startup while it is unset
   * (lib/http/client-ip.ts).
   */
  TRUST_PROXY_HEADERS: z
    .enum(["none", "cloudflare", "x-real-ip", "x-forwarded-for", "all"])
    .optional()
    .default("all"),
  /**
   * How many rightmost x-forwarded-for entries our own infrastructure appended.
   * A proxy appends, so only the rightmost entries are not client-supplied:
   * 1 = one proxy (nginx, or Cloudflare straight to the app), 2 = Cloudflare in
   * front of nginx, and so on.
   *
   * Deliberately has NO default. Guessing one hop on a two-hop path resolves every
   * request to the edge's address and collapses every user behind it into a single
   * rate-limit bucket; unset therefore falls back to the historical leftmost-entry
   * behaviour instead. Once set, a chain shorter than the count is ignored.
   * See lib/http/client-ip.ts.
   */
  TRUSTED_PROXY_HOPS: z.coerce.number().int().min(1).max(10).optional(),
});

export type Env = z.infer<typeof envSchema>;

/**
 * Treat a blank variable exactly like an unset one so both take the documented
 * default. `.env` files are full of `KEY=` placeholders, and without this an
 * empty `ACTIVE_CHAIN=` would be a hard failure rather than "not configured".
 */
function withoutBlanks(source: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    const trimmed = value?.trim();
    if (trimmed) out[key] = trimmed;
  }
  return out;
}

function loadEnv(): Env {
  // Each `process.env.X` must stay a literal member expression: that is what the
  // Next.js build replaces to inline the NEXT_PUBLIC_* values into the browser
  // bundle. Reading `process.env` as an object here would ship nothing.
  const parsed = envSchema.safeParse(
    withoutBlanks({
      ACTIVE_CHAIN: process.env.ACTIVE_CHAIN,
      RPC_URL: process.env.RPC_URL,
      CHAIN_ID: process.env.CHAIN_ID,
      NATIVE_CURRENCY_NAME: process.env.NATIVE_CURRENCY_NAME,
      NATIVE_CURRENCY_SYMBOL: process.env.NATIVE_CURRENCY_SYMBOL,
      NATIVE_CURRENCY_DECIMALS: process.env.NATIVE_CURRENCY_DECIMALS,
      EXPLORER_URL: process.env.EXPLORER_URL,
      EXPLORER_API_URL: process.env.EXPLORER_API_URL,
      EXPLORER_API_KEY: process.env.EXPLORER_API_KEY,
      ETHEREUM_BLOCKSCOUT_URL: process.env.ETHEREUM_BLOCKSCOUT_URL,
      INDEXER_URL: process.env.INDEXER_URL,
      NEST_API_URL: process.env.NEST_API_URL,
      NEST_API_TOKEN: process.env.NEST_API_TOKEN,
      INDEXER_PROVIDER: process.env.INDEXER_PROVIDER,
      DEXSCREENER_CHAIN_ID: process.env.DEXSCREENER_CHAIN_ID,
      PRICE_API_URL: process.env.PRICE_API_URL,
      DEX_FACTORY_ADDRESS: process.env.DEX_FACTORY_ADDRESS,
      DEX_ROUTER_ADDRESS: process.env.DEX_ROUTER_ADDRESS,
      WRAPPED_NATIVE_ADDRESS: process.env.WRAPPED_NATIVE_ADDRESS,
      MULTICALL_ADDRESS: process.env.MULTICALL_ADDRESS,
      DEX_URL: process.env.DEX_URL,
      LAUNCHPAD_URL: process.env.LAUNCHPAD_URL,
      LAUNCH_FACTORY_ADDRESS: process.env.LAUNCH_FACTORY_ADDRESS,
      LAUNCH_GRADUATION_TARGET_ETH: process.env.LAUNCH_GRADUATION_TARGET_ETH,
      LAUNCH_LOOKBACK_BLOCKS: process.env.LAUNCH_LOOKBACK_BLOCKS,
      PREMIUM_TOKEN_ADDRESS: process.env.PREMIUM_TOKEN_ADDRESS,
      PREMIUM_RECIPIENT: process.env.PREMIUM_RECIPIENT,
      PREMIUM_AMOUNT: process.env.PREMIUM_AMOUNT,
      PREMIUM_WINDOW_DAYS: process.env.PREMIUM_WINDOW_DAYS,
      NEXT_PUBLIC_APP_URL: process.env.NEXT_PUBLIC_APP_URL,
      NEXT_PUBLIC_EXPLORER_URL: process.env.NEXT_PUBLIC_EXPLORER_URL,
      NEXT_PUBLIC_DEX_URL: process.env.NEXT_PUBLIC_DEX_URL,
      NEXT_PUBLIC_PREMIUM_TOKEN_SYMBOL: process.env.NEXT_PUBLIC_PREMIUM_TOKEN_SYMBOL,
      CACHE_TTL_SECONDS: process.env.CACHE_TTL_SECONDS,
      REDIS_URL: process.env.REDIS_URL,
      NEXT_PUBLIC_EXPLORER_ENABLED: process.env.NEXT_PUBLIC_EXPLORER_ENABLED,
      NEXT_PUBLIC_EXPLORER_LIVE_ACTIVITY_ENABLED: process.env.NEXT_PUBLIC_EXPLORER_LIVE_ACTIVITY_ENABLED,
      NEXT_PUBLIC_EXPLORER_GRAPH_ENABLED: process.env.NEXT_PUBLIC_EXPLORER_GRAPH_ENABLED,
      NEXT_PUBLIC_EXPLORER_CHAIN_ID: process.env.NEXT_PUBLIC_EXPLORER_CHAIN_ID,
      TRUST_PROXY_HEADERS: process.env.TRUST_PROXY_HEADERS,
      TRUSTED_PROXY_HOPS: process.env.TRUSTED_PROXY_HOPS,
    }),
  );
  if (!parsed.success) {
    // Every field above is optional or defaulted, so an unset variable parses
    // fine and a failure here can only mean a variable was *set* to a value we
    // cannot honour. Substituting the default in that case would repoint the app
    // silently (NEST_API_URL back to localhost, ACTIVE_CHAIN back to robinhood),
    // so misconfiguration fails the same way swap-config.ts fails: loudly.
    const fieldErrors = parsed.error.flatten().fieldErrors;
    throw new Error(
      `Invalid environment configuration for ${Object.keys(fieldErrors).join(", ")}:\n` +
        JSON.stringify(fieldErrors, null, 2),
    );
  }
  return parsed.data;
}

export const env = loadEnv();

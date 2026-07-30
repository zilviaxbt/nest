import { z } from "zod";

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
  INDEXER_URL: optionalUrl,
  /**
   * Base URL of our self-hosted Nest backend REST API (server-side only).
   * Defaults to the local backend started via `npm run dev` in ./backend.
   */
  NEST_API_URL: z
    .string()
    .optional()
    .transform((v) => (v && v.length > 0 ? v.replace(/\/$/, "") : "http://localhost:4000/api")),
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
});

export type Env = z.infer<typeof envSchema>;

function loadEnv(): Env {
  const parsed = envSchema.safeParse({
    ACTIVE_CHAIN: process.env.ACTIVE_CHAIN,
    RPC_URL: process.env.RPC_URL,
    CHAIN_ID: process.env.CHAIN_ID,
    NATIVE_CURRENCY_NAME: process.env.NATIVE_CURRENCY_NAME,
    NATIVE_CURRENCY_SYMBOL: process.env.NATIVE_CURRENCY_SYMBOL,
    NATIVE_CURRENCY_DECIMALS: process.env.NATIVE_CURRENCY_DECIMALS,
    EXPLORER_URL: process.env.EXPLORER_URL,
    EXPLORER_API_URL: process.env.EXPLORER_API_URL,
    EXPLORER_API_KEY: process.env.EXPLORER_API_KEY,
    INDEXER_URL: process.env.INDEXER_URL,
    NEST_API_URL: process.env.NEST_API_URL,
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
  });
  if (!parsed.success) {
    console.warn("Env validation warnings:", parsed.error.flatten());
    return envSchema.parse({});
  }
  return parsed.data;
}

export const env = loadEnv();

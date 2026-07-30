import { z } from "zod";

const numericish = z.union([z.string(), z.number()]).nullable().optional();

/** Screener-friendly pool DTO (EVM pair semantics). */
export const poolSchema = z
  .object({
    pool_name: z.string(),
    pool_hash: z.string().nullable().optional(),
    token0: z.string(),
    token1: z.string(),
    /**
     * Hundredths of a basis point (3000 = 0.30%). Null when the indexer has not
     * recorded a tier for the pool yet — every v3 pool before the backend began
     * reading `fee()` from the pool. Rendering a default here would claim 0.30%
     * for pools that charge something else.
     */
    fee: z.coerce.number().int().nullable().catch(null),
    sqrt_price: numericish,
    current_tick: numericish,
    liquidity: numericish,
    gross_liquidity: numericish,
    token0_amount: numericish,
    token1_amount: numericish,
    updated_at: z.union([z.string(), z.date()]).nullable().optional(),
    tvl_usd: numericish,
    volume_24h_usd: numericish,
    volume_7d_usd: numericish,
    apr_24h: numericish,
    price_token1_per_token0: numericish,
    token0_asset_id: z.string().nullable().optional(),
    token1_asset_id: z.string().nullable().optional(),
    token0_image: z.string().nullable().optional(),
    token1_image: z.string().nullable().optional(),
  })
  .passthrough();

export type Pool = z.infer<typeof poolSchema>;
export const poolListSchema = z.array(poolSchema);

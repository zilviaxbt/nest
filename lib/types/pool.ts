import { z } from "zod";

const numericish = z.union([z.string(), z.number()]).nullable().optional();

export const poolSchema = z.object({
  pool_name: z.string(),
  pool_hash: z.string().nullable().optional(),
  token0: z.string(),
  token1: z.string(),
  fee: z.coerce.number().int(),
  sqrt_price: numericish,
  current_tick: numericish,
  liquidity: numericish,
  gross_liquidity: numericish,
  token0_amount: numericish,
  token1_amount: numericish,
  updated_at: z.union([z.string(), z.date()]).nullable().optional(),
  // Overview-level fields (from mv_dex_pool_overview / website_pool_overview_dispatcher)
  tvl_usd: numericish,
  volume_24h_usd: numericish,
  volume_7d_usd: numericish,
  apr_24h: numericish,
  price_token1_per_token0: numericish,
  // Token asset IDs (from overview dispatcher)
  token0_asset_id: z.string().nullable().optional(),
  token1_asset_id: z.string().nullable().optional(),
  // Token image URLs (from dim_asset via overview dispatcher)
  token0_image: z.string().nullable().optional(),
  token1_image: z.string().nullable().optional(),
}).passthrough();

export type Pool = z.infer<typeof poolSchema>;

export const poolListSchema = z.array(poolSchema);

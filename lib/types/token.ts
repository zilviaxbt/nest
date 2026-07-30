import { z } from "zod";

/** UI token DTO — address-centric for EVM. */
export const tokenSchema = z.object({
  asset_id: z.string(),
  asset_address: z.string().nullable().optional(),
  asset_type: z.string().nullable().optional(),
  asset_category: z.string().nullable().optional(),
  asset_collection: z.string().nullable().optional(),
  asset_rarity: z.string().nullable().optional(),
  asset_image: z.string().nullable().optional(),
  supply: z.string().nullable().optional(),
  decimals: z.number().nullable().optional(),
  holders: z.number().nullable().optional(),
});

export type Token = z.infer<typeof tokenSchema>;

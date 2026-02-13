import { z } from "zod";

const numOrStr = z.union([z.string(), z.number()]).nullable().optional();

/** dim_gc_launchpad — actual columns from the GalaScope table */
export const launchSchema = z.object({
  vault_address: z.string().nullable().optional(),
  sale_owner: z.string().nullable().optional(),
  sale_status: z.string().nullable().optional(),
  // Bonding curve pricing
  base_price: numOrStr,
  exponent_factor: numOrStr,
  euler_value: numOrStr,
  // Supply & progress
  max_supply: numOrStr,
  selling_token_quantity: numOrStr, // remaining unsold
  // Selling token identity
  selling_token_collection: z.string().nullable().optional(),
  selling_token_category: z.string().nullable().optional(),
  selling_token_type: z.string().nullable().optional(),
  selling_token_instance: z.string().nullable().optional(),
  selling_token_additional_key: z.string().nullable().optional(),
  // Native (payment) token identity
  native_token_collection: z.string().nullable().optional(),
  native_token_category: z.string().nullable().optional(),
  native_token_type: z.string().nullable().optional(),
  native_token_instance: z.string().nullable().optional(),
  native_token_additional_key: z.string().nullable().optional(),
  native_token_quantity: numOrStr,
  // Reverse curve fees
  reverse_curve_max_fee: numOrStr,
  reverse_curve_min_fee: numOrStr,
  // Block tracking
  last_block_number: numOrStr,
  last_tx_number: z.string().nullable().optional(),
  // Timestamps
  updated_at: z.string().nullable().optional(),
  created_at: z.string().nullable().optional(),
}).passthrough();

export type Launch = z.infer<typeof launchSchema>;

export const launchListSchema = z.array(launchSchema);

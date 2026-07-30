import { z } from "zod";

const numOrStr = z.union([z.string(), z.number()]).nullable().optional();

export const launchSchema = z
  .object({
    vault_address: z.string().nullable().optional(),
    sale_owner: z.string().nullable().optional(),
    sale_status: z.string().nullable().optional(),
    base_price: numOrStr,
    exponent_factor: numOrStr,
    euler_value: numOrStr,
    max_supply: numOrStr,
    selling_token_quantity: numOrStr,
    selling_token_collection: z.string().nullable().optional(),
    selling_token_category: z.string().nullable().optional(),
    selling_token_type: z.string().nullable().optional(),
    selling_token_instance: z.string().nullable().optional(),
    selling_token_additional_key: z.string().nullable().optional(),
    native_token_collection: z.string().nullable().optional(),
    native_token_category: z.string().nullable().optional(),
    native_token_type: z.string().nullable().optional(),
    native_token_instance: z.string().nullable().optional(),
    native_token_additional_key: z.string().nullable().optional(),
    native_token_quantity: numOrStr,
    reverse_curve_max_fee: numOrStr,
    reverse_curve_min_fee: numOrStr,
    last_block_number: numOrStr,
    last_tx_number: z.string().nullable().optional(),
    updated_at: z.string().nullable().optional(),
    created_at: z.string().nullable().optional(),
  })
  .passthrough();

export type Launch = z.infer<typeof launchSchema>;
export const launchListSchema = z.array(launchSchema);

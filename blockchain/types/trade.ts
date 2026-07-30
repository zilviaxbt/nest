import { z } from "zod";

const numOrStr = z.union([z.string(), z.number()]).nullable().optional();

export const tradeSchema = z
  .object({
    block_number: z.number().nullable().optional(),
    tx_number: z.string(),
    tx_in_block: z.number().nullable().optional(),
    op_index: z.number().nullable().optional(),
    created_at: z.string(),
    creator: z.string().nullable().optional(),
    recipient: z.string().nullable().optional(),
    sender: z.string().nullable().optional(),
    tx_type: z.string().nullable().optional(),
    tx_subtype: z.string().nullable().optional(),
    swap_token_0_amt: numOrStr,
    swap_token_1_amt: numOrStr,
    swap_token_0_asset_id: z.string().nullable().optional(),
    swap_token_1_asset_id: z.string().nullable().optional(),
    swap_token_0_image: z.string().nullable().optional(),
    swap_token_1_image: z.string().nullable().optional(),
    swap_token_0_name: z.string().nullable().optional(),
    swap_token_1_name: z.string().nullable().optional(),
    usd_volume: numOrStr,
    /** Execution price of the base token in USD at swap time. */
    price_usd: numOrStr,
  })
  .passthrough();

export type Trade = z.infer<typeof tradeSchema>;
export const tradeListSchema = z.array(tradeSchema);

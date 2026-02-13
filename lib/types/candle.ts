import { z } from "zod";

export const candleSchema = z.object({
  time: z.number(), // unix timestamp (seconds)
  open: z.number(),
  high: z.number(),
  low: z.number(),
  close: z.number(),
  volume: z.number().optional(),
});

export type Candle = z.infer<typeof candleSchema>;

export const candleListSchema = z.array(candleSchema);

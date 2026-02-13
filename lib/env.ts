import { z } from "zod";

const envSchema = z.object({
  GALASCOPE_API_URL: z
    .string()
    .url()
    .default("http://51.81.209.242:3000"),
  NEXT_PUBLIC_APP_URL: z.string().url().optional(),
  CACHE_TTL_SECONDS: z.coerce.number().default(60),
  INDEXER_INTERVAL_MS: z.coerce.number().default(60_000),
});

export type Env = z.infer<typeof envSchema>;

function loadEnv(): Env {
  const parsed = envSchema.safeParse({
    GALASCOPE_API_URL: process.env.GALASCOPE_API_URL,
    NEXT_PUBLIC_APP_URL: process.env.NEXT_PUBLIC_APP_URL,
    CACHE_TTL_SECONDS: process.env.CACHE_TTL_SECONDS,
    INDEXER_INTERVAL_MS: process.env.INDEXER_INTERVAL_MS,
  });
  if (!parsed.success) {
    console.warn("Env validation warnings:", parsed.error.flatten());
    return envSchema.parse({});
  }
  return parsed.data;
}

export const env = loadEnv();

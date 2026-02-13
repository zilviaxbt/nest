/**
 * Optional background indexer: refresh cache on an interval.
 * Run from a cron or setInterval in a long-lived process (e.g. custom server).
 * In Vercel/serverless, use Vercel Cron or external cron hitting /api/cron/refresh.
 */

import { env } from "@/lib/env";
import { fetchPools } from "@/lib/data/pools";
import { set } from "./cache";

const CACHE_KEY_POOLS = "indexer:pools";
const CACHE_TTL_MS = env.CACHE_TTL_SECONDS * 1000;

export async function runIndexerTick(): Promise<void> {
  try {
    const pools = await fetchPools({ limit: 200, order: "updated_at.desc.nullslast" });
    set(CACHE_KEY_POOLS, pools, CACHE_TTL_MS);
  } catch (e) {
    console.error("Indexer tick error:", e);
  }
}

export function startIndexer(): () => void {
  runIndexerTick();
  const id = setInterval(runIndexerTick, env.INDEXER_INTERVAL_MS);
  return () => clearInterval(id);
}

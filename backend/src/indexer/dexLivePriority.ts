import type { IChainClient, ILogger, IMetaRepository } from "../interfaces";

/** DEX live cursor watermark (LogPoller). */
export const META_DEX_LAST_BLOCK = "lastProcessedBlock";
/** DEX history backfill floor (LogPoller). */
export const META_DEX_BACKFILL_FLOOR = "backfillFloorReached";

/**
 * When live lag exceeds this, history / archive / secondary enrichers yield so
 * the DEX live tail can reclaim the indexer RPC budget. Matches explorer's
 * CoreIndexer history-yield threshold.
 */
/**
 * Yield history when live lag exceeds this. Keep tight — history ensureMany/getLogs
 * otherwise starves the live tail and the watermark freezes while head runs away.
 */
export const DEX_LIVE_LAG_YIELD_BLOCKS = 500;

/** Current DEX live lag in blocks, or null if the watermark is missing. */
export async function dexLiveLagBlocks(
  client: IChainClient,
  meta: IMetaRepository,
): Promise<number | null> {
  const last = await meta.getNumber(META_DEX_LAST_BLOCK);
  if (last === undefined) return null;
  const head = await client.getBlockNumber();
  return Math.max(0, head - last);
}

/**
 * Sleep until live lag is at or below {@link DEX_LIVE_LAG_YIELD_BLOCKS}, or
 * until `isRunning` returns false. Returns true if work may proceed.
 */
export async function waitWhileDexLiveLagHigh(
  isRunning: () => boolean,
  client: IChainClient,
  meta: IMetaRepository,
  logger: ILogger,
  sleepMs: number,
  label: string,
): Promise<boolean> {
  let announced = false;
  while (isRunning()) {
    const lag = await dexLiveLagBlocks(client, meta);
    if (lag === null || lag <= DEX_LIVE_LAG_YIELD_BLOCKS) {
      if (announced) {
        logger.info(`${label} resuming — live lag within budget`, { lag });
      }
      return true;
    }
    if (!announced) {
      logger.info(`${label} paused — yielding RPC to live tail`, {
        lag,
        yieldAbove: DEX_LIVE_LAG_YIELD_BLOCKS,
      });
      announced = true;
    }
    await new Promise((r) => setTimeout(r, sleepMs));
  }
  return false;
}

/** True when LogPoller history has reached (or passed) the target floor. */
export async function isDexHistoryBackfillComplete(
  meta: IMetaRepository,
  head: number,
  backfillBlocks: number,
): Promise<boolean> {
  const floor = await meta.getNumber(META_DEX_BACKFILL_FLOOR);
  if (floor === undefined) return false;
  const targetFloor = Math.max(0, head - backfillBlocks);
  return floor <= targetFloor;
}

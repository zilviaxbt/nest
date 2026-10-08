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
/**
 * Hysteresis: a paused job resumes only when lag falls to this level — BELOW
 * both the yield line (500) and LogPoller's post-skip warmup (~400), so a
 * skip-ahead can never instantly wake the gated jobs whose I/O buried the
 * tail (the 2026-08-22 burst → freeze → skip thrash). Ordering invariant:
 * YIELD (500) > WARMUP (~400) > RESUME (350), pinned by the LogPoller floor
 * test.
 *
 * Raised 150 → 350 (2026-09-23): at the live tip, lag ≤150 is only true for
 * ~15 seconds after a perfect catch-up (the chain adds ~10 blk/s), and with
 * the post-spam-wave per-block cost the tail's NATURAL at-tip band is
 * ~280-700 with only momentary dips to zero — so a 150 resume line sat below
 * the tail's physics and the sticky gate released almost never. After the
 * 09-22 resync that starved gap replay outright: the drain waited hours for
 * a release window while 5.7M skipped blocks sat owed. 350 sits inside the
 * healthy band while keeping the skip floor (~440) above it.
 */
export const DEX_LIVE_LAG_RESUME_BLOCKS = 350;

/** Current DEX live lag in blocks, or null if the watermark is missing. */
export async function dexLiveLagBlocks(
  client: IChainClient,
  meta: IMetaRepository,
): Promise<number | null> {
  const lead = await dexHeadLeadBlocks(client, meta);
  return lead === null ? null : Math.max(0, lead);
}

/**
 * The client's head minus the DEX watermark, NOT clamped, or null if the
 * watermark is missing. Negative means the endpoint answering is behind blocks
 * the DB already reflects: a lagging node the breaker went back to while the
 * fallback was failing, or a restart onto a node still catching up. A job that
 * reads chain state at the head and writes it over stored rows must not run
 * then, since it would write older state over newer. {@link dexLiveLagBlocks}
 * reads 0 there.
 */
export async function dexHeadLeadBlocks(
  client: IChainClient,
  meta: IMetaRepository,
): Promise<number | null> {
  const last = await meta.getNumber(META_DEX_LAST_BLOCK);
  if (last === undefined) return null;
  const head = await client.getBlockNumber();
  return head - last;
}

/**
 * Sleep until the DEX live tail is healthy, or until `isRunning` returns
 * false. Returns true if work may proceed.
 *
 * The suppression is STICKY and process-global (all gated jobs share the one
 * live tail): once ANY gate call observes lag above the yield line, every
 * gate holds until lag falls to the resume line. Per-call hysteresis was not
 * enough — jobs consult the gate per chunk, so a skip-ahead landing the tail
 * at ~440 (under the 500 yield line) let every fresh gate call pass and the
 * jobs' combined I/O re-buried the tail before it reached the tip (the
 * 2026-08-22 burst→freeze→skip thrash). Sticky suppression means a skip
 * cannot wake the jobs; only genuinely reaching the tip can.
 */
let liveLagSuppressed = false;
/** Last lag a gate call measured, and when (the flag is only as fresh as this). */
let lastGateLag: number | null = null;
let lastGateAt: number | null = null;

/** The sticky gate as the last gate call left it, for the ops snapshot. */
export interface DexLiveLagGateStatus {
  suppressed: boolean;
  /** Lag the last gate call measured; null before any call or when no watermark exists. */
  lastLag: number | null;
  /** When that measurement was taken (unix ms), null before any call. */
  at: number | null;
}

/** Read-only view of the process-global gate; costs nothing (no RPC, no DB). */
export function dexLiveLagGateStatus(): DexLiveLagGateStatus {
  return { suppressed: liveLagSuppressed, lastLag: lastGateLag, at: lastGateAt };
}

/** Test hook: clear the sticky suppression between cases. */
export function resetLiveLagGateForTests(): void {
  liveLagSuppressed = false;
  lastGateLag = null;
  lastGateAt = null;
}

/** Fold one lag reading into the shared sticky suppression; returns it. */
function observeLiveLag(lag: number): boolean {
  if (lag > DEX_LIVE_LAG_YIELD_BLOCKS) liveLagSuppressed = true;
  else if (lag <= DEX_LIVE_LAG_RESUME_BLOCKS) liveLagSuppressed = false;
  return liveLagSuppressed;
}

/**
 * One NON-blocking look at the same sticky gate, for a job that would rather
 * skip a tick than sleep inside it: folds the current lag into the shared
 * suppression (so this caller can trip or release it for every other gated
 * job, exactly like a waitWhileDexLiveLagHigh call) and returns true when the
 * caller should yield now. No watermark yet ⇒ false, as in the blocking form.
 */
export async function isDexLiveTailBehind(client: IChainClient, meta: IMetaRepository): Promise<boolean> {
  return (await checkDexLiveTail(client, meta)).behind;
}

/**
 * {@link isDexLiveTailBehind} for a job that also needs the sign of the lead
 * ({@link dexHeadLeadBlocks}): the same single look, folded into the same
 * sticky gate, returned with the unclamped lead.
 */
export async function checkDexLiveTail(
  client: IChainClient,
  meta: IMetaRepository,
): Promise<{ lead: number | null; behind: boolean }> {
  const lead = await dexHeadLeadBlocks(client, meta);
  if (lead === null) return { lead, behind: false };
  return { lead, behind: observeLiveLag(Math.max(0, lead)) };
}

export async function waitWhileDexLiveLagHigh(
  isRunning: () => boolean,
  client: IChainClient,
  meta: IMetaRepository,
  logger: ILogger,
  sleepMs: number,
  label: string,
  /** The caller's own wait, when its stop() should cut a paused gate short (BackgroundWork.sleep). */
  sleep: (ms: number) => Promise<void> = defaultSleep,
): Promise<boolean> {
  let announced = false;
  while (isRunning()) {
    const lag = await dexLiveLagBlocks(client, meta);
    lastGateLag = lag;
    lastGateAt = Date.now();
    if (lag !== null) observeLiveLag(lag);
    // A stop() that landed during the probe (a meta read, then a head read)
    // ends the wait here, so the caller starts no further work. The reading
    // above still counts for every other gated job.
    if (!isRunning()) return false;
    if (lag === null) return true; // no watermark yet — nothing to protect
    if (!liveLagSuppressed) {
      if (announced) {
        logger.info(`${label} resuming — live lag within budget`, { lag });
      }
      return true;
    }
    if (!announced) {
      logger.info(`${label} paused — yielding RPC to live tail`, {
        lag,
        yieldAbove: DEX_LIVE_LAG_YIELD_BLOCKS,
        resumeAt: DEX_LIVE_LAG_RESUME_BLOCKS,
      });
      announced = true;
    }
    await sleep(sleepMs);
  }
  return false;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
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

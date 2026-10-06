/**
 * Cross-role state records the ops dashboard (indexer process) reads with one
 * PK get per build: the explorer gap healer's state (explorer meta, written on
 * box B) and the token-listings rebuild's last outcome (dex_meta, written by
 * the indexer role on the node VM). Meta rows only — no table, no DDL.
 *
 * Both writers go through {@link ChangeGatedRecord}: the box is disk-bound, so
 * a row is rewritten only when its content changed and never more often than
 * {@link META_RECORD_MIN_INTERVAL_MS}.
 */

/** The subset of a meta repository a writer needs (dex_meta and explorer meta share it). */
export interface MetaRecordWriter {
  set(key: string, value: string): Promise<void>;
}

/** Floor between two writes (attempts) of one record. */
export const META_RECORD_MIN_INTERVAL_MS = 30_000;

export interface ChangeGatedRecordOptions {
  minIntervalMs?: number;
  /**
   * An unchanged record is rewritten once this old, but only on offers that
   * ask for it — so a reader can still tell "stopped reporting" from "nothing
   * changed" while it matters.
   */
  keepaliveMs?: number | null;
  /** Field stamped with the write time; excluded from the change comparison. */
  stampField?: string;
  onError?: (err: unknown) => void;
}

/**
 * A meta row upserted only when its content changed, at most once per
 * `minIntervalMs`. The interval counts attempts, not successes: a failing
 * store is retried at the same cadence instead of on every offer.
 */
export class ChangeGatedRecord<T extends object> {
  private lastWritten: string | null = null;
  private lastAttemptAt: number | null = null;
  private lastWriteAt: number | null = null;
  private inflight = false;
  private readonly minIntervalMs: number;
  private readonly keepaliveMs: number | null;

  constructor(
    private readonly meta: MetaRecordWriter,
    private readonly key: string,
    private readonly opts: ChangeGatedRecordOptions = {},
  ) {
    this.minIntervalMs = opts.minIntervalMs ?? META_RECORD_MIN_INTERVAL_MS;
    this.keepaliveMs = opts.keepaliveMs ?? null;
  }

  /** Offer the current content; true when it was written. Never throws. */
  public async offer(content: T, nowMs: number = Date.now(), o: { keepalive?: boolean } = {}): Promise<boolean> {
    if (this.inflight) return false;
    if (this.lastAttemptAt !== null && nowMs - this.lastAttemptAt < this.minIntervalMs) return false;
    const contentKey = JSON.stringify(content);
    if (contentKey === this.lastWritten) {
      const due =
        o.keepalive === true &&
        this.keepaliveMs !== null &&
        this.lastWriteAt !== null &&
        nowMs - this.lastWriteAt >= this.keepaliveMs;
      if (!due) return false;
    }
    const body = this.opts.stampField ? { ...content, [this.opts.stampField]: nowMs } : content;
    this.inflight = true;
    this.lastAttemptAt = nowMs;
    try {
      await this.meta.set(this.key, JSON.stringify(body));
      this.lastWritten = contentKey;
      this.lastWriteAt = nowMs;
      return true;
    } catch (err) {
      this.opts.onError?.(err);
      return false;
    } finally {
      this.inflight = false;
    }
  }
}

function finiteOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function parseObject(raw: string | undefined | null): Record<string, unknown> | null {
  if (typeof raw !== "string" || raw === "") return null;
  try {
    const v: unknown = JSON.parse(raw);
    return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/* --------------------------------------------------- explorer gap healer */

/** Explorer meta key the ExplorerGapHealer (explorer role) writes. */
export const EXPLORER_HEALER_KEY = "monitor:healer:explorer";
/** A healer record older than this (at read) no longer describes the healer. */
export const EXPLORER_HEALER_STALE_MS = 90_000;
/**
 * Unchanged healer state is rewritten this often while a range is owed —
 * inside the stale line, so a quiet but running healer never reads stale.
 */
export const EXPLORER_HEALER_KEEPALIVE_MS = 60_000;
/** Stale this long while explorer_gaps is non-empty → "not reporting" warn. */
export const EXPLORER_HEALER_SILENT_WARN_MS = 5 * 60_000;

export interface ExplorerHealerRecord {
  /** The sticky lag gate: false while healing yields to the live tail. */
  active: boolean;
  /** The live lag the gate last measured; null before the first measurement. */
  lastLag: number | null;
  /** The range the healer works next (its lower bound advances per chunk); null when nothing is owed. */
  range: { from: number; to: number } | null;
  /** Blocks healed since the explorer process started (resets on restart). */
  healedBlocksTotal: number;
  /** Blocks set aside because the node cannot serve them (explorer_blocked_blocks). */
  blockedBlocks: number;
  /** Blocks the fallback RPC has filled, ever (explorer_blocked_blocks rows healed via it). */
  fallbackHealedBlocks: number;
  /** When the fallback last filled one (unix ms); null when never. */
  lastFallbackHealAt: number | null;
  /** Write time (unix ms). */
  updatedAt: number;
}

export function parseExplorerHealerRecord(raw: string | undefined | null): ExplorerHealerRecord | null {
  const o = parseObject(raw);
  if (!o || typeof o.active !== "boolean") return null;
  const updatedAt = finiteOrNull(o.updatedAt);
  const healed = finiteOrNull(o.healedBlocksTotal);
  if (updatedAt === null || healed === null) return null;
  let range: ExplorerHealerRecord["range"] = null;
  const r = o.range as Record<string, unknown> | null | undefined;
  if (r && typeof r === "object") {
    const from = finiteOrNull(r.from);
    const to = finiteOrNull(r.to);
    if (from !== null && to !== null) range = { from, to };
  }
  return {
    active: o.active,
    lastLag: finiteOrNull(o.lastLag),
    range,
    healedBlocksTotal: healed,
    // Records written before the blocked ledger existed carry no count.
    blockedBlocks: finiteOrNull(o.blockedBlocks) ?? 0,
    fallbackHealedBlocks: finiteOrNull(o.fallbackHealedBlocks) ?? 0,
    lastFallbackHealAt: finiteOrNull(o.lastFallbackHealAt),
    updatedAt,
  };

}

/* ------------------------------------------------------- token listings */

/** dex_meta key TokenListingRefresher (indexer role) writes. */
export const LISTINGS_LAST_REFRESH_KEY = "listings:last_refresh";
/** Consecutive non-ok rebuilds that warn regardless of age. */
export const LISTINGS_SKIP_WARN_COUNT = 10;
/** A last good rebuild older than this warns once any rebuild since has failed. */
export const LISTINGS_OK_STALE_MS = 30 * 60_000;

export type ListingsOutcome = "ok" | "skipped-no-rate" | "refused-empty" | "error";

const LISTINGS_OUTCOMES: readonly ListingsOutcome[] = ["ok", "skipped-no-rate", "refused-empty", "error"];

export interface ListingsRefreshRecord {
  /** When the last rebuild finished (unix ms). */
  lastRunAt: number;
  lastOutcome: ListingsOutcome;
  /** When the last successful rebuild finished; null when none is on record. */
  lastOkAt: number | null;
  /** Rows the last successful rebuild wrote — what the screener still serves. */
  rows: number | null;
  /** Rebuilds since the last success that did not rebuild (skipped, refused or failed). */
  consecutiveSkips: number;
}

export function parseListingsRefreshRecord(raw: string | undefined | null): ListingsRefreshRecord | null {
  const o = parseObject(raw);
  if (!o) return null;
  const lastRunAt = finiteOrNull(o.lastRunAt);
  const outcome = LISTINGS_OUTCOMES.find((x) => x === o.lastOutcome);
  const skips = finiteOrNull(o.consecutiveSkips);
  if (lastRunAt === null || outcome === undefined || skips === null) return null;
  return {
    lastRunAt,
    lastOutcome: outcome,
    lastOkAt: finiteOrNull(o.lastOkAt),
    rows: finiteOrNull(o.rows),
    consecutiveSkips: Math.max(0, Math.floor(skips)),
  };
}

/** The record after one more rebuild. */
export function nextListingsRecord(
  prev: ListingsRefreshRecord | null,
  outcome: ListingsOutcome,
  rows: number | null,
  nowMs: number,
): ListingsRefreshRecord {
  const ok = outcome === "ok";
  return {
    lastRunAt: nowMs,
    lastOutcome: outcome,
    lastOkAt: ok ? nowMs : (prev?.lastOkAt ?? null),
    rows: ok ? rows : (prev?.rows ?? null),
    consecutiveSkips: ok ? 0 : (prev?.consecutiveSkips ?? 0) + 1,
  };
}

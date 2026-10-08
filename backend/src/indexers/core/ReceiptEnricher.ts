import type { IChainClient, ILifecycle, ILogger } from "../../interfaces";
import type { RpcReceipt } from "../../types";
import type { IExplorerRepositories, TxReceiptData } from "../../database/repositories/explorer";
import { BackgroundWork } from "../../lifecycle/BackgroundWork";
import { mapWithConcurrency } from "../../utils";
import { META_EXPLORER_LAST_BLOCK } from "./CoreIndexer";

/**
 * Explorer-meta key holding the runtime on/off switch for receipt backfill, so
 * the dashboard (in the indexer process) can pause/resume the enricher (in the
 * explorer process) without an env edit + restart. Absent = on (the default).
 * The value persists across restarts, so an operator-off stays off until toggled
 * back on — the intended kill-switch behavior.
 */
export const META_RECEIPT_BACKFILL_ENABLED = "explorer:receipt_backfill_enabled";

/** Interpret the runtime flag value; unset/blank means enabled (default on). */
export function isReceiptBackfillEnabled(raw: string | undefined): boolean {
  if (raw == null || raw.trim() === "") return true;
  return !["0", "false", "off", "no"].includes(raw.trim().toLowerCase());
}

/**
 * Resolve the effective on/off state. An explicit meta value (set by the
 * dashboard toggle) always wins; when unset/blank the env-provided `envDefault`
 * decides. This lets the enricher be wired up (so the toggle is available) while
 * still defaulting OFF when `EXPLORER_RECEIPT_BACKFILL_ENABLED=false`.
 */
export function resolveReceiptBackfillEnabled(raw: string | undefined, envDefault: boolean): boolean {
  if (raw == null || raw.trim() === "") return envDefault;
  return isReceiptBackfillEnabled(raw);
}

/**
 * Deactivate boundary of the lag gate, derived from the activate line. Was 3x
 * (pause only past 15k blocks at the default 5k activate line), which let the
 * enricher's heavy receipt calls compete with explorer catch-up across a
 * 10k-block band on the disk-bound box (2026-08-31 audit). 1.5x keeps a real
 * hysteresis band — no flapping at the line — while yielding much sooner.
 * 0 stays 0 (gate disabled). Shared with the dashboard's paused-state mirror
 * in MetricsService so the two can never drift apart again.
 */
export function receiptDeactivateLagBlocks(activateLagBlocks: number): number {
  return activateLagBlocks > 0 ? Math.round(activateLagBlocks * 1.5) : 0;
}

export interface ReceiptEnricherConfig {
  /** Pause between enrichment passes when work remains (ms). */
  readonly intervalMs: number;
  /** Longer idle pause when there is nothing left to enrich (ms). */
  readonly idleIntervalMs: number;
  /** Blocks fetched per pass (each block = one eth_getBlockReceipts call). */
  readonly batchBlocks: number;
  /** Concurrent receipt calls within a pass. Kept low so live ingest keeps priority. */
  readonly concurrency: number;
  /**
   * Resume enriching once the explorer is within this many blocks of head, so
   * live catch-up gets the full RPC budget first. 0 disables the gate (always on).
   */
  readonly activateLagBlocks: number;
  /** Pause again once the explorer falls beyond this lag (hysteresis boundary). */
  readonly deactivateLagBlocks: number;
  /**
   * Default on/off state (from EXPLORER_RECEIPT_BACKFILL_ENABLED) used when the
   * operator has never touched the dashboard toggle (meta flag unset). The
   * enricher is always wired so the toggle stays available; this keeps it paused
   * by default when the env flag is false.
   */
  readonly defaultEnabled: boolean;
}

/**
 * Background loop that backfills receipt-derived transaction fields — status,
 * gas used, effective gas price and fee — that the fast (log-based) ingest path
 * intentionally leaves NULL to stay ahead of the chain head.
 *
 * Why this exists: on a ~10 block/s chain the public RPC cannot serve a full
 * per-block receipt call for every block in real time (receipts are heavy and
 * rate-limited by payload weight). The {@link CoreIndexer} therefore ingests
 * blocks/txs/logs/transfers fast without receipts, and this enricher fills the
 * receipt fields afterwards using whatever RPC budget the live path leaves.
 *
 * Design:
 *  - **Newest-first** — the transactions users just searched get their fee/gas
 *    first; the historical gap fills as spare capacity allows.
 *  - **Idempotent** — a tx leaves the work set the moment gas_used is written, so
 *    re-runs (and reorg re-ingests, which COALESCE-protect the columns) are safe.
 *  - **Polite** — small batches at low concurrency, all paced by the shared RPC
 *    rate limiter, so it never starves the live indexer.
 */
export class ReceiptEnricher implements ILifecycle {
  private readonly logger: ILogger;
  private running = false;
  /** The loop, for stop() to wait on. */
  private readonly background = new BackgroundWork();
  private enrichedTotal = 0;
  /** Whether the lag gate currently permits enriching (with hysteresis). */
  private active = true;
  private lastGateCheckMs = 0;
  private lastLoggedActive: boolean | null = null;
  /** Last operator on/off state read from the shared flag (for change logging). */
  private operatorEnabled: boolean;
  private lastLoggedOperator: boolean | null = null;

  constructor(
    private readonly client: IChainClient,
    private readonly repos: IExplorerRepositories,
    private readonly config: ReceiptEnricherConfig,
    logger: ILogger,
  ) {
    this.logger = logger.child("receipt-enricher");
    // Hold the env default until the first meta read resolves the live state.
    this.operatorEnabled = config.defaultEnabled;
  }

  public async start(): Promise<void> {
    if (this.running) return;
    if (!this.client.getBlockReceipts && !this.client.getTransactionReceipt) {
      this.logger.warn("RPC exposes no receipt method; receipt backfill disabled");
      return;
    }
    this.running = true;
    this.background.reset();
    void this.background.track(this.loop());
  }

  /** Resolves once the pass in flight has written its batch; a sleeping loop exits at once. */
  public async stop(): Promise<void> {
    this.running = false;
    await this.background.settle();
  }

  private async loop(): Promise<void> {
    await this.sleep(3000);
    while (this.running) {
      // Operator kill-switch (dashboard toggle): fully pause when turned off, so
      // a runaway RPC bill can be stopped without restarting. Checked first and
      // cheaply (one indexed meta read) before any RPC work.
      if (!(await this.operatorAllowsRun())) {
        await this.sleep(this.config.idleIntervalMs);
        continue;
      }

      // While the explorer is catching up, hand the whole RPC budget to live
      // ingestion — receipts are heavy and would only slow catch-up. Resume once
      // it is back within the operating window.
      if (!(await this.gateAllowsRun())) {
        await this.sleep(this.config.idleIntervalMs);
        continue;
      }

      let enriched = 0;
      try {
        enriched = await this.runOnce();
      } catch (err) {
        this.background.logFailure(this.logger, "error", "Receipt enrichment pass failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
      // Nothing left → back off so we don't spin; otherwise keep steady pressure
      // on the spare RPC budget.
      await this.sleep(enriched > 0 ? this.config.intervalMs : this.config.idleIntervalMs);
    }
  }

  /**
   * Runtime operator switch read from the shared explorer-meta flag. Returns true
   * when backfill is permitted. On a transient read error it keeps the last known
   * state so a DB blip never silently flips the switch. Logs only on change.
   */
  private async operatorAllowsRun(): Promise<boolean> {
    try {
      const raw = await this.repos.meta.get(META_RECEIPT_BACKFILL_ENABLED);
      this.operatorEnabled = resolveReceiptBackfillEnabled(raw, this.config.defaultEnabled);
    } catch {
      return this.operatorEnabled; // transient — hold current stance
    }
    if (this.operatorEnabled !== this.lastLoggedOperator) {
      this.lastLoggedOperator = this.operatorEnabled;
      this.logger.info(
        this.operatorEnabled
          ? "Receipt backfill enabled by operator"
          : "Receipt backfill disabled by operator (dashboard toggle)",
      );
    }
    return this.operatorEnabled;
  }

  /**
   * Lag gate with hysteresis: pause enriching when the explorer falls beyond
   * `deactivateLagBlocks` behind head, resume once it recovers to within
   * `activateLagBlocks`. Checked at most every few seconds to avoid extra head
   * lookups. Returns true when enriching is permitted.
   */
  private async gateAllowsRun(): Promise<boolean> {
    if (this.config.activateLagBlocks <= 0) return true; // gate disabled

    const now = Date.now();
    if (now - this.lastGateCheckMs < 3000) return this.active;
    this.lastGateCheckMs = now;

    const indexed = await this.repos.meta.getNumber(META_EXPLORER_LAST_BLOCK);
    if (indexed == null) return this.active;
    let head: number;
    try {
      head = await this.client.getBlockNumber();
    } catch {
      return this.active; // transient — keep current stance
    }
    const lag = Math.max(0, head - indexed);

    if (this.active) {
      if (lag > this.config.deactivateLagBlocks) this.active = false;
    } else if (lag <= this.config.activateLagBlocks) {
      this.active = true;
    }

    if (this.active !== this.lastLoggedActive) {
      this.lastLoggedActive = this.active;
      this.logger.info(this.active ? "Receipt backfill resumed" : "Receipt backfill paused (explorer catching up)", {
        lag,
      });
    }
    return this.active;
  }

  /**
   * Enrich one batch of the newest blocks that still have missing receipts.
   * Returns the number of transactions backfilled. Public for tests.
   */
  public async runOnce(): Promise<number> {
    const blocks = await this.repos.transactions.blocksMissingReceipts(this.config.batchBlocks);
    if (blocks.length === 0) return 0;

    const perBlock = await mapWithConcurrency(blocks, this.config.concurrency, (n) =>
      this.receiptsForBlock(n),
    );

    // mapWithConcurrency keeps input order, so perBlock[i] holds the receipts
    // of blocks[i]: the block whose stored rows they enrich, which Postgres
    // matches on alongside the hash (one partition per block).
    const rows: TxReceiptData[] = [];
    for (const [i, receipts] of perBlock.entries()) {
      if (!receipts) continue;
      for (const r of receipts) rows.push(toReceiptData(r, blocks[i]));
    }

    await this.repos.transactions.setReceiptData(rows);
    this.enrichedTotal += rows.length;

    if (this.enrichedTotal > 0 && this.enrichedTotal % 5000 < rows.length) {
      this.logger.info("Receipt backfill progress", {
        enrichedThisSession: this.enrichedTotal,
        pending: await this.repos.transactions.countMissingReceipts(),
      });
    }
    return rows.length;
  }

  /** All receipts for a block, preferring the single batched call. */
  private async receiptsForBlock(blockNumber: number): Promise<RpcReceipt[] | null> {
    if (this.client.getBlockReceipts) {
      const receipts = await this.client.getBlockReceipts(blockNumber);
      if (receipts) return receipts;
    }
    // Fallback: per-tx receipts (heavier, only used when the batched call is
    // unavailable or returns null for this block).
    if (!this.client.getTransactionReceipt) return null;
    const txs = await this.repos.transactions.byBlock(blockNumber);
    if (txs.length === 0) return [];
    const out = await mapWithConcurrency(txs, this.config.concurrency, (t) =>
      this.client.getTransactionReceipt!(t.hash),
    );
    return out.filter((r): r is RpcReceipt => r != null);
  }

  private sleep(ms: number): Promise<void> {
    return this.background.sleep(ms);
  }
}

/** Map an RPC receipt of a transaction stored in `blockNumber` to the columns backfilled on it. */
function toReceiptData(r: RpcReceipt, blockNumber: number): TxReceiptData {
  let fee: string | null = null;
  if (r.gasUsed != null && r.effectiveGasPrice != null) {
    try {
      fee = (r.gasUsed * r.effectiveGasPrice).toString();
    } catch {
      fee = null;
    }
  }
  return {
    hash: r.hash.toLowerCase(),
    blockNumber,
    status: r.status,
    gasUsed: r.gasUsed != null ? r.gasUsed.toString() : null,
    effectiveGasPrice: r.effectiveGasPrice != null ? r.effectiveGasPrice.toString() : null,
    fee,
  };
}

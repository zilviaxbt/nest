import type { Contracts } from "../chain";
import type {
  IChainClient,
  ILifecycle,
  ILogger,
  IMetaRepository,
  ITokenRepository,
} from "../interfaces";
import { waitWhileDexLiveLagHigh } from "../indexer/dexLivePriority";
import { BackgroundWork } from "../lifecycle/BackgroundWork";
import type { Token } from "../types";
import { isFallbackName, isFallbackSymbol } from "./TokenMetadataService";

/** Keyset page read from the tokens table. */
const PAGE_SIZE = 500;
/** Candidates re-read concurrently between lag checks (mirrors TokenMetadataRefresher). */
const BATCH_SIZE = 10;
/** Staggered behind the boot backfills that already contend for RPC. */
const FIRST_RUN_DELAY_MS = 90_000;
/** Wait before re-reading a page whose every candidate failed, or after a DB error. */
const RETRY_DELAY_MS = 5 * 60_000;
/**
 * Consecutive all-failed attempts at one page before its failures are logged
 * as unresolved and the walk moves on, so one contract that always fails can
 * stall the walk for at most an hour.
 */
export const TOKEN_SWEEP_MAX_PAGE_OUTAGES = 12;
/** Addresses quoted per unresolved-row warning. */
const MAX_LOGGED_ADDRESSES = 20;

/** Last address the walk finished; the walk resumes after it. */
export const META_TOKEN_SWEEP_CURSOR = "dex:token_metadata_sweep_cursor";
/** Set when the walk reached the end of the table; the sweep then never runs again. */
export const META_TOKEN_SWEEP_DONE = "dex:token_metadata_sweep_done";

export type TokenSweepRunResult = "done" | "stopped" | "retry";

/** Per process life; the cursor, not these, is what survives a restart. */
interface SweepCounts {
  scanned: number;
  candidates: number;
  healed: number;
  decimalsChanged: number;
  unresolved: number;
}

/**
 * A row holding a value Contracts or TokenMetadataService writes in place of
 * an unanswered read; an honest 18-decimal token matches too and costs one
 * decimals() call.
 */
function isTokenSweepCandidate(token: Token): boolean {
  return (
    !token.totalSupply ||
    token.totalSupply === "0" ||
    token.decimals === 18 ||
    isFallbackSymbol(token.address, token.symbol) ||
    isFallbackName(token.address, token.name)
  );
}

/**
 * Opt-in, one-shot re-read of every substituted token value across the WHOLE
 * tokens table (TOKEN_METADATA_SWEEP=1).
 *
 * SupplyBackfiller reads only the newest 100,000 rows by first_seen_block and
 * TokenMetadataRefresher the newest 200,000, and first_seen_block is the block
 * of the sighting event, so a row first resolved by gap replay or a backfill
 * can sit outside both windows forever. Rows with only decimals defaulted to
 * 18 carry no marker either healer reads. Before HttpChainClient classified
 * the attached JSON-RPC answer (2026-10-01), a provider or node error answer to
 * eth_call was taken for a revert, so any row written since 2026-07-29 may
 * hold decimals 18, a fallback symbol/name or a zero supply that the contract
 * never answered.
 *
 * A field is replaced only when the stored value is a substitute and the fresh
 * read is not: decimals 18 by any other value, a fallback symbol/name by a
 * real one, a zero supply by a non-zero one. A failed read leaves the row
 * untouched. The walk is keyset-paged by address and checkpointed in meta, so
 * a restart resumes after the last finished page; reaching the end sets
 * {@link META_TOKEN_SWEEP_DONE} and later boots do nothing.
 */
export class TokenMetadataSweep implements ILifecycle {
  private readonly logger: ILogger;
  /** Cancellation flag; starts true so `run()` is a self-contained pass under test. */
  private running = true;
  private inFlight = false;
  private timer: NodeJS.Timeout | undefined;
  /** The run, for stop() to wait on. */
  private readonly background = new BackgroundWork();
  private outagesAtCursor = 0;
  private readonly counts: SweepCounts = {
    scanned: 0,
    candidates: 0,
    healed: 0,
    decimalsChanged: 0,
    unresolved: 0,
  };

  constructor(
    private readonly tokens: ITokenRepository,
    private readonly contracts: Contracts,
    private readonly client: IChainClient,
    private readonly meta: IMetaRepository,
    logger: ILogger,
  ) {
    this.logger = logger.child("token-metadata-sweep");
  }

  public async start(): Promise<void> {
    this.running = true;
    this.background.reset();
    this.schedule(FIRST_RUN_DELAY_MS);
  }

  /** Resolves once the run has stopped at its next batch (the cursor covers finished pages only). */
  public async stop(): Promise<void> {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    await this.background.settle();
  }

  /** Walks from the stored cursor to the end of the table, or until stopped or an outage. */
  public async run(): Promise<TokenSweepRunResult> {
    if (!this.running || this.inFlight) return "stopped";
    this.inFlight = true;
    try {
      if ((await this.meta.get(META_TOKEN_SWEEP_DONE)) !== undefined) {
        this.logger.info("Token metadata sweep already complete; clear the done key to run it again", {
          key: META_TOKEN_SWEEP_DONE,
        });
        return "done";
      }
      let cursor = (await this.meta.get(META_TOKEN_SWEEP_CURSOR)) ?? "";
      this.logger.info("Token metadata sweep running", { resumeAfter: cursor || null });
      for (;;) {
        // Gated per page as well as per batch: a page with no candidates
        // makes no RPC call but still reads the DEX store.
        if (!(await this.gate())) return "stopped";
        const page = await this.tokens.listAfter(cursor, PAGE_SIZE);
        if (page.length === 0) {
          await this.meta.set(META_TOKEN_SWEEP_DONE, String(Date.now()));
          this.logger.info("Token metadata sweep complete", { ...this.counts });
          return "done";
        }
        const outcome = await this.sweepPage(page);
        if (outcome !== "advance") return outcome;
        cursor = page[page.length - 1].address;
        await this.meta.set(META_TOKEN_SWEEP_CURSOR, cursor);
      }
    } finally {
      this.inFlight = false;
    }
  }

  private gate(): Promise<boolean> {
    return waitWhileDexLiveLagHigh(
      () => this.running,
      this.client,
      this.meta,
      this.logger,
      5_000,
      "Token metadata sweep",
      (ms) => this.background.sleep(ms),
    );
  }

  private schedule(delayMs: number): void {
    this.timer = setTimeout(() => this.background.run(() => this.runAndReschedule()), delayMs);
    this.timer.unref?.();
  }

  private async runAndReschedule(): Promise<void> {
    const result = await this.run().catch((err: unknown) => {
      this.background.logFailure(this.logger, "warn", "Token metadata sweep failed; will retry", {
        retryInMs: RETRY_DELAY_MS,
        error: err instanceof Error ? err.message : String(err),
      });
      return "retry" as const;
    });
    if (result === "retry" && this.running) this.schedule(RETRY_DELAY_MS);
  }

  private async sweepPage(page: Token[]): Promise<"advance" | "stopped" | "retry"> {
    const candidates = page.filter(isTokenSweepCandidate);
    const failed: string[] = [];
    let lastError = "";
    let healed = 0;
    let decimalsChanged = 0;
    for (let i = 0; i < candidates.length; i += BATCH_SIZE) {
      if (!(await this.gate())) return "stopped";
      await Promise.all(
        candidates.slice(i, i + BATCH_SIZE).map(async (token) => {
          try {
            const next = await this.reread(token);
            if (!next) return;
            await this.tokens.upsert(next);
            healed++;
            if (next.decimals !== token.decimals) {
              decimalsChanged++;
              this.logger.info("Token decimals corrected", {
                address: token.address,
                from: token.decimals,
                to: next.decimals,
              });
            }
          } catch (err) {
            failed.push(token.address);
            lastError = err instanceof Error ? err.message : String(err);
          }
        }),
      );
    }

    if (candidates.length > 0 && failed.length === candidates.length) {
      this.outagesAtCursor++;
      if (this.outagesAtCursor < TOKEN_SWEEP_MAX_PAGE_OUTAGES) {
        this.logger.warn("Every token in a sweep page failed to read; retrying the page later", {
          failed: failed.length,
          attempt: this.outagesAtCursor,
          retryInMs: RETRY_DELAY_MS,
          error: lastError,
        });
        return "retry";
      }
    }
    this.outagesAtCursor = 0;

    this.counts.scanned += page.length;
    this.counts.candidates += candidates.length;
    this.counts.healed += healed;
    this.counts.decimalsChanged += decimalsChanged;
    this.counts.unresolved += failed.length;
    if (failed.length > 0) {
      this.logger.warn("Token metadata sweep left rows unread; they keep their stored values", {
        count: failed.length,
        addresses: failed.slice(0, MAX_LOGGED_ADDRESSES),
        error: lastError,
      });
    }
    return "advance";
  }

  /** The corrected row, or null when nothing the chain answered improves it. Throws on a failed read. */
  private async reread(token: Token): Promise<Token | null> {
    const address = token.address;
    const fallbackLabel = isFallbackSymbol(address, token.symbol) || isFallbackName(address, token.name);
    const zeroSupply = !token.totalSupply || token.totalSupply === "0";
    let fresh: Pick<Token, "symbol" | "name" | "decimals" | "totalSupply">;
    if (fallbackLabel) {
      fresh = await this.contracts.getTokenMetadata(address);
    } else {
      // Real labels mean symbol() and name() answered; only the values that
      // may have been substituted are worth an RPC call.
      const [decimals, totalSupply] = await Promise.all([
        token.decimals === 18 ? this.contracts.getDecimals(address) : token.decimals,
        zeroSupply ? this.contracts.getTotalSupply(address) : token.totalSupply,
      ]);
      fresh = { symbol: token.symbol, name: token.name, decimals, totalSupply };
    }

    const next: Token = {
      ...token,
      symbol:
        isFallbackSymbol(address, token.symbol) && !isFallbackSymbol(address, fresh.symbol)
          ? fresh.symbol
          : token.symbol,
      name:
        isFallbackName(address, token.name) && !isFallbackName(address, fresh.name)
          ? fresh.name
          : token.name,
      decimals: token.decimals === 18 && fresh.decimals !== 18 ? fresh.decimals : token.decimals,
      totalSupply: zeroSupply && fresh.totalSupply !== "0" ? fresh.totalSupply : token.totalSupply,
    };
    const changed =
      next.symbol !== token.symbol ||
      next.name !== token.name ||
      next.decimals !== token.decimals ||
      next.totalSupply !== token.totalSupply;
    return changed ? next : null;
  }
}

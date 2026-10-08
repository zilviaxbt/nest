import type { ILifecycle, ILogger, ITokenRepository } from "../interfaces";
import { BackgroundWork } from "../lifecycle/BackgroundWork";
import type { IExplorerRepositories } from "../database/repositories/explorer";
import type { NftStandard, StoredLog, StoredNftSale, StoredTransaction } from "../types";
import { META_EXPLORER_LAST_BLOCK } from "../indexers/core/CoreIndexer";
import { DEAD_ADDRESS, ZERO_ADDRESS } from "../indexers/core/decode";
import type { IHistoricalNativeUsd } from "../pricing/HistoricalNativeUsd";
import { stablecoinsByAddress } from "../pricing/PriceService";
import {
  allFillTopics,
  isSettlementContract,
  UNATTRIBUTED_VENUE,
  venueByFillTopic,
} from "./venueRegistry";
import type { DecodedNftFillLeg } from "./types";

/**
 * Highest block the sales normalizer has fully processed (inclusive). Written
 * ONLY after a chunk's inserts land — success-only, so a failed chunk replays.
 */
export const META_NFT_SALES_BLOCK = "explorer:nft_sales_block";

/**
 * The normalizer's only pricing input: the native/USD rate in force at past
 * moments (HistoricalNativeUsd in production, a stub in tests). It values
 * stablecoin-priced sales at their block time. There is deliberately no
 * token-price seam: see valueNative.
 */
export type INftSaleRates = Pick<IHistoricalNativeUsd, "ratesAt">;

export interface NftSaleNormalizerConfig {
  /** Kill switch (EXPLORER_NFT_MARKET_ENABLED). */
  readonly enabled: boolean;
  /** Blocks per chunk (one topic-indexed logs read + a few range reads + one write). */
  readonly chunkBlocks: number;
  /** Pause between chunks while catching up (ms) — the self-pacing valve. */
  readonly pauseMs: number;
  /** Pause when fully caught up (ms). */
  readonly idleMs: number;
  /** Wrapped-native address (WETH) — the 1:1 currency and the fallback payment probe. */
  readonly wrappedNative: string;
  /**
   * Operator-configured stablecoin addresses (STABLECOIN_ADDRESSES). Together
   * with KNOWN_STABLECOIN_ADDRESSES they are the ERC-20s a sale is valued in.
   */
  readonly stablecoins: readonly string[];
}

/** Optional collaborators, injectable for tests. */
export interface NftSaleNormalizerOptions {
  /** Wall clock (ms) for the rate-limited provenance line. */
  readonly clock?: () => number;
  /**
   * The DEX live watermark (dex_meta lastProcessedBlock). The DEX pipeline has
   * stored every swap at or below it, apart from the ranges it skipped and
   * left to GapReplayer. A stablecoin sale past it waits (stableRateHorizon).
   * Absent, nothing waits.
   */
  readonly dexWatermark?: () => Promise<number | undefined>;
}

/**
 * How far the DEX live watermark may trail the explorer's while a stablecoin
 * sale still waits for it (stableRateHorizon). A healthy DEX tail runs 280-700
 * blocks behind head, and LogPoller skips ahead, leaving the skipped range to
 * GapReplayer, once its cursor is more than MAX_LIVE_CATCHUP_BLOCKS (1,500)
 * behind head - CONFIRMATIONS (40 by default). A watermark further behind than
 * this belongs to a tail that has stopped or is about to skip, so waiting would
 * hold the sales tape without bringing those trades any sooner.
 */
export const STABLE_RATE_WAIT_MAX_LAG_BLOCKS = 2_000;

/**
 * Venue-pass provenance rejections. Counted in memory only: they surface on
 * the chunk debug line and a rate-limited info line, never as rows.
 */
export interface NftProvenanceCounts {
  /** Logs carrying a registered fill topic from an emitter the venue does not list. */
  foreignEmitterLogs: number;
  /**
   * Decoded legs without same-tx NFT movement evidence: dropped, never
   * relabeled. The two halves of a third-party match are joined into one sale
   * instead (joinThirdPartyMatches) and are not counted.
   */
  rejectedLegs: number;
  /**
   * Of rejectedLegs: legs whose event names one address as buyer AND seller.
   * That is the seller's mirror order when a bid is accepted through Seaport's
   * matchAdvancedOrders (the match recipient is the seller, so the mirror
   * listing decodes seller -> seller); the bidder's own order carries the sale.
   * Expected traffic: 984 of 23,455 Seaport legs in the day to 2026-10-07 17:17Z.
   */
  selfTradeLegs: number;
  /** Latest tx with a foreign-emitter fill log. */
  sampleForeignEmitterTx: string | null;
  /** Latest tx with a rejected leg that is not a self-trade. */
  sampleRejectedLegTx: string | null;
}

/** One chunk's outcome: processChunk's result and the chunk debug line's fields. */
export interface NftSaleChunkResult extends NftProvenanceCounts {
  /** nft_sales rows inserted (a replay inserts none). */
  inserted: number;
}

/** One block range normalized in memory: what processChunk inserts, nothing written yet. */
interface PlannedChunk {
  rows: StoredNftSale[];
  provenance: NftProvenanceCounts;
  /** Blocks of the range's stablecoin-priced sales, which are valued from the DEX's stored trades. */
  stableBlocks: number[];
}

/** At most one provenance info line per this window; the process totals ride it. */
export const PROVENANCE_LOG_EVERY_MS = 10 * 60_000;

/** Unified per-transfer leg shape the fallback matcher works over. */
interface TransferLeg {
  txHash: string;
  logIndex: number;
  fillIndex: number;
  blockNumber: number;
  ts: number;
  contract: string;
  tokenId: string;
  standard: NftStandard;
  amount: string;
  from: string;
  to: string;
}

/** A decoded venue leg with the fill log, venue slug and sale kind it came from. */
interface VenueFill {
  log: StoredLog;
  venue: string;
  kind: StoredNftSale["kind"];
  leg: DecodedNftFillLeg;
}

const BURN = new Set([ZERO_ADDRESS, DEAD_ADDRESS]);

/**
 * Post-commit tailer that derives the canonical nft_sales tape from data the
 * explorer has ALREADY stored — zero RPC (and deliberately NO live-lag RPC
 * yield gate: non-RPC workers self-pace with sleeps between chunks, the
 * 2026-08-21 lesson). Lifecycle shape follows NftBackfiller: staggered start,
 * cancellable sleeps, tests drive runOnce()/processChunk directly.
 *
 * Per chunk [from, to] (own watermark, clamped behind the explorer's, and
 * ending before a stablecoin sale the DEX has not stored the block of yet;
 * see stableRateHorizon):
 *  1. VENUE PASS — pull stored logs by the registry's fillTopics and keep only
 *     those EMITTED BY the venue's registered settlementContracts: anyone can
 *     emit a look-alike fill event from their own contract, only the venue's
 *     code emits from its address. Decode each through its venue's decoder.
 *     Every decoded leg must be backed by NFT movement in the SAME tx: a stored
 *     nft_transfers / nft_1155_transfers row of the same token and standard,
 *     carrying at least the leg's quantity, that leaves the event's seller and
 *     reaches its buyer (one transfer, or two hops through a router).
 *     Zero-address parties are patched from that evidence (provenLeg). A leg
 *     without it is DROPPED, not relabeled, with one exception: the two halves
 *     of a third-party match (seller -> match caller, caller -> bidder, while
 *     the token moved seller -> bidder) are joined into one proven sale
 *     (joinThirdPartyMatches). A tx with no proven or joined leg stays
 *     unclaimed, and the fallback never turns a tx sent to a settlement
 *     contract into a sale. Events that carry no items join the tx's transfers
 *     that agree with their known parties. Rejections are counted in memory
 *     (chunk debug line plus a rate-limited info line), never written. Value
 *     the payment (native/WETH 1:1; a stablecoin known by address at the
 *     native/USD rate in force at its block; any other currency NULL and
 *     kept), and insert one nft_sales row per NFT leg.
 *  2. FALLBACK MATCHER — over the same chunk's nft transfers not claimed by a
 *     venue: mints (from = 0x0) become kind='mint' with the tx value as price;
 *     transfers between distinct EOAs mediated by an unknown contract, whose
 *     tx carries native value or a WETH leg paying the seller, become
 *     kind='sale' venue='unattributed'.
 * Inserts are ON CONFLICT DO NOTHING and the watermark moves only on success,
 * so replays are exact no-ops.
 */
export class NftSaleNormalizer implements ILifecycle {
  private readonly logger: ILogger;
  private running = true;
  private scheduled?: ReturnType<typeof setTimeout>;
  /** The loop, for stop() to wait on. */
  private readonly background = new BackgroundWork();
  private readonly clock: () => number;
  /** Process-lifetime provenance totals (in memory, never persisted). */
  private readonly provenance: NftProvenanceCounts = emptyProvenance();
  /** Rejection total as of the last provenance info line, and when it went out. */
  private provenanceReported = 0;
  private provenanceReportedAt = Number.NEGATIVE_INFINITY;
  /** Lowercased wrapped-native address (empty when unconfigured). */
  private readonly wrappedNative: string;
  /** Stablecoins known by address: KNOWN_STABLECOIN_ADDRESSES ∪ config.stablecoins. */
  private readonly stablecoins: ReadonlySet<string>;
  /** Indexed decimals per stablecoin. A miss is not cached, so a token indexed later still resolves. */
  private readonly stableDecimals = new Map<string, number>();
  private readonly dexWatermark?: () => Promise<number | undefined>;
  /** The block of the stablecoin sale the normalizer is waiting at, so a wait re-reads no logs. */
  private waitingAt: number | null = null;
  /** While the DEX tail is too far behind to wait for (logged once each way). */
  private dexTailOutOfReach = false;

  constructor(
    private readonly repos: IExplorerRepositories,
    private readonly rates: INftSaleRates,
    private readonly tokens: ITokenRepository,
    private readonly config: NftSaleNormalizerConfig,
    logger: ILogger,
    options: NftSaleNormalizerOptions = {},
  ) {
    this.logger = logger.child("nft-sales");
    this.clock = options.clock ?? Date.now;
    this.dexWatermark = options.dexWatermark;
    this.wrappedNative = config.wrappedNative.toLowerCase();
    this.stablecoins = stablecoinsByAddress(config.stablecoins);
  }

  public async start(): Promise<void> {
    if (!this.config.enabled) return;
    this.running = true;
    this.background.reset();
    // Staggered behind startup so the live indexer establishes its watermark.
    this.scheduled = setTimeout(() => this.background.run(() => this.loop()), 15_000);
    this.scheduled.unref?.();
  }

  /** Resolves once the chunk in flight has landed with its watermark, or failed without moving it. */
  public async stop(): Promise<void> {
    this.running = false;
    if (this.scheduled) {
      clearTimeout(this.scheduled);
      this.scheduled = undefined;
    }
    await this.background.settle();
  }

  private async loop(): Promise<void> {
    while (this.running) {
      let progressed = false;
      try {
        progressed = await this.runOnce();
      } catch (err) {
        // Watermark untouched (success-only): this chunk replays next round.
        this.background.logFailure(this.logger, "error", "NFT sale normalizer chunk failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
      if (!this.running) return;
      await this.sleep(progressed ? this.config.pauseMs : this.config.idleMs);
    }
  }

  /**
   * Process at most one chunk. Returns true when a chunk was processed (more
   * may be pending), false when idle. Public so tests drive it directly.
   */
  public async runOnce(): Promise<boolean> {
    if (!this.config.enabled) return false;
    const last = await this.repos.meta.getNumber(META_EXPLORER_LAST_BLOCK);
    if (last === undefined) return false;

    const wm = await this.repos.meta.getNumber(META_NFT_SALES_BLOCK);
    if (wm === undefined) {
      // Cold start: tail from the live head. History is the backfill script's
      // job (scripts/backfill-nft-sales.mjs) — a tailer that started at block 0
      // would grind through months of logs on the write path.
      await this.repos.meta.setNumber(META_NFT_SALES_BLOCK, last);
      this.logger.info("NFT sale normalizer initialized at live watermark", { block: last });
      return false;
    }
    if (wm >= last) return false; // clamped behind the explorer watermark

    const from = wm + 1;
    // Read at most once a round, and only when a stablecoin sale needs it.
    let horizon: number | null | undefined;
    const rateHorizon = async (): Promise<number | null> => {
      if (horizon === undefined) horizon = await this.stableRateHorizon(last);
      return horizon;
    };
    if (this.waitingAt === from) {
      const h = await rateHorizon();
      if (h !== null && h < from) return false; // the DEX has not stored that sale's block yet
    }
    let to = Math.min(last, wm + Math.max(1, this.config.chunkBlocks));
    let chunk = await this.planChunk(from, to);
    let wait: number | null = null;
    if (chunk.stableBlocks.length > 0) {
      const h = await rateHorizon();
      if (h !== null) wait = firstBlockAbove(chunk.stableBlocks, h);
    }
    this.waitingAt = wait;
    if (wait !== null) {
      // Normalize up to the block before that sale and wait there, so the
      // tape stays in block order (NftStatsJob picks up new sales by block).
      if (wait === from) return false;
      to = wait - 1;
      chunk = await this.planChunk(from, to);
    }
    const inserted = await this.repos.nftMarket.insertSales(chunk.rows);
    // SUCCESS-ONLY watermark: reached only when every read/insert above landed.
    await this.repos.meta.setNumber(META_NFT_SALES_BLOCK, to);
    // Totals grow only past the watermark, so a failed chunk's replay never
    // counts its rejections twice.
    const counts = chunk.provenance;
    addProvenance(this.provenance, counts);
    if (inserted > 0 || counts.foreignEmitterLogs > 0 || counts.rejectedLegs > 0) {
      this.logger.debug("NFT sales chunk normalized", {
        from,
        to,
        inserted,
        foreignEmitterLogs: counts.foreignEmitterLogs,
        rejectedLegs: counts.rejectedLegs,
        selfTradeLegs: counts.selfTradeLegs,
      });
    }
    this.maybeReportProvenance();
    return true;
  }

  /**
   * The highest block whose stablecoin sales may be valued now, or null when
   * none needs to wait. A stablecoin sale is valued from the reference pool's
   * trades the DEX has stored, and the DEX stores a block's trades when its
   * live watermark passes it, which on the box trailed the explorer's by
   * 420-450 blocks (about 45 s) on 2026-10-07. Valued earlier, the sale would
   * miss its block's latest trades, or have none within 900 s and be stored
   * unpriced, and the normalizer never revisits a row it inserted. So it waits
   * for that watermark, unless there is none to read or the DEX tail is more
   * than STABLE_RATE_WAIT_MAX_LAG_BLOCKS behind the explorer. Sales valued
   * then, and sales in a range the DEX skipped, are valued from the trades it
   * has (unpriced with none within 900 s); scripts/repair-nft-usdg-prices.mjs
   * re-values them once GapReplayer has stored the range.
   */
  private async stableRateHorizon(explorerLast: number): Promise<number | null> {
    if (!this.dexWatermark) return null;
    const dexLast = await this.dexWatermark();
    if (dexLast === undefined) return null;
    const behind = explorerLast - dexLast;
    if (behind > STABLE_RATE_WAIT_MAX_LAG_BLOCKS) {
      if (!this.dexTailOutOfReach) {
        this.dexTailOutOfReach = true;
        this.logger.warn(
          "DEX tail too far behind to wait for: stablecoin NFT sales past its watermark are valued from the " +
            "trades it has stored, unpriced without one in the 900 s before them; " +
            "scripts/repair-nft-usdg-prices.mjs re-values them once GapReplayer has stored the range",
          { dexLastBlock: dexLast, explorerLastBlock: explorerLast, behind },
        );
      }
      return null;
    }
    if (this.dexTailOutOfReach) {
      this.dexTailOutOfReach = false;
      this.logger.info("DEX tail back within reach: stablecoin NFT sales wait for its watermark again", {
        dexLastBlock: dexLast,
        behind,
      });
    }
    return dexLast;
  }

  /**
   * At most one info line per PROVENANCE_LOG_EVERY_MS, and only once a
   * rejection has landed since the previous line: the process totals plus the
   * latest offending tx of each kind, so dropped fills are never silent.
   */
  private maybeReportProvenance(): void {
    const totals = this.provenance;
    const rejections = totals.foreignEmitterLogs + totals.rejectedLegs;
    if (rejections === this.provenanceReported) return;
    const now = this.clock();
    if (now - this.provenanceReportedAt < PROVENANCE_LOG_EVERY_MS) return;
    this.provenanceReported = rejections;
    this.provenanceReportedAt = now;
    this.logger.info("NFT venue fills dropped by the provenance rules (process totals)", { ...totals });
  }

  /** Normalize one block range and insert its rows. Public for tests; throws on failure (watermark held). */
  public async processChunk(from: number, to: number): Promise<NftSaleChunkResult> {
    const chunk = await this.planChunk(from, to);
    return { inserted: await this.repos.nftMarket.insertSales(chunk.rows), ...chunk.provenance };
  }

  /** Normalize one block range in memory: its rows, provenance counts and stablecoin sale blocks. */
  private async planChunk(from: number, to: number): Promise<PlannedChunk> {
    const market = this.repos.nftMarket;

    // Shared transfer context: both passes need the chunk's NFT transfers.
    const transfers721 = await market.nftTransfersInRange(from, to);
    const transfers1155 = await market.nft1155TransfersInRange(from, to);
    const legsByTx = new Map<string, TransferLeg[]>();
    const addLeg = (leg: TransferLeg): void => {
      const list = legsByTx.get(leg.txHash);
      if (list) list.push(leg);
      else legsByTx.set(leg.txHash, [leg]);
    };
    for (const t of transfers721) {
      addLeg({
        txHash: t.txHash,
        logIndex: t.logIndex,
        fillIndex: 0,
        blockNumber: t.blockNumber,
        ts: t.ts,
        contract: t.contract,
        tokenId: t.tokenId,
        standard: "erc721",
        amount: "1",
        from: t.from,
        to: t.to,
      });
    }
    for (const t of transfers1155) {
      addLeg({
        txHash: t.txHash,
        logIndex: t.logIndex,
        fillIndex: t.transferIndex,
        blockNumber: t.blockNumber,
        ts: t.ts,
        contract: t.contract,
        tokenId: t.tokenId,
        standard: "erc1155",
        amount: t.amount,
        from: t.from,
        to: t.to,
      });
    }

    const claimedTx = new Set<string>();
    const provenance = emptyProvenance();
    const venue = await this.venuePass(from, to, legsByTx, claimedTx, provenance);
    const rows = [...venue.rows, ...(await this.fallbackPass(from, to, legsByTx, claimedTx))];
    return { rows, provenance, stableBlocks: venue.stableBlocks };
  }

  /* ------------------------------ venue pass ------------------------------ */

  private async venuePass(
    from: number,
    to: number,
    legsByTx: Map<string, TransferLeg[]>,
    claimedTx: Set<string>,
    provenance: NftProvenanceCounts,
  ): Promise<{ rows: StoredNftSale[]; stableBlocks: number[] }> {
    const topics = allFillTopics();
    if (topics.length === 0) return { rows: [], stableBlocks: [] };
    const logs = await this.repos.nftMarket.logsByTopicsInRange(topics, from, to);
    const fills: VenueFill[] = [];
    const unproven: VenueFill[] = [];

    for (const log of logs) {
      const venue = log.topic0 ? venueByFillTopic(log.topic0) : undefined;
      if (!venue?.decoder || !venue.settlementContracts.includes(log.address.toLowerCase())) {
        // A registered fill topic from any other emitter is a look-alike (or
        // an unregistered deployment): counted, never attributed. The tx's
        // real transfers stay open to the fallback matcher.
        if (venue?.decoder) {
          provenance.foreignEmitterLogs += 1;
          provenance.sampleForeignEmitterTx = log.txHash;
        }
        continue;
      }
      const decoded = venue.decoder(log);
      if (decoded === null) {
        // Malformed venue event — skip, never guess (raw log stays stored).
        this.logger.warn("Undecodable venue fill event skipped", {
          venue: venue.slug,
          txHash: log.txHash,
          logIndex: log.logIndex,
        });
        continue;
      }
      const kind = venue.listingClass === "amm" ? ("amm_swap" as const) : ("sale" as const);
      const txLegs = legsByTx.get(log.txHash) ?? [];

      let fillLegs: DecodedNftFillLeg[];
      if (decoded.kind === "fills") {
        fillLegs = [];
        for (const leg of decoded.legs) {
          const proven = this.provenLeg(leg, txLegs);
          if (proven) fillLegs.push(proven);
          else unproven.push({ log, venue: venue.slug, kind, leg });
        }
      } else {
        // The venue event lacks item legs — join the same-tx NFT transfers.
        fillLegs = this.joinItemLegs(decoded, txLegs);
      }
      if (fillLegs.length === 0) continue;

      claimedTx.add(log.txHash);
      for (const leg of fillLegs) fills.push({ log, venue: venue.slug, kind, leg });
    }

    const { joined, dropped } = this.joinThirdPartyMatches(unproven, legsByTx);
    for (const fill of joined) {
      claimedTx.add(fill.log.txHash);
      fills.push(fill);
    }
    for (const { log, leg } of dropped) {
      provenance.rejectedLegs += 1;
      if (leg.buyer !== ZERO_ADDRESS && leg.buyer === leg.seller) provenance.selfTradeLegs += 1;
      else provenance.sampleRejectedLegTx = log.txHash;
    }

    const stable = fills.filter((f) => this.isStablePriced(f.leg));
    const rates = await this.stableRatesFor(stable);
    const rows: StoredNftSale[] = [];
    for (const fill of fills) rows.push(await this.venueRow(fill, rates));
    return { rows, stableBlocks: stable.map((f) => f.log.blockNumber) };
  }

  /** A leg paid in a stablecoin known by address: valued at its block's native/USD rate. */
  private isStablePriced(leg: DecodedNftFillLeg): boolean {
    return leg.priced && leg.currency !== null && this.stablecoins.has(leg.currency.toLowerCase());
  }

  private async venueRow(
    { log, venue, kind, leg }: VenueFill,
    rates: ReadonlyMap<number, number | null>,
  ): Promise<StoredNftSale> {
    return {
      txHash: log.txHash,
      logIndex: log.logIndex,
      fillIndex: leg.fillIndex,
      blockNumber: log.blockNumber,
      ts: log.ts,
      contract: leg.contract,
      tokenId: leg.tokenId,
      standard: leg.standard,
      amount: leg.amount,
      buyer: leg.buyer,
      seller: leg.seller,
      venue,
      kind,
      currency: leg.priced ? leg.currency : null,
      priceRaw: leg.priced ? leg.priceRaw : "0",
      priceNative: leg.priced
        ? await this.valueNative(leg.currency, leg.priceRaw, rates.get(log.ts) ?? null)
        : null,
    };
  }

  /**
   * The native/USD rate at the block time of every stablecoin-priced fill
   * (`stable`), in one read. A chunk without such a fill reads nothing:
   * native, WETH and unpriced legs need no rate.
   */
  private async stableRatesFor(stable: readonly VenueFill[]): Promise<ReadonlyMap<number, number | null>> {
    if (stable.length === 0) return new Map();
    return this.rates.ratesAt([...new Set(stable.map((f) => f.log.ts))]);
  }

  /**
   * Joins the halves of a third-party match. Seaport 1.6 emits a match's
   * recipient (its caller, unless it names another) as every matched order's
   * event recipient, so when a third party matches a listing with a bid, the
   * listing decodes seller -> caller and the bid caller -> bidder while the
   * token moved seller -> bidder, and provenLeg proves neither. Two unproven
   * legs of one token in one tx that meet at one party (the first's buyer is
   * the second's seller) become ONE sale, the first's seller -> the second's
   * buyer, when the movement proves that sale. The sale keeps the buyer's
   * half: its key, quantity and price (what the buyer paid, the decoder's
   * pricing rule); the caller's spread is not a sale. Only legs naming two
   * distinct non-zero parties join, no leg plays both roles, a buyer's half
   * joins once, a seller's half backs at most the units it offered (one
   * ERC-1155 listing can meet several bids), and a join never makes a sale
   * from an address to itself. Every leg that joined nothing is dropped, in
   * fill order.
   */
  private joinThirdPartyMatches(
    unproven: VenueFill[],
    legsByTx: Map<string, TransferLeg[]>,
  ): { joined: VenueFill[]; dropped: VenueFill[] } {
    const named = (l: DecodedNftFillLeg): boolean =>
      l.buyer !== ZERO_ADDRESS && l.seller !== ZERO_ADDRESS && l.buyer !== l.seller;
    const byTx = new Map<string, VenueFill[]>();
    for (const fill of unproven) {
      if (!named(fill.leg)) continue;
      const list = byTx.get(fill.log.txHash);
      if (list) list.push(fill);
      else byTx.set(fill.log.txHash, [fill]);
    }
    const toBuyers = new Set<VenueFill>();
    /** Units of a seller's half not yet joined to a buyer's half. */
    const unitsLeft = new Map<VenueFill, bigint>();
    const unitsOf = (f: VenueFill): bigint => unitsLeft.get(f) ?? BigInt(safeBig(f.leg.amount));
    const joined: VenueFill[] = [];
    for (const [txHash, fills] of byTx) {
      const txLegs = legsByTx.get(txHash) ?? [];
      for (const toBuyer of fills) {
        if (unitsLeft.has(toBuyer)) continue; // already joined as a seller's half
        const { leg } = toBuyer;
        const units = BigInt(safeBig(leg.amount));
        // The other half: the token leaving the real seller for the party this
        // half names as its seller (the match caller).
        const fromSeller = fills.find(
          (f) =>
            f !== toBuyer &&
            !toBuyers.has(f) &&
            f.venue === toBuyer.venue &&
            f.leg.contract === leg.contract &&
            f.leg.tokenId === leg.tokenId &&
            f.leg.standard === leg.standard &&
            f.leg.buyer === leg.seller &&
            f.leg.seller !== leg.buyer &&
            unitsOf(f) >= units &&
            this.provenLeg({ ...leg, seller: f.leg.seller }, txLegs) !== undefined,
        );
        if (!fromSeller) continue;
        toBuyers.add(toBuyer);
        unitsLeft.set(fromSeller, unitsOf(fromSeller) - units);
        joined.push({ ...toBuyer, leg: { ...leg, seller: fromSeller.leg.seller } });
      }
    }
    return { joined, dropped: unproven.filter((fill) => !toBuyers.has(fill) && !unitsLeft.has(fill)) };
  }

  /**
   * Every canonical item must have consistent same-transaction transfer
   * evidence: the leg with any zero-address party patched, or undefined when
   * this tx's stored NFT transfers do not prove it (the leg is dropped).
   *
   * Candidates are the tx's transfers of the same token (contract, tokenId,
   * standard) carrying at least the leg's quantity. An ERC-721 transfer is
   * always 1. An ERC-1155 transfer may carry MORE than the leg, because
   * Seaport aggregates same-token executions across the orders of one
   * fulfillment into a single TransferSingle while each order's OrderFulfilled
   * reports its own share. A known seller must be some candidate's `from` and
   * a known buyer some candidate's `to`: one transfer, or two hops through a
   * router (an accepted bid routed seller -> router -> bidder). A zero party
   * comes from the candidate on the known party's side, or from the first
   * candidate when both are zero.
   */
  private provenLeg(leg: DecodedNftFillLeg, txLegs: TransferLeg[]): DecodedNftFillLeg | undefined {
    const quantity = BigInt(safeBig(leg.amount));
    if (quantity <= 0n) return undefined;
    const candidates = txLegs.filter(
      (t) =>
        t.contract === leg.contract &&
        t.tokenId === leg.tokenId &&
        t.standard === leg.standard &&
        BigInt(safeBig(t.amount)) >= quantity,
    );
    if (candidates.length === 0) return undefined;
    const sellerKnown = leg.seller !== ZERO_ADDRESS;
    const buyerKnown = leg.buyer !== ZERO_ADDRESS;
    const leavesSeller = sellerKnown ? candidates.find((t) => t.from === leg.seller) : candidates[0];
    const reachesBuyer = buyerKnown ? candidates.find((t) => t.to === leg.buyer) : candidates[0];
    if (!leavesSeller || !reachesBuyer) return undefined;
    return {
      ...leg,
      buyer: buyerKnown ? leg.buyer : leavesSeller.to,
      seller: sellerKnown ? leg.seller : reachesBuyer.from,
    };
  }

  /** Synthesize legs from same-tx transfers for events that carry no items. */
  private joinItemLegs(
    decoded: {
      buyer: string | null;
      seller: string | null;
      priced: boolean;
      currency: string | null;
      priceRaw: string;
    },
    txLegs: TransferLeg[],
  ): DecodedNftFillLeg[] {
    // A zero-address party is unknown, exactly as in provenLeg: a known party
    // must agree with the joined transfer, an unknown one comes from it.
    const buyer = decoded.buyer && decoded.buyer !== ZERO_ADDRESS ? decoded.buyer : null;
    const seller = decoded.seller && decoded.seller !== ZERO_ADDRESS ? decoded.seller : null;
    txLegs = txLegs.filter((t) => (!buyer || buyer === t.to) &&
      (!seller || seller === t.from));
    if (txLegs.length === 0) return [];
    const allocated = allocateProRata(decoded.priced ? decoded.priceRaw : "0", txLegs.length);
    return txLegs.map((t, i) => ({
      fillIndex: i,
      contract: t.contract,
      tokenId: t.tokenId,
      standard: t.standard,
      amount: t.amount,
      buyer: buyer ?? t.to,
      seller: seller ?? t.from,
      priced: decoded.priced,
      currency: decoded.currency,
      priceRaw: allocated[i],
    }));
  }

  /* ---------------------------- fallback pass ----------------------------- */

  private async fallbackPass(
    from: number,
    to: number,
    legsByTx: Map<string, TransferLeg[]>,
    claimedTx: Set<string>,
  ): Promise<StoredNftSale[]> {
    const market = this.repos.nftMarket;
    const openTx = [...legsByTx.keys()].filter((h) => !claimedTx.has(h));
    if (openTx.length === 0) return [];

    // Every open hash is the transaction of an NFT transfer in [from, to], so
    // its transaction and its WETH legs are in those blocks too; the range
    // lets a partitioned table reach only the partitions holding them.
    const txByHash = new Map<string, StoredTransaction>();
    for (const tx of await market.transactionsByHashes(openTx, from, to)) txByHash.set(tx.hash, tx);

    // Contract-ness of every party + mediator in one bulk read. Unknown
    // addresses read as EOAs — the honest default on a partially-indexed store.
    const addrs = new Set<string>();
    for (const h of openTx) {
      for (const leg of legsByTx.get(h) ?? []) {
        addrs.add(leg.from);
        addrs.add(leg.to);
      }
      const tx = txByHash.get(h);
      if (tx?.to) addrs.add(tx.to);
    }
    const contracts = await market.knownContracts([...addrs]);

    // WETH legs for candidate txs without native value (payment probe).
    const weth = this.config.wrappedNative.toLowerCase();
    const wethByTx = new Map<string, { to: string; amount: string }[]>();
    if (weth) {
      for (const t of await market.tokenTransfersByTxHashes(openTx, weth, from, to)) {
        const list = wethByTx.get(t.txHash);
        const entry = { to: t.to, amount: t.amount };
        if (list) list.push(entry);
        else wethByTx.set(t.txHash, [entry]);
      }
    }

    const rows: StoredNftSale[] = [];
    for (const h of openTx) {
      const legs = legsByTx.get(h) ?? [];
      const tx = txByHash.get(h);

      // MINTS: from the zero address → kind='mint', tx value as the price
      // (pro-rata across the tx's mint legs, native currency).
      const mintLegs = legs.filter((l) => l.from === ZERO_ADDRESS && !BURN.has(l.to));
      if (mintLegs.length > 0) {
        const value = tx && tx.value !== "0" ? tx.value : null;
        const allocated = allocateProRata(value ?? "0", mintLegs.length);
        mintLegs.forEach((leg, i) => {
          rows.push(
            this.saleRow(leg, {
              buyer: leg.to,
              seller: ZERO_ADDRESS,
              kind: "mint",
              currency: null,
              priceRaw: allocated[i],
              priceNative: value !== null ? rawNativeToNumber(allocated[i]) : null,
            }),
          );
        });
      }

      // SALES: distinct-EOA transfers mediated by an unknown contract, with a
      // native or WETH payment reaching the seller.
      if (!tx?.to) continue;
      const mediator = tx.to;
      if (isSettlementContract(mediator)) continue; // the venue pass owns these
      const saleLegs = legs.filter(
        (l) =>
          l.from !== ZERO_ADDRESS &&
          !BURN.has(l.to) &&
          l.from !== l.to &&
          l.from !== mediator &&
          l.to !== mediator &&
          l.contract !== mediator && // a direct transferFrom is a plain transfer
          !contracts.has(l.from) &&
          !contracts.has(l.to),
      );
      if (saleLegs.length === 0) continue;

      const nativeValue = tx.value !== "0" ? BigInt(safeBig(tx.value)) : 0n;
      if (nativeValue > 0n) {
        const allocated = allocateProRata(nativeValue.toString(), saleLegs.length);
        saleLegs.forEach((leg, i) => {
          rows.push(
            this.saleRow(leg, {
              buyer: leg.to,
              seller: leg.from,
              kind: "sale",
              currency: null,
              priceRaw: allocated[i],
              priceNative: rawNativeToNumber(allocated[i]),
            }),
          );
        });
        continue;
      }

      // WETH path: legs paying a seller of this tx. Allocation is per seller —
      // that seller's proceeds split across their own legs.
      const wethLegs = wethByTx.get(h) ?? [];
      if (wethLegs.length === 0) continue;
      const bySeller = new Map<string, bigint>();
      const sellers = new Set(saleLegs.map((l) => l.from));
      for (const wl of wethLegs) {
        if (!sellers.has(wl.to)) continue;
        bySeller.set(wl.to, (bySeller.get(wl.to) ?? 0n) + BigInt(safeBig(wl.amount)));
      }
      for (const seller of bySeller.keys()) {
        const sellerLegs = saleLegs.filter((l) => l.from === seller);
        const allocated = allocateProRata((bySeller.get(seller) ?? 0n).toString(), sellerLegs.length);
        sellerLegs.forEach((leg, i) => {
          rows.push(
            this.saleRow(leg, {
              buyer: leg.to,
              seller,
              kind: "sale",
              currency: weth,
              priceRaw: allocated[i],
              // WETH is 1:1 native by definition.
              priceNative: rawNativeToNumber(allocated[i]),
            }),
          );
        });
      }
    }
    return rows;
  }

  private saleRow(
    leg: TransferLeg,
    over: {
      buyer: string;
      seller: string;
      kind: StoredNftSale["kind"];
      currency: string | null;
      priceRaw: string;
      priceNative: number | null;
    },
  ): StoredNftSale {
    return {
      txHash: leg.txHash,
      logIndex: leg.logIndex,
      fillIndex: leg.fillIndex,
      blockNumber: leg.blockNumber,
      ts: leg.ts,
      contract: leg.contract,
      tokenId: leg.tokenId,
      standard: leg.standard,
      amount: leg.amount,
      buyer: over.buyer,
      seller: over.seller,
      venue: UNATTRIBUTED_VENUE,
      kind: over.kind,
      currency: over.currency,
      priceRaw: over.priceRaw,
      priceNative: over.priceNative,
    };
  }

  /* ------------------------------- pricing -------------------------------- */

  /**
   * Value a raw payment in native units, or null: the row is kept, honestly
   * unpriced.
   *  - Native and WETH (wrappedNative): 1:1 at 18 decimals.
   *  - A stablecoin known by ADDRESS (KNOWN_STABLECOIN_ADDRESSES or
   *    STABLECOIN_ADDRESSES): its dollar amount at its indexed decimals, over
   *    `nativeUsd`, the native/USD rate in force at the sale's block. No rate,
   *    or no indexed decimals, is null, never a rate from another moment.
   *  - Any other ERC-20: null. Not PriceService.tokenPriceNative: that route
   *    walk, which the Nestfolio rehaul banned for marks, valued 17 USDG at
   *    6,463,786 native (2,820 USDG-priced Seaport rows summed to 988,198,711
   *    native in the day to 2026-10-07 17:17Z). Not a current pool spot
   *    either: a past sale is valued at its own block.
   */
  private async valueNative(
    currency: string | null,
    priceRaw: string,
    nativeUsd: number | null,
  ): Promise<number | null> {
    if (currency === null) return rawNativeToNumber(priceRaw);
    const token = currency.toLowerCase();
    if (token === this.wrappedNative) return rawNativeToNumber(priceRaw);
    if (!this.stablecoins.has(token) || nativeUsd === null) return null;
    const decimals = await this.decimalsOf(token);
    return decimals === null ? null : stableToNative(priceRaw, decimals, nativeUsd);
  }

  /** A stablecoin's decimals from the tokens table; null while it is not indexed. */
  private async decimalsOf(token: string): Promise<number | null> {
    const hit = this.stableDecimals.get(token);
    if (hit !== undefined) return hit;
    const decimals = (await this.tokens.get(token))?.decimals;
    if (typeof decimals !== "number" || !Number.isInteger(decimals) || decimals < 0) return null;
    this.stableDecimals.set(token, decimals);
    return decimals;
  }

  private sleep(ms: number): Promise<void> {
    return this.background.sleep(ms, { unref: true });
  }
}

function emptyProvenance(): NftProvenanceCounts {
  return {
    foreignEmitterLogs: 0,
    rejectedLegs: 0,
    selfTradeLegs: 0,
    sampleForeignEmitterTx: null,
    sampleRejectedLegTx: null,
  };
}

/** Fold one chunk's rejections into the process totals (the latest samples win). */
function addProvenance(totals: NftProvenanceCounts, chunk: NftProvenanceCounts): void {
  totals.foreignEmitterLogs += chunk.foreignEmitterLogs;
  totals.rejectedLegs += chunk.rejectedLegs;
  totals.selfTradeLegs += chunk.selfTradeLegs;
  totals.sampleForeignEmitterTx = chunk.sampleForeignEmitterTx ?? totals.sampleForeignEmitterTx;
  totals.sampleRejectedLegTx = chunk.sampleRejectedLegTx ?? totals.sampleRejectedLegTx;
}

/** The lowest of `blocks` above `horizon`, or null when none is. */
function firstBlockAbove(blocks: readonly number[], horizon: number): number | null {
  let first: number | null = null;
  for (const b of blocks) if (b > horizon && (first === null || b < first)) first = b;
  return first;
}

/** "0" when unparseable (skip-never-guess for amounts that must sum). */
function safeBig(v: string): string {
  try {
    BigInt(v);
    return v;
  } catch {
    return "0";
  }
}

/**
 * Split a raw uint total equally across `n` legs (decimal strings), assigning
 * the integer-division remainder to leg 0 so the parts sum to the exact total.
 */
export function allocateProRata(total: string, n: number): string[] {
  if (n <= 0) return [];
  let t: bigint;
  try {
    t = BigInt(total);
  } catch {
    t = 0n;
  }
  const base = t / BigInt(n);
  const remainder = t % BigInt(n);
  return Array.from({ length: n }, (_, i) => (i === 0 ? base + remainder : base).toString());
}

/** Raw 18-decimal units → native number (nulls on non-finite). */
function rawNativeToNumber(raw: string): number | null {
  const v = Number(raw) / 1e18;
  return Number.isFinite(v) ? v : null;
}

/**
 * Raw stablecoin units → native: the dollar amount (one unit of a stablecoin
 * is $1) over `nativeUsd`, in USD per native. Null on an unusable rate or
 * amount. scripts/repair-nft-usdg-prices.mjs mirrors this expression exactly,
 * operand order included, so a repaired row and a fresh row agree to the bit.
 */
export function stableToNative(priceRaw: string, decimals: number, nativeUsd: number): number | null {
  if (!Number.isFinite(nativeUsd) || nativeUsd <= 0) return null;
  const v = Number(priceRaw) / 10 ** decimals / nativeUsd;
  return Number.isFinite(v) && v >= 0 ? v : null;
}

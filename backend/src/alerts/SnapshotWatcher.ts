import type { IAlertsRepositories } from "../database/repositories/PgAlertsRepositories";
import type { ILogger, ITokenListingRepository, TokenListingRow } from "../interfaces";
import type { AlertRule } from "../types";
import type { FirePipeline } from "./AlertsEvaluator";

/**
 * Nest Alerts — SNAPSHOT conditions (docs/nest-alerts-architecture.md §4.5).
 *
 * The event streams tail block ranges: each row is a discrete thing that
 * happened. `TOKEN_PCT_MOVE` and `TOKEN_VOLUME` are not like that. Their
 * metrics — 24h price change and 24h USD volume — are ROLLUPS held in
 * `token_listings`, rewritten wholesale by TokenListingRefresher every
 * TOKEN_LISTING_REFRESH_MS (~30s). There is no stream to tail and no block to
 * anchor to, so this watcher runs its own pass on its own cadence
 * (ALERTS_SNAPSHOT_POLL_MS) and never touches a stream watermark.
 *
 * The probe direction inverts too. A stream window starts from ROWS and asks
 * "which rules watch these addresses"; a snapshot pass starts from the RULES
 * (`findEnabledByConditions`) and asks "what does the metric table say about
 * these targets" — ONE `address = ANY($1)` read per pass, matched in memory.
 * `token_listings.address` IS the token address, which is exactly what a
 * TOKEN rule's `target` holds, so no translation happens anywhere.
 *
 * LEVEL SEMANTICS WITH RE-ARM — the whole reason this is not a plain
 * comparison. v1's browser engine fired whenever `|Δ24h| >= percent` was true
 * and then marked the alert consumed; a server-side rule has no such
 * one-and-done, so a naive port would re-fire on every pass for as long as a
 * token sat above the threshold. Instead the satisfied/unsatisfied side is
 * stored in `alert_rule_state` and every ENTRY into satisfied fires:
 *
 *   - first observation ARMS AND FIRES when it is already satisfied. This is
 *     the DEFAULT case, not an edge: a user looking at "$1.2M volume" asks for
 *     "volume over $50k", and v1 answered on the very next payload. Staying
 *     silent until the metric fell out and came back would read as a broken
 *     feature — and for a 24h rollup that could be tomorrow, or never;
 *   - first observation UNSATISFIED arms silently, as before;
 *   - satisfied → satisfied: nothing (the value is refreshed, no fire) — the
 *     stored side is what stops the level from re-firing every 30 seconds;
 *   - satisfied → unsatisfied: the rule RE-ARMS (no fire — these conditions are
 *     one-directional by design; "volume fell back under $50k" is not an alert
 *     anyone asked for);
 *   - unsatisfied → satisfied: FIRE.
 *
 * TOKEN_PRICE_CROSS deliberately does NOT work this way (AlertsEvaluator): a
 * crossing is a transition by definition, so a level already passed when the
 * rule was made must stay silent until the price genuinely crosses it. A level
 * condition asks "is it big", a crossing asks "did it move" — same state row,
 * different question, and only one of them is answered by the present value.
 *
 * A missing listing row or a NULL/non-finite metric KEEPS THE PRIOR STATE and
 * never fires: an unlisted token must not silently re-arm a rule and hand it a
 * duplicate fire the moment the row comes back.
 *
 * Everything downstream is the existing {@link FirePipeline}: per-rule
 * created_block floor, per-owner rate cap, then the repository's atomic fire()
 * (cooldown, one-shot self-disable, inbox insert). Snapshot fires carry no
 * tx_hash — there is no transaction behind a rollup — so they take no dedup
 * row; the stored side IS the dedup, and the cooldown bounds the rate.
 */

// ------------------------------- conditions ---------------------------------

/** Fires when |24h price change %| >= params.percent (v1 "24h move"). */
export const CONDITION_TOKEN_PCT_MOVE = "TOKEN_PCT_MOVE";
/** Fires when 24h volume USD >= params.minUsd (v1 "Volume"). */
export const CONDITION_TOKEN_VOLUME = "TOKEN_VOLUME";
/**
 * NFT floor level (owner mandate 2026-08-27): the collection's 24h floor
 * against params.thresholdNative ETH, with a REQUIRED direction — `above`
 * satisfies at floor >= threshold, `below` at floor <= threshold. Same level
 * semantics with re-arm as the token snapshots; the metric source is the
 * nft_collection_stats 24h window instead of token_listings.
 */
export const CONDITION_NFT_FLOOR_LEVEL = "NFT_FLOOR_LEVEL";

/** Last SUCCESSFUL snapshot pass (unix seconds) — ops surface beside alerts:heartbeat. */
export const META_ALERTS_SNAPSHOT_TS = "alerts:snapshot_ts";

/**
 * Hard ceiling on rules examined per pass. Rules are user-created and capped
 * per owner (ALERTS_MAX_RULES_PER_OWNER), so this is a safety rail rather than
 * a tuning knob — it exists so one pass can never turn into an unbounded scan.
 * Hitting it is logged, not swallowed.
 */
export const SNAPSHOT_RULE_SCAN_LIMIT = 5_000;

/** `alert_rule_state.last_side` values for level conditions. */
const SIDE_SATISFIED = "satisfied";
const SIDE_UNSATISFIED = "unsatisfied";

// -------------------------------- watcher -----------------------------------

/**
 * The 24h floor read the NFT_FLOOR_LEVEL condition needs — a narrow seam so
 * the watcher depends on a capability, not the NFT market repository.
 */
export interface IAlertNftFloorSource {
  floorsFor(contracts: string[]): Promise<Map<string, number | null>>;
}

export class SnapshotWatcher {
  constructor(
    private readonly alerts: IAlertsRepositories,
    private readonly tokenListings: ITokenListingRepository,
    private readonly pipeline: FirePipeline,
    private readonly logger: ILogger,
    /** Optional (stores predating the NFT market, existing tests) — absent
     *  means NFT floor rules are simply never evaluated. */
    private readonly nftFloors?: IAlertNftFloorSource,
  ) {}

  /**
   * One snapshot pass over every enabled TOKEN_PCT_MOVE / TOKEN_VOLUME /
   * NFT_FLOOR_LEVEL rule. `headBlock` is the chain position stamped onto fires
   * (a rollup has no block of its own); pass the DEX live watermark, or 0 when
   * it is unknown.
   */
  public async runOnce(headBlock: number): Promise<void> {
    const rules = await this.alerts.rules.findEnabledByConditions(
      [CONDITION_TOKEN_PCT_MOVE, CONDITION_TOKEN_VOLUME, CONDITION_NFT_FLOOR_LEVEL],
      SNAPSHOT_RULE_SCAN_LIMIT,
    );
    if (!rules.length) return;
    if (rules.length >= SNAPSHOT_RULE_SCAN_LIMIT) {
      this.logger.warn("Snapshot rule scan hit its limit — rules beyond it are not evaluated", {
        limit: SNAPSHOT_RULE_SCAN_LIMIT,
      });
    }

    const tokenRules = rules.filter((r) => r.condition !== CONDITION_NFT_FLOOR_LEVEL);
    const floorRules = rules.filter((r) => r.condition === CONDITION_NFT_FLOOR_LEVEL);

    // ONE metric read per pass and per family, keyed by (lowercased) address.
    const listings = tokenRules.length
      ? await this.tokenListings.getMany(tokenRules.map((r) => r.target))
      : new Map<string, TokenListingRow>();
    const floors =
      floorRules.length && this.nftFloors
        ? await this.nftFloors.floorsFor(floorRules.map((r) => r.target))
        : new Map<string, number | null>();

    const nowSec = Math.floor(Date.now() / 1000);
    for (const rule of tokenRules) {
      await this.evaluateRule(rule, listings.get(rule.target), headBlock, nowSec);
    }
    for (const rule of floorRules) {
      await this.evaluateFloorRule(rule, floors.get(rule.target), headBlock, nowSec);
    }
  }

  /**
   * NFT_FLOOR_LEVEL — the level machinery with a direction. `above` satisfies
   * at floor >= threshold, `below` at floor <= threshold; every ENTRY into
   * satisfied fires (arm-and-fire on a satisfied first observation, exactly as
   * the token levels behave), satisfied→satisfied is silent, and leaving
   * satisfied re-arms without firing. A missing/NULL floor keeps prior state.
   */
  private async evaluateFloorRule(
    rule: AlertRule,
    floor: number | null | undefined,
    headBlock: number,
    nowSec: number,
  ): Promise<void> {
    const threshold = rule.params.thresholdNative;
    const direction = rule.params.direction;
    // Malformed stored rules are skipped rather than guessed at.
    if (typeof threshold !== "number" || !Number.isFinite(threshold) || threshold <= 0) return;
    if (direction !== "above" && direction !== "below") return;
    if (floor === null || floor === undefined || !Number.isFinite(floor)) return;

    const satisfied = direction === "above" ? floor >= threshold : floor <= threshold;
    const side = satisfied ? SIDE_SATISFIED : SIDE_UNSATISFIED;
    const state = await this.alerts.ruleState.get(rule.id);
    const lastSide = state?.lastSide ?? null;
    if (lastSide === side && state?.lastValue === floor) return;

    if (side === SIDE_SATISFIED && lastSide !== SIDE_SATISFIED) {
      await this.pipeline.fire(rule, {
        block: Math.max(headBlock, rule.createdBlock),
        firedAt: nowSec,
        payload: {
          stream: "nft_collection_stats",
          collection: rule.target,
          metric: "floor_native_24h",
          value: floor,
          threshold,
          direction,
          block: Math.max(headBlock, rule.createdBlock),
          ts: nowSec,
        },
      });
    }

    await this.alerts.ruleState.upsert({
      ruleId: rule.id,
      lastValue: floor,
      lastSide: side,
      aux: state?.aux ?? null,
      updatedAt: nowSec,
    });
  }

  private async evaluateRule(
    rule: AlertRule,
    listing: TokenListingRow | undefined,
    headBlock: number,
    nowSec: number,
  ): Promise<void> {
    const threshold = thresholdOf(rule);
    // Params are validated at every write path; a malformed stored rule is
    // skipped rather than guessed at (a 0 threshold would fire on everything).
    if (threshold === null) return;
    const metric = metricOf(rule, listing);
    // Unlisted token / NULL metric: prior state stands untouched, no fire.
    if (metric === null) return;

    const side = metric >= threshold ? SIDE_SATISFIED : SIDE_UNSATISFIED;
    const state = await this.alerts.ruleState.get(rule.id);
    const lastSide = state?.lastSide ?? null;
    // Nothing moved — skip the write entirely (most rules, most passes).
    if (lastSide === side && state?.lastValue === metric) return;

    // Every ENTRY into satisfied fires — including the first observation, when
    // there is no stored side at all. `lastSide !== SIDE_SATISFIED` is what
    // holds the line: while the metric merely stays satisfied, nothing fires.
    if (side === SIDE_SATISFIED && lastSide !== SIDE_SATISFIED) {
      await this.pipeline.fire(rule, {
        // A rollup has no block of its own. Stamping the current head keeps
        // block_number honest about WHERE the chain was at fire time; the
        // per-rule floor is vacuous here by construction — a snapshot read is
        // always CURRENT data, so it can never predate the rule — and the
        // max() keeps that true even if the head watermark is unknown (0).
        block: Math.max(headBlock, rule.createdBlock),
        // Wall clock, not listing.updatedAt: fired_at drives the cooldown
        // guard, and a stale/zero rollup timestamp would wedge it.
        firedAt: nowSec,
        payload: {
          stream: "token_listings",
          token: rule.target,
          metric: rule.condition === CONDITION_TOKEN_PCT_MOVE ? "pct_move_24h" : "volume_24h_usd",
          value: metric,
          threshold,
          // Signed change is what the UI shows; `value` is the |Δ| it matched on.
          ...(rule.condition === CONDITION_TOKEN_PCT_MOVE
            ? { changePct: listing?.priceChange24h ?? null }
            : {}),
          snapshotAt: listing?.updatedAt ?? null,
          block: Math.max(headBlock, rule.createdBlock),
          ts: nowSec,
        },
      });
    }

    // The side is recorded whether or not the fire survived the pipeline
    // (cooldown / rate cap): a consumed transition is consumed, exactly as the
    // swap-stream crossings behave. Forward-only alerting misses, never
    // late-double-fires.
    await this.alerts.ruleState.upsert({
      ruleId: rule.id,
      lastValue: metric,
      lastSide: side,
      aux: state?.aux ?? null,
      updatedAt: nowSec,
    });
  }
}

// -------------------------------- helpers -----------------------------------

/** The rule's threshold, or null when the stored params are unusable. */
function thresholdOf(rule: AlertRule): number | null {
  const raw =
    rule.condition === CONDITION_TOKEN_PCT_MOVE ? rule.params.percent : rule.params.minUsd;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return null;
  return raw;
}

/**
 * The metric the rule compares, or null when it is unavailable (missing row,
 * SQL NULL, or a non-finite value) — null NEVER fires and never re-arms.
 * TOKEN_PCT_MOVE matches on the ABSOLUTE 24h change, mirroring v1's
 * `Math.abs(pct24h) >= threshold`: a −40% dump is a 40% move.
 */
function metricOf(rule: AlertRule, listing: TokenListingRow | undefined): number | null {
  if (!listing) return null;
  const raw =
    rule.condition === CONDITION_TOKEN_PCT_MOVE ? listing.priceChange24h : listing.volume24hUsd;
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
  return rule.condition === CONDITION_TOKEN_PCT_MOVE ? Math.abs(raw) : raw;
}

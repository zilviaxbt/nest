import { clampUtf16 } from "../../notify/common";
import type {
  AlertChannel,
  AlertContact,
  AlertContactChannel,
  AlertContactLink,
  AlertContactSuspendReason,
  AlertExternalChannel,
  AlertLinkCode,
  AlertNotification,
  AlertOutboxItem,
  AlertOutboxKind,
  AlertOutboxStatus,
  AlertRule,
  AlertRulePatch,
  AlertRuleState,
  AlertTargetType,
  NewAlertNotification,
  NewAlertOutboxItem,
  NewAlertRule,
} from "../../types";
import type { PgDatabase, PgExecutor } from "../PgDatabase";

/**
 * Postgres repositories for the alerts subsystem (schema-alerts.sql): rules,
 * crossing state, inbox notifications (+ event-fire dedup), delivery
 * contacts, Telegram link codes and the external-delivery outbox. Same
 * conventions as PgExplorerRepositories — executor-injected classes, one
 * factory, snake_case rows mapped to camelCase domain types, unix-second
 * BIGINT timestamps.
 *
 * Correctness lives here, not in callers:
 *   - the per-owner rule cap is enforced INSIDE the create transaction;
 *   - a fire is ONE atomic transaction (dedup + cooldown/one-shot/fire-count
 *     + inbox insert) — a re-visited window can never double-fire;
 *   - cooldown_sec is clamped to the config floor (ALERTS_COOLDOWN_FLOOR_SEC)
 *     on every write path (create AND patch) — a rule below the floor cannot
 *     exist, however it was submitted;
 *   - one contact per (owner, channel): every contact write names
 *     ux_alert_contacts_owner_channel as its ON CONFLICT arbiter, and a link
 *     never silently replaces an existing destination unless asked to;
 *   - a link code is consumed at most once, and only before it expires, in the
 *     same transaction that writes the contact it links;
 *   - an outbox claim is FOR UPDATE SKIP LOCKED and leases the row, so two
 *     claimers never hold one send and a crash mid-send re-delivers.
 */

/** Runs `fn` in a transaction (a fresh client on the pool, or the current one if nested). */
type Batch = <T>(fn: (exec: PgExecutor) => Promise<T>) => Promise<T>;

/**
 * Advisory-lock namespace for per-owner rule-cap serialization. `FOR UPDATE`
 * cannot lock rows that don't exist yet, so two concurrent creates for an
 * owner with zero rows would both count 0 and both insert; a transaction-scoped
 * advisory lock on the owner key closes that race without a table lock.
 */
const OWNER_CAP_LOCK_NS = 0x4e_45_53_54; // "NEST"

/**
 * How long a claimed outbox row stays invisible to further claims. Sends time
 * out at 10s (NOTIFY_HTTP_TIMEOUT_MS), so a worker that settles each row right
 * after its one attempt stays well inside it — a row that must wait (rate
 * limit, backoff) is settled with markRetry, never held. A worker that dies
 * mid-send leaves the row to come due again when the lease runs out:
 * at-least-once, never lost.
 */
export const OUTBOX_CLAIM_LEASE_SEC = 60;

/**
 * last_delivered_at is written at most once per this many seconds per contact
 * (unless a fail streak needs resetting): a chatty rule must not turn every
 * send into a second UPDATE on alert_contacts.
 */
export const CONTACT_DELIVERED_GRANULARITY_SEC = 60;

/** Stored failure summaries are capped; callers pass redacted text only. */
const OUTBOX_ERROR_MAX = 500;

// --------------------------------- results ----------------------------------

/** Outcome of an atomic {@link IAlertNotificationRepository.fire}. */
export type AlertFireResult =
  | { fired: true; notificationId: number }
  /**
   * duplicate  — the (rule_id, tx_hash, log_index) event already fired once.
   * suppressed — the rule is disabled, already consumed (one-shot) or inside
   *              its cooldown window. A tx-backed event is still recorded in
   *              the dedup table: alerting is forward-only, so a suppressed
   *              event is missed, never retried into a late double-fire.
   */
  | { fired: false; reason: "duplicate" | "suppressed" };

/** Event identity for tx-backed fires; omit for stream/state fires (no dedup row). */
export interface AlertFireOptions {
  readonly txHash?: string;
  readonly logIndex?: number;
}

/** Outcome of {@link IAlertContactsRepository.upsertLinked}. */
export interface AlertContactLinkResult {
  /**
   * created  — the owner had no contact on this channel;
   * replaced — one existed and `replace` overwrote it wholesale;
   * conflict — one existed and `replace` was false: nothing was written (the
   *            route's 409 "already linked").
   */
  readonly outcome: "created" | "replaced" | "conflict";
  /** The row as stored now — the EXISTING row on conflict; undefined only if it vanished mid-call. */
  readonly contact: AlertContact | undefined;
}

/** Outcome of {@link IAlertLinkCodeRepository.consume}. */
export type AlertLinkConsumeResult =
  /** Consumed now; `link` is the contact write when one was asked for. */
  | { readonly ok: true; readonly owner: string; readonly link?: AlertContactLinkResult }
  /**
   * unknown — no such code for this channel;
   * used    — consumed before (a replayed update lands here);
   * expired — past its TTL, never consumed.
   */
  | { readonly ok: false; readonly reason: "unknown" | "used" | "expired"; readonly owner?: string };

// -------------------------------- interfaces --------------------------------

export interface IAlertRuleRepository {
  /**
   * Insert a rule unless the owner already has `cap` rules (any state — muting
   * a rule never mints capacity). Serialized per owner; returns null when full.
   * cooldownSec is clamped to the repository's configured floor.
   */
  createWithCap(rule: NewAlertRule, cap: number): Promise<AlertRule | null>;
  get(id: number): Promise<AlertRule | undefined>;
  listByOwner(owner: string): Promise<AlertRule[]>;
  countByOwner(owner: string): Promise<number>;
  /**
   * Owner-scoped partial update; returns the updated rule or null when absent.
   * cooldownSec is clamped to the repository's configured floor.
   */
  patch(id: number, owner: string, patch: AlertRulePatch): Promise<AlertRule | null>;
  /**
   * Owner-scoped delete (notifications/state/dedup rows cascade with the rule).
   * Deliberately carries NO `enabled` predicate: a SPENT one-shot rule is
   * disabled, and deleting it is exactly how its owner frees a slot against the
   * per-owner cap — a rule that cannot be deleted once fired would brick the
   * wallet at 30 fires.
   */
  delete(id: number, owner: string): Promise<boolean>;
  /** Enabled rules watching any of `targets` (lowercased) with any of `conditions`. */
  findEnabledByTargets(targets: string[], conditions: string[]): Promise<AlertRule[]>;
  /**
   * Enabled rules with any of `conditions`, whatever their target — the INVERSE
   * probe the snapshot watcher needs. Stream windows start from rows and ask
   * which rules watch those addresses; a snapshot pass has no rows, so it starts
   * from the rules and reads the metric table for their targets. Ordered by id
   * and capped at `limit` so one pass can never become an unbounded scan.
   */
  findEnabledByConditions(conditions: string[], limit: number): Promise<AlertRule[]>;
  /** Enabled GLOBAL rules with any of `conditions`. */
  findEnabledGlobal(conditions: string[]): Promise<AlertRule[]>;
}

export interface IAlertRuleStateRepository {
  get(ruleId: number): Promise<AlertRuleState | undefined>;
  upsert(state: AlertRuleState): Promise<void>;
}

export interface IAlertNotificationRepository {
  /**
   * Atomically fire `ruleId`: dedup the event (when tx-backed), enforce
   * enabled/cooldown, bump fire bookkeeping (one-shot rules disable
   * themselves), and insert the inbox row — all in ONE transaction.
   */
  fire(ruleId: number, notification: NewAlertNotification, opts?: AlertFireOptions): Promise<AlertFireResult>;
  /** Newest-first inbox page; pass the last row's id as `beforeId` to continue. */
  listByOwner(owner: string, limit: number, beforeId?: number): Promise<AlertNotification[]>;
  /** The rows with these ids that still exist (any owner) — the outbox worker's render read. No SQL for none. */
  getByIds(ids: readonly number[]): Promise<AlertNotification[]>;
  /** Mark the owner's listed notifications read; returns rows changed. */
  markRead(owner: string, ids: number[]): Promise<number>;
  /** Mark every unread notification of the owner read; returns rows changed. */
  markAllRead(owner: string): Promise<number>;
  unreadCount(owner: string): Promise<number>;
  /**
   * Owner-scoped delete of ONE inbox row. When the row belongs to a SPENT
   * one-shot rule (fired ⇒ self-disabled, and therefore invisible in the rules
   * table forever) the RULE is deleted instead and the notification goes with
   * it by cascade — that is what frees a slot against the per-owner cap.
   * `ruleDeleted` tells the caller which of the two happened.
   */
  deleteForOwner(owner: string, id: number): Promise<{ deleted: boolean; ruleDeleted: boolean }>;
  /**
   * Clear an owner's whole fired history: every inbox row, plus the spent
   * one-shot rules behind them (the bulk form of {@link deleteForOwner}).
   * Live rules — enabled, or recurring — are never touched.
   */
  clearForOwner(owner: string): Promise<{ notifications: number; rules: number }>;
  /** Delete up to `chunkSize` rows older than `cutoffTs`; returns rows deleted. */
  pruneByAgeChunk(cutoffTs: number, chunkSize: number): Promise<number>;
  /** Delete up to `chunkSize` rows beyond the newest `cap` per owner; returns rows deleted. */
  pruneByOwnerCapChunk(cap: number, chunkSize: number): Promise<number>;
  /** Delete up to `chunkSize` alert_fires_dedup rows created before `cutoffTs`. */
  pruneDedupByAgeChunk(cutoffTs: number, chunkSize: number): Promise<number>;
  /**
   * Delete up to `chunkSize` SPENT one-shot rules that have no notification left
   * — the cap-slot repair retention would otherwise leak.
   *
   * A fired one-shot disables itself and is invisible in the Active list; its
   * inbox row is the ONLY handle the owner has on it ({@link deleteForOwner}).
   * When retention prunes that row the rule becomes unreachable AND unkillable,
   * holding a slot under the 30-per-wallet cap forever. Global sweep: it is not
   * one owner's housekeeping but the pruner's own mess to clean.
   *
   * `last_fired_at IS NOT NULL` is load-bearing. `one_shot AND NOT enabled`
   * alone also matches a MUTED one-shot that has never fired — a live rule the
   * owner paused, sitting in the Active list — and deleting that would be data
   * loss. Spent is fired-then-disabled, which is exactly the UI's own
   * definition (lib/alerts/display.ts → `spent`).
   */
  pruneSpentOneShotRulesChunk(chunkSize: number): Promise<number>;
}

/**
 * Delivery contacts — at most one per (owner, channel). A contact is
 * DELIVERABLE when `verified AND enabled AND suspended_at IS NULL`; only
 * deliverable contacts come back from findActive / listActiveByOwners.
 * `destination` is the stored form (sealed for DISCORD — contactCrypto);
 * nothing here ever looks a row up by it.
 */
export interface IAlertContactsRepository {
  /** Every contact the owner holds, any state (the owner's own contacts page). */
  list(owner: string): Promise<AlertContact[]>;
  /** The owner's contact on `channel` if it is deliverable now. */
  findActive(owner: string, channel: AlertContactChannel): Promise<AlertContact | undefined>;
  /**
   * Deliverable contacts of many owners in ONE probe — the dispatcher's
   * per-pass lookup over the owners that fired. No SQL for an empty list.
   */
  listActiveByOwners(owners: readonly string[]): Promise<AlertContact[]>;
  /**
   * Write the owner's contact on `link.channel`. With `replace: false` an
   * existing contact wins (`conflict`, nothing written). With `replace: true`
   * it is overwritten wholesale: new destination and verification state,
   * enabled again, suspension cleared, fail streak and attempts reset.
   */
  upsertLinked(link: AlertContactLink, opts: { replace: boolean }): Promise<AlertContactLinkResult>;
  /** The owner's On/Off; never clears a suspension. Null when there is no such contact. */
  setEnabled(owner: string, channel: AlertContactChannel, enabled: boolean): Promise<AlertContact | null>;
  /**
   * Pause delivery and drop the contact's queued sends, in one transaction.
   * Keeps the first reason: false when already suspended (or absent).
   */
  suspend(
    owner: string,
    channel: AlertContactChannel,
    reason: AlertContactSuspendReason,
    now: number,
  ): Promise<boolean>;
  /**
   * {@link suspend} every not-yet-suspended contact whose plaintext
   * destination hashes to `destinationHash` (one Telegram chat may serve
   * several wallets). Returns the contacts it suspended.
   */
  suspendByDestination(
    destinationHash: string,
    reason: AlertContactSuspendReason,
    now: number,
  ): Promise<Array<{ owner: string; channel: AlertContactChannel }>>;
  /**
   * A send succeeded: reset the fail streak and stamp last_delivered_at.
   * Change-gated — no write while the streak is already 0 and the stamp is
   * younger than CONTACT_DELIVERED_GRANULARITY_SEC. Returns whether it wrote.
   */
  recordDelivered(owner: string, channel: AlertContactChannel, now: number): Promise<boolean>;
  /**
   * A send failed transiently: bump the streak, and on reaching
   * `suspendAfter` suspend as `unreachable` (dropping queued sends) in the
   * same transaction. Null when the contact is absent or already suspended.
   */
  bumpFailStreak(
    owner: string,
    channel: AlertContactChannel,
    now: number,
    suspendAfter: number,
  ): Promise<{ failStreak: number; suspended: boolean } | null>;
  /**
   * Remove the owner's contact on `channel`, strip that channel from the
   * owner's rules and drop its queued sends — one transaction, so no rule
   * ever names a channel with no destination behind it.
   */
  delete(owner: string, channel: AlertContactChannel): Promise<boolean>;
  /** Contacts per channel, any state — the ops health count. Never a destination. */
  countByChannel(): Promise<Partial<Record<AlertContactChannel, number>>>;
}

/** One-time Telegram deep-link codes (single use, TTL). */
export interface IAlertLinkCodeRepository {
  create(code: Omit<AlertLinkCode, "consumedAt">): Promise<AlertLinkCode>;
  /**
   * Consume `code` for `channel` if it is unconsumed and `now` is before its
   * expiry. With `link`, the owner's contact is written (replace: true — a
   * fresh link supersedes any prior destination) in the SAME transaction, so
   * a code is never spent without its contact or vice versa.
   */
  consume(
    code: string,
    channel: AlertExternalChannel,
    now: number,
    link?: Omit<AlertContactLink, "owner" | "channel">,
  ): Promise<AlertLinkConsumeResult>;
  /** Delete up to `chunkSize` codes that expired, or were consumed, before `cutoffTs`. */
  pruneExpiredChunk(cutoffTs: number, chunkSize: number): Promise<number>;
}

/** Durable outbox for the external channels. */
export interface IAlertOutboxRepository {
  /** Queue one send; returns its id. */
  enqueue(item: NewAlertOutboxItem): Promise<number>;
  /** Whether any queued row is due at `now` — the worker's idle probe (a read, never a lease). */
  hasDue(now: number): Promise<boolean>;
  /** Queued rows, due or not — the ops health count. */
  countQueued(): Promise<number>;
  /**
   * Claim up to `limit` due rows (queued, next_attempt_at <= now), oldest
   * first, FOR UPDATE SKIP LOCKED: a row another claimer holds is skipped, not
   * waited on. Each claimed row's attempts goes up by one and its
   * next_attempt_at moves to now + leaseSec, so it cannot be claimed again
   * until the caller settles it (markSent / markDropped / markRetry) or the
   * lease runs out. Returned in id order.
   */
  claimDue(limit: number, now: number, leaseSec?: number): Promise<AlertOutboxItem[]>;
  /** Settle as sent; `note` (e.g. a dry run) lands in last_error, else it is cleared. */
  markSent(id: number, note?: string | null): Promise<boolean>;
  markDropped(id: number, lastError: string): Promise<boolean>;
  /**
   * Put a claimed row back to come due at `nextAttemptAt`. `failed` counts it
   * against the row's retry budget (`failures`); a rate-limit or pacing wait
   * passes false.
   */
  markRetry(id: number, nextAttemptAt: number, lastError: string, failed?: boolean): Promise<boolean>;
  /** Drop every queued send of the owner on `channel`; returns rows dropped. */
  dropQueued(owner: string, channel: AlertContactChannel, lastError: string): Promise<number>;
  /** Delete up to `chunkSize` sent/dropped rows created before `cutoffTs`. */
  pruneFinishedChunk(cutoffTs: number, chunkSize: number): Promise<number>;
}

export interface IAlertsRepositories {
  readonly rules: IAlertRuleRepository;
  readonly ruleState: IAlertRuleStateRepository;
  readonly notifications: IAlertNotificationRepository;
  readonly contacts: IAlertContactsRepository;
  readonly linkCodes: IAlertLinkCodeRepository;
  readonly outbox: IAlertOutboxRepository;
}

// --------------------------------- mappers ----------------------------------

interface RuleRow {
  id: number;
  owner: string;
  target_type: string;
  target: string;
  condition: string;
  params: Record<string, unknown>;
  label: string | null;
  channels: string[];
  enabled: boolean;
  one_shot: boolean;
  cooldown_sec: number;
  created_at: number;
  updated_at: number;
  created_block: number;
  last_fired_at: number | null;
  fire_count: number;
}
function toRule(r: RuleRow): AlertRule {
  return {
    id: r.id,
    owner: r.owner,
    targetType: r.target_type as AlertTargetType,
    target: r.target,
    condition: r.condition,
    params: r.params ?? {},
    // `?? null` covers a row read before the column existed (older snapshot in
    // a test double) as well as SQL NULL.
    label: r.label ?? null,
    channels: (r.channels ?? []) as AlertChannel[],
    enabled: r.enabled,
    oneShot: r.one_shot,
    cooldownSec: r.cooldown_sec,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    createdBlock: r.created_block,
    lastFiredAt: r.last_fired_at,
    fireCount: r.fire_count,
  };
}

interface StateRow {
  rule_id: number;
  // pg returns NUMERIC as a string (exact decimal — no OID-20 shortcut).
  last_value: string | null;
  last_side: string | null;
  aux: Record<string, unknown> | null;
  updated_at: number;
}
function toState(r: StateRow): AlertRuleState {
  return {
    ruleId: r.rule_id,
    lastValue: r.last_value == null ? null : Number(r.last_value),
    lastSide: r.last_side,
    aux: r.aux,
    updatedAt: r.updated_at,
  };
}

interface NotificationRow {
  id: number;
  rule_id: number;
  owner: string;
  condition: string;
  fired_at: number;
  block_number: number;
  payload: Record<string, unknown>;
  read: boolean;
}
function toNotification(r: NotificationRow): AlertNotification {
  return {
    id: r.id,
    ruleId: r.rule_id,
    owner: r.owner,
    condition: r.condition,
    firedAt: r.fired_at,
    blockNumber: r.block_number,
    payload: r.payload ?? {},
    read: r.read,
  };
}

interface ContactRow {
  owner: string;
  channel: string;
  destination: string;
  destination_hash: string | null;
  verified: boolean;
  created_at: number;
  label: string | null;
  enabled: boolean;
  suspended_at: number | null;
  suspend_reason: string | null;
  last_delivered_at: number | null;
  fail_streak: number;
  verify_code_hash: string | null;
  verify_expires_at: number | null;
  verify_attempts: number;
  meta: Record<string, unknown> | null;
}

const SUSPEND_REASONS: ReadonlySet<string> = new Set<AlertContactSuspendReason>([
  "blocked",
  "revoked",
  "unreachable",
]);

function toContact(r: ContactRow): AlertContact {
  return {
    owner: r.owner,
    channel: r.channel as AlertContactChannel,
    destination: r.destination,
    destinationHash: r.destination_hash ?? null,
    verified: r.verified,
    createdAt: r.created_at,
    label: r.label ?? null,
    enabled: r.enabled ?? true,
    suspendedAt: r.suspended_at ?? null,
    // An unrecognised stored reason reads as null rather than as a guess; the
    // suspension itself still shows through suspendedAt.
    suspendReason:
      r.suspend_reason != null && SUSPEND_REASONS.has(r.suspend_reason)
        ? (r.suspend_reason as AlertContactSuspendReason)
        : null,
    lastDeliveredAt: r.last_delivered_at ?? null,
    failStreak: r.fail_streak ?? 0,
    verifyCodeHash: r.verify_code_hash ?? null,
    verifyExpiresAt: r.verify_expires_at ?? null,
    verifyAttempts: r.verify_attempts ?? 0,
    meta: r.meta ?? {},
  };
}

interface LinkCodeRow {
  code: string;
  owner: string;
  channel: string;
  created_at: number;
  expires_at: number;
  consumed_at: number | null;
}
function toLinkCode(r: LinkCodeRow): AlertLinkCode {
  return {
    code: r.code,
    owner: r.owner,
    channel: r.channel as AlertExternalChannel,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    consumedAt: r.consumed_at ?? null,
  };
}

interface OutboxRow {
  id: number;
  notification_id: number | null;
  owner: string;
  channel: string;
  kind: string;
  status: string;
  attempts: number;
  failures?: number;
  next_attempt_at: number;
  created_at: number;
  last_error: string | null;
}
function toOutboxItem(r: OutboxRow): AlertOutboxItem {
  return {
    id: r.id,
    notificationId: r.notification_id ?? null,
    owner: r.owner,
    channel: r.channel as AlertExternalChannel,
    kind: r.kind as AlertOutboxKind,
    status: r.status as AlertOutboxStatus,
    attempts: r.attempts,
    failures: r.failures ?? 0,
    nextAttemptAt: r.next_attempt_at,
    createdAt: r.created_at,
    lastError: r.last_error ?? null,
  };
}

function clampOutboxError(text: string): string {
  return clampUtf16(text, OUTBOX_ERROR_MAX);
}

// ------------------------------- repositories --------------------------------

class PgAlertRuleRepository implements IAlertRuleRepository {
  constructor(
    private readonly exec: PgExecutor,
    private readonly batch: Batch,
    /** Floor for cooldown_sec (config.alerts.cooldownFloorSec) — every write clamps to it. */
    private readonly cooldownFloorSec: number,
  ) {}

  public async createWithCap(rule: NewAlertRule, cap: number): Promise<AlertRule | null> {
    return this.batch(async (exec) => {
      // Serialize creates per owner (see OWNER_CAP_LOCK_NS), then count under
      // that lock — the cap check and the insert are one atomic unit. The BFF
      // pre-checks the cap for UX; this is the enforcement.
      await exec.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, $2))`, [
        rule.owner,
        OWNER_CAP_LOCK_NS,
      ]);
      const { rows: countRows } = await exec.query<{ c: number }>(
        `SELECT COUNT(*)::bigint AS c FROM alert_rules WHERE owner=$1`,
        [rule.owner],
      );
      if (Number(countRows[0]?.c ?? 0) >= cap) return null;
      const { rows } = await exec.query<RuleRow>(
        `INSERT INTO alert_rules
           (owner, target_type, target, condition, params, label, channels, enabled, one_shot,
            cooldown_sec, created_at, updated_at, created_block)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$11,$12)
         RETURNING *`,
        [
          rule.owner,
          rule.targetType,
          (rule.target ?? "").toLowerCase(),
          rule.condition,
          rule.params,
          // Display text only — stored as given (already scrubbed at the API
          // edge), NULL when the creator offered none.
          rule.label ?? null,
          rule.channels ?? ["INBOX"],
          rule.enabled ?? true,
          rule.oneShot ?? false,
          Math.max(this.cooldownFloorSec, rule.cooldownSec ?? 60),
          rule.createdAt,
          rule.createdBlock,
        ],
      );
      return toRule(rows[0]);
    });
  }

  public async get(id: number): Promise<AlertRule | undefined> {
    const { rows } = await this.exec.query<RuleRow>(`SELECT * FROM alert_rules WHERE id=$1`, [id]);
    return rows[0] ? toRule(rows[0]) : undefined;
  }

  public async listByOwner(owner: string): Promise<AlertRule[]> {
    // Bounded by the owner cap (~30), so no pagination; idx_alert_rules_owner_created.
    const { rows } = await this.exec.query<RuleRow>(
      `SELECT * FROM alert_rules WHERE owner=$1 ORDER BY created_at DESC, id DESC`,
      [owner],
    );
    return rows.map(toRule);
  }

  public async countByOwner(owner: string): Promise<number> {
    const { rows } = await this.exec.query<{ c: number }>(
      `SELECT COUNT(*)::bigint AS c FROM alert_rules WHERE owner=$1`,
      [owner],
    );
    return Number(rows[0]?.c ?? 0);
  }

  public async patch(id: number, owner: string, patch: AlertRulePatch): Promise<AlertRule | null> {
    const sets: string[] = [];
    const params: unknown[] = [id, owner, patch.updatedAt];
    const set = (column: string, value: unknown): void => {
      params.push(value);
      sets.push(`${column}=$${params.length}`);
    };
    if (patch.params !== undefined) set("params", patch.params);
    if (patch.channels !== undefined) set("channels", patch.channels);
    if (patch.enabled !== undefined) set("enabled", patch.enabled);
    if (patch.oneShot !== undefined) set("one_shot", patch.oneShot);
    if (patch.cooldownSec !== undefined) {
      set("cooldown_sec", Math.max(this.cooldownFloorSec, patch.cooldownSec));
    }
    const { rows } = await this.exec.query<RuleRow>(
      `UPDATE alert_rules SET updated_at=$3${sets.length ? ", " + sets.join(", ") : ""}
       WHERE id=$1 AND owner=$2
       RETURNING *`,
      params,
    );
    return rows[0] ? toRule(rows[0]) : null;
  }

  public async delete(id: number, owner: string): Promise<boolean> {
    const { rowCount } = await this.exec.query(`DELETE FROM alert_rules WHERE id=$1 AND owner=$2`, [
      id,
      owner,
    ]);
    return (rowCount ?? 0) > 0;
  }

  public async findEnabledByTargets(targets: string[], conditions: string[]): Promise<AlertRule[]> {
    if (!targets.length || !conditions.length) return [];
    // The evaluator's batched lookup: ONE ANY probe per condition family per
    // window (partial idx_alert_rules_target_condition), matched in memory —
    // never per-row SQL.
    const unique = [...new Set(targets.map((t) => t.toLowerCase()))];
    const { rows } = await this.exec.query<RuleRow>(
      `SELECT * FROM alert_rules WHERE enabled AND target = ANY($1) AND condition = ANY($2)`,
      [unique, conditions],
    );
    return rows.map(toRule);
  }

  public async findEnabledByConditions(conditions: string[], limit: number): Promise<AlertRule[]> {
    if (!conditions.length || limit <= 0) return [];
    // idx_alert_rules_condition (partial, enabled-only). ORDER BY id makes the
    // cap deterministic — the same rules are examined every pass rather than an
    // arbitrary slice rotating in and out of evaluation.
    const { rows } = await this.exec.query<RuleRow>(
      `SELECT * FROM alert_rules WHERE enabled AND condition = ANY($1) ORDER BY id ASC LIMIT $2`,
      [conditions, limit],
    );
    return rows.map(toRule);
  }

  public async findEnabledGlobal(conditions: string[]): Promise<AlertRule[]> {
    if (!conditions.length) return [];
    const { rows } = await this.exec.query<RuleRow>(
      `SELECT * FROM alert_rules WHERE enabled AND target_type='GLOBAL' AND condition = ANY($1)`,
      [conditions],
    );
    return rows.map(toRule);
  }
}

class PgAlertRuleStateRepository implements IAlertRuleStateRepository {
  constructor(private readonly exec: PgExecutor) {}

  public async get(ruleId: number): Promise<AlertRuleState | undefined> {
    const { rows } = await this.exec.query<StateRow>(
      `SELECT * FROM alert_rule_state WHERE rule_id=$1`,
      [ruleId],
    );
    return rows[0] ? toState(rows[0]) : undefined;
  }

  public async upsert(state: AlertRuleState): Promise<void> {
    await this.exec.query(
      `INSERT INTO alert_rule_state (rule_id, last_value, last_side, aux, updated_at)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT(rule_id) DO UPDATE SET
         last_value=excluded.last_value, last_side=excluded.last_side,
         aux=excluded.aux, updated_at=excluded.updated_at`,
      [state.ruleId, state.lastValue, state.lastSide, state.aux, state.updatedAt],
    );
  }
}

class PgAlertNotificationRepository implements IAlertNotificationRepository {
  constructor(private readonly exec: PgExecutor, private readonly batch: Batch) {}

  public async fire(
    ruleId: number,
    notification: NewAlertNotification,
    opts: AlertFireOptions = {},
  ): Promise<AlertFireResult> {
    return this.batch(async (exec) => {
      // 1. Event dedup (tx-backed fires only): the PK on
      //    (rule_id, tx_hash, log_index) + DO NOTHING means a re-visited window
      //    consumes the event exactly once, ever.
      if (opts.txHash !== undefined) {
        const { rows } = await exec.query<{ rule_id: number }>(
          `INSERT INTO alert_fires_dedup (rule_id, tx_hash, log_index)
           VALUES ($1,$2,$3)
           ON CONFLICT(rule_id, tx_hash, log_index) DO NOTHING
           RETURNING rule_id`,
          [ruleId, opts.txHash.toLowerCase(), opts.logIndex ?? 0],
        );
        if (!rows.length) return { fired: false, reason: "duplicate" };
      }
      // 2. Guarded bookkeeping: fires only while enabled and outside the
      //    cooldown window; one-shot rules disable themselves in the same
      //    statement. Zero rows updated ⇒ suppressed (the dedup row above still
      //    commits — forward-only alerting misses, it never late-fires).
      const { rowCount } = await exec.query(
        `UPDATE alert_rules SET
           last_fired_at=$2, updated_at=$2,
           fire_count=fire_count + 1,
           enabled=(NOT one_shot)
         WHERE id=$1 AND enabled
           AND (last_fired_at IS NULL OR last_fired_at + cooldown_sec <= $2)`,
        [ruleId, notification.firedAt],
      );
      if ((rowCount ?? 0) === 0) return { fired: false, reason: "suppressed" };
      // 3. The inbox row — v1's always-on delivery channel.
      const { rows } = await exec.query<{ id: number }>(
        `INSERT INTO alert_notifications (rule_id, owner, condition, fired_at, block_number, payload)
         VALUES ($1,$2,$3,$4,$5,$6)
         RETURNING id`,
        [
          ruleId,
          notification.owner,
          notification.condition,
          notification.firedAt,
          notification.blockNumber,
          notification.payload,
        ],
      );
      return { fired: true, notificationId: rows[0].id };
    });
  }

  public async listByOwner(owner: string, limit: number, beforeId?: number): Promise<AlertNotification[]> {
    // Cursor on id (BIGSERIAL is fire-ordered); idx_alert_notifications_owner_id.
    const { rows } =
      beforeId != null
        ? await this.exec.query<NotificationRow>(
            `SELECT * FROM alert_notifications WHERE owner=$1 AND id < $2 ORDER BY id DESC LIMIT $3`,
            [owner, beforeId, limit],
          )
        : await this.exec.query<NotificationRow>(
            `SELECT * FROM alert_notifications WHERE owner=$1 ORDER BY id DESC LIMIT $2`,
            [owner, limit],
          );
    return rows.map(toNotification);
  }

  public async getByIds(ids: readonly number[]): Promise<AlertNotification[]> {
    const unique = [...new Set(ids)];
    if (!unique.length) return [];
    // PK probe per id; the caller's batch is bounded by its claim size.
    const { rows } = await this.exec.query<NotificationRow>(
      `SELECT * FROM alert_notifications WHERE id = ANY($1)`,
      [unique],
    );
    return rows.map(toNotification);
  }

  public async markRead(owner: string, ids: number[]): Promise<number> {
    if (!ids.length) return 0;
    const { rowCount } = await this.exec.query(
      `UPDATE alert_notifications SET read=TRUE WHERE owner=$1 AND id = ANY($2) AND NOT read`,
      [owner, ids],
    );
    return rowCount ?? 0;
  }

  public async markAllRead(owner: string): Promise<number> {
    const { rowCount } = await this.exec.query(
      `UPDATE alert_notifications SET read=TRUE WHERE owner=$1 AND NOT read`,
      [owner],
    );
    return rowCount ?? 0;
  }

  public async unreadCount(owner: string): Promise<number> {
    // Partial idx_alert_notifications_owner_unread makes this an index-only probe.
    const { rows } = await this.exec.query<{ c: number }>(
      `SELECT COUNT(*)::bigint AS c FROM alert_notifications WHERE owner=$1 AND NOT read`,
      [owner],
    );
    return Number(rows[0]?.c ?? 0);
  }

  public async deleteForOwner(
    owner: string,
    id: number,
  ): Promise<{ deleted: boolean; ruleDeleted: boolean }> {
    return this.batch(async (exec) => {
      // A fired one-shot rule is disabled forever and has no row in the rules
      // table the owner can see — the inbox row IS the only handle on it. So
      // dismissing that row deletes the RULE (freeing a cap slot); the
      // notification, state and dedup rows follow by cascade. Owner-scoped on
      // BOTH tables: an id that is not this wallet's simply matches nothing.
      const spent = await exec.query<{ id: number }>(
        `DELETE FROM alert_rules
          WHERE owner=$1 AND one_shot AND NOT enabled
            AND id = (SELECT rule_id FROM alert_notifications WHERE id=$2 AND owner=$1)
          RETURNING id`,
        [owner, id],
      );
      if (spent.rows.length) return { deleted: true, ruleDeleted: true };
      // Otherwise the rule is still live (recurring, or a one-shot not yet
      // spent): only the inbox row goes, and the rule keeps watching.
      const { rowCount } = await exec.query(
        `DELETE FROM alert_notifications WHERE id=$1 AND owner=$2`,
        [id, owner],
      );
      return { deleted: (rowCount ?? 0) > 0, ruleDeleted: false };
    });
  }

  public async clearForOwner(owner: string): Promise<{ notifications: number; rules: number }> {
    return this.batch(async (exec) => {
      // Notifications first so the count is the owner's whole history; the
      // spent one-shot rules that follow would have cascaded these same rows
      // away and made the number a lie about what the owner just cleared.
      const cleared = await exec.query(`DELETE FROM alert_notifications WHERE owner=$1`, [owner]);
      // `last_fired_at IS NOT NULL` is load-bearing here for the same reason it
      // is in the pruner's sweep: `one_shot AND NOT enabled` ALSO matches a
      // one-shot the owner MUTED before it ever fired — a live rule sitting in
      // the Active list. Without this guard, "Clear history" silently destroys
      // it, which is data loss from a control that promises to clear HISTORY.
      const rules = await exec.query(
        `DELETE FROM alert_rules
          WHERE owner=$1 AND one_shot AND NOT enabled AND last_fired_at IS NOT NULL`,
        [owner],
      );
      return { notifications: cleared.rowCount ?? 0, rules: rules.rowCount ?? 0 };
    });
  }

  public async pruneByAgeChunk(cutoffTs: number, chunkSize: number): Promise<number> {
    // Postgres DELETE has no LIMIT — bound each pass via an id subquery
    // (idx_alert_notifications_fired_at) so the pruner drains a backlog in
    // small transactions, the SwapPruner pattern.
    const { rowCount } = await this.exec.query(
      `DELETE FROM alert_notifications WHERE id IN (
         SELECT id FROM alert_notifications WHERE fired_at < $1 LIMIT $2
       )`,
      [cutoffTs, chunkSize],
    );
    return rowCount ?? 0;
  }

  public async pruneByOwnerCapChunk(cap: number, chunkSize: number): Promise<number> {
    // Rows past the newest `cap` per owner, oldest first so repeated chunks
    // converge. The window scan is bounded by total inbox size, which the age
    // cap keeps small; this runs on the pruner's slow cadence, not the hot path.
    const { rowCount } = await this.exec.query(
      `DELETE FROM alert_notifications WHERE id IN (
         SELECT id FROM (
           SELECT id, ROW_NUMBER() OVER (PARTITION BY owner ORDER BY id DESC) AS rn
           FROM alert_notifications
         ) ranked WHERE rn > $1 ORDER BY id ASC LIMIT $2
       )`,
      [cap, chunkSize],
    );
    return rowCount ?? 0;
  }

  public async pruneDedupByAgeChunk(cutoffTs: number, chunkSize: number): Promise<number> {
    // Age retention for alert_fires_dedup, keyed on the row's own created_at
    // (schema default, idx_alert_fires_dedup_created) rather than a join on the
    // rule's last_fired_at: dedup rows are also written for SUPPRESSED events
    // (cooldown/one-shot), so rows can be YOUNGER than the rule's last fire —
    // a last_fired_at join could delete a fresh row and reopen a double-fire
    // window on crash replay. A per-row timestamp is unambiguous, and the
    // forward-only evaluator only ever re-visits the current in-flight window,
    // never anything near the retention horizon. Chunk bound via a keyed
    // subquery, the same shape as the prunes above.
    const { rowCount } = await this.exec.query(
      `DELETE FROM alert_fires_dedup WHERE (rule_id, tx_hash, log_index) IN (
         SELECT rule_id, tx_hash, log_index FROM alert_fires_dedup
         WHERE created_at < $1 LIMIT $2
       )`,
      [cutoffTs, chunkSize],
    );
    return rowCount ?? 0;
  }

  public async pruneSpentOneShotRulesChunk(chunkSize: number): Promise<number> {
    // The rule shape the prunes above strand: a one-shot that FIRED (so it
    // disabled itself and left the Active list) whose last inbox row retention
    // has since deleted. Nothing in the product can reach it again, and it goes
    // on holding a slot under the owner cap — see the interface note for why
    // `last_fired_at IS NOT NULL` may not be dropped from this predicate.
    //
    // Anti-join over two retention-bounded tables, chunk-bounded by an id
    // subquery like every prune here. idx_alert_notifications_rule_id serves
    // both the NOT EXISTS and the ON DELETE CASCADE check the delete fires per
    // row; without it each deleted rule would seq-scan the whole inbox.
    const { rowCount } = await this.exec.query(
      `DELETE FROM alert_rules WHERE id IN (
         SELECT r.id FROM alert_rules r
          WHERE r.one_shot AND NOT r.enabled AND r.last_fired_at IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM alert_notifications n WHERE n.rule_id = r.id)
          LIMIT $1
       )`,
      [chunkSize],
    );
    return rowCount ?? 0;
  }
}

/** The predicate every delivery read shares. */
const CONTACT_DELIVERABLE = `verified AND enabled AND suspended_at IS NULL`;

/**
 * Insert one contact, arbitrating on ux_alert_contacts_owner_channel. Shared by
 * upsertLinked and link-code consumption so both run the identical statement,
 * on whichever executor (pool or transaction) the caller holds.
 */
async function writeContact(
  exec: PgExecutor,
  link: AlertContactLink,
  replace: boolean,
): Promise<AlertContactLinkResult> {
  const params = [
    link.owner,
    link.channel,
    link.destination,
    link.destinationHash,
    link.verified,
    link.linkedAt,
    link.label,
    link.verifyCodeHash ?? null,
    link.verifyExpiresAt ?? null,
    link.meta ?? {},
  ];
  const insert = `INSERT INTO alert_contacts
       (owner, channel, destination, destination_hash, verified, created_at, label,
        enabled, suspended_at, suspend_reason, last_delivered_at, fail_streak,
        verify_code_hash, verify_expires_at, verify_attempts, meta)
     VALUES ($1,$2,$3,$4,$5,$6,$7,TRUE,NULL,NULL,NULL,0,$8,$9,0,$10)`;

  if (!replace) {
    const { rows } = await exec.query<ContactRow>(
      `${insert}
     ON CONFLICT (owner, channel) DO NOTHING
     RETURNING *`,
      params,
    );
    if (rows[0]) return { outcome: "created", contact: toContact(rows[0]) };
    const existing = await exec.query<ContactRow>(
      `SELECT * FROM alert_contacts WHERE owner=$1 AND channel=$2`,
      [link.owner, link.channel],
    );
    return { outcome: "conflict", contact: existing.rows[0] ? toContact(existing.rows[0]) : undefined };
  }

  // The row lock makes created-vs-replaced exact against a concurrent writer
  // of the same pair; the upsert itself is correct either way.
  const prior = await exec.query(
    `SELECT 1 FROM alert_contacts WHERE owner=$1 AND channel=$2 FOR UPDATE`,
    [link.owner, link.channel],
  );
  const { rows } = await exec.query<ContactRow>(
    `${insert}
     ON CONFLICT (owner, channel) DO UPDATE SET
       destination = excluded.destination,
       destination_hash = excluded.destination_hash,
       verified = excluded.verified,
       created_at = excluded.created_at,
       label = excluded.label,
       enabled = TRUE,
       suspended_at = NULL,
       suspend_reason = NULL,
       last_delivered_at = NULL,
       fail_streak = 0,
       verify_code_hash = excluded.verify_code_hash,
       verify_expires_at = excluded.verify_expires_at,
       verify_attempts = 0,
       meta = excluded.meta
     RETURNING *`,
    params,
  );
  return {
    outcome: prior.rows.length > 0 ? "replaced" : "created",
    contact: rows[0] ? toContact(rows[0]) : undefined,
  };
}

/** Drop an owner's queued sends on one channel (contact removed or suspended). */
async function dropQueuedSends(
  exec: PgExecutor,
  owner: string,
  channel: AlertContactChannel,
  lastError: string,
): Promise<number> {
  const { rowCount } = await exec.query(
    `UPDATE alert_outbox SET status='dropped', last_error=$3
      WHERE owner=$1 AND channel=$2 AND status='queued'`,
    [owner, channel, clampOutboxError(lastError)],
  );
  return rowCount ?? 0;
}

class PgAlertContactsRepository implements IAlertContactsRepository {
  constructor(private readonly exec: PgExecutor, private readonly batch: Batch) {}

  public async list(owner: string): Promise<AlertContact[]> {
    const { rows } = await this.exec.query<ContactRow>(
      `SELECT * FROM alert_contacts WHERE owner=$1 ORDER BY channel ASC`,
      [owner],
    );
    return rows.map(toContact);
  }

  public async findActive(owner: string, channel: AlertContactChannel): Promise<AlertContact | undefined> {
    const { rows } = await this.exec.query<ContactRow>(
      `SELECT * FROM alert_contacts WHERE owner=$1 AND channel=$2 AND ${CONTACT_DELIVERABLE}`,
      [owner, channel],
    );
    return rows[0] ? toContact(rows[0]) : undefined;
  }

  public async listActiveByOwners(owners: readonly string[]): Promise<AlertContact[]> {
    const unique = [...new Set(owners)];
    if (!unique.length) return [];
    // ux_alert_contacts_owner_channel has owner leading, so this is one index
    // probe per owner however many fired in the pass.
    const { rows } = await this.exec.query<ContactRow>(
      `SELECT * FROM alert_contacts WHERE owner = ANY($1) AND ${CONTACT_DELIVERABLE}`,
      [unique],
    );
    return rows.map(toContact);
  }

  public async upsertLinked(link: AlertContactLink, opts: { replace: boolean }): Promise<AlertContactLinkResult> {
    return opts.replace
      ? this.batch((exec) => writeContact(exec, link, true))
      : writeContact(this.exec, link, false);
  }

  public async setEnabled(
    owner: string,
    channel: AlertContactChannel,
    enabled: boolean,
  ): Promise<AlertContact | null> {
    const { rows } = await this.exec.query<ContactRow>(
      `UPDATE alert_contacts SET enabled=$3 WHERE owner=$1 AND channel=$2 RETURNING *`,
      [owner, channel, enabled],
    );
    return rows[0] ? toContact(rows[0]) : null;
  }

  public async suspend(
    owner: string,
    channel: AlertContactChannel,
    reason: AlertContactSuspendReason,
    now: number,
  ): Promise<boolean> {
    return this.batch(async (exec) => {
      const { rowCount } = await exec.query(
        `UPDATE alert_contacts SET suspended_at=$4, suspend_reason=$3
          WHERE owner=$1 AND channel=$2 AND suspended_at IS NULL`,
        [owner, channel, reason, now],
      );
      if ((rowCount ?? 0) === 0) return false;
      await dropQueuedSends(exec, owner, channel, `contact suspended: ${reason}`);
      return true;
    });
  }

  public async suspendByDestination(
    destinationHash: string,
    reason: AlertContactSuspendReason,
    now: number,
  ): Promise<Array<{ owner: string; channel: AlertContactChannel }>> {
    return this.batch(async (exec) => {
      // A rare event (a Telegram user blocking the bot) over a table bounded
      // by two rows per wallet: filtering it beats an index written on every
      // link.
      const { rows } = await exec.query<{ owner: string; channel: string }>(
        `UPDATE alert_contacts SET suspended_at=$3, suspend_reason=$2
          WHERE destination_hash=$1 AND suspended_at IS NULL
          RETURNING owner, channel`,
        [destinationHash, reason, now],
      );
      const hit = rows.map((r) => ({ owner: r.owner, channel: r.channel as AlertContactChannel }));
      for (const { owner, channel } of hit) {
        await dropQueuedSends(exec, owner, channel, `contact suspended: ${reason}`);
      }
      return hit;
    });
  }

  public async recordDelivered(owner: string, channel: AlertContactChannel, now: number): Promise<boolean> {
    const { rowCount } = await this.exec.query(
      `UPDATE alert_contacts SET last_delivered_at=$3, fail_streak=0
        WHERE owner=$1 AND channel=$2
          AND (fail_streak <> 0 OR last_delivered_at IS NULL OR last_delivered_at <= $4)`,
      [owner, channel, now, now - CONTACT_DELIVERED_GRANULARITY_SEC],
    );
    return (rowCount ?? 0) > 0;
  }

  public async bumpFailStreak(
    owner: string,
    channel: AlertContactChannel,
    now: number,
    suspendAfter: number,
  ): Promise<{ failStreak: number; suspended: boolean } | null> {
    const threshold = Math.max(1, Math.floor(suspendAfter));
    return this.batch(async (exec) => {
      // SET expressions read the OLD row, so `fail_streak + 1` is the new
      // streak in all three; the WHERE keeps a suspended contact untouched.
      const { rows } = await exec.query<{ fail_streak: number; suspended_at: number | null }>(
        `UPDATE alert_contacts SET
           fail_streak = fail_streak + 1,
           suspended_at = CASE WHEN fail_streak + 1 >= $4 THEN $3 ELSE suspended_at END,
           suspend_reason = CASE WHEN fail_streak + 1 >= $4 THEN 'unreachable' ELSE suspend_reason END
          WHERE owner=$1 AND channel=$2 AND suspended_at IS NULL
          RETURNING fail_streak, suspended_at`,
        [owner, channel, now, threshold],
      );
      const row = rows[0];
      if (!row) return null;
      const suspended = row.suspended_at !== null;
      if (suspended) await dropQueuedSends(exec, owner, channel, "contact suspended: unreachable");
      return { failStreak: row.fail_streak, suspended };
    });
  }

  public async delete(owner: string, channel: AlertContactChannel): Promise<boolean> {
    return this.batch(async (exec) => {
      const { rowCount } = await exec.query(
        `DELETE FROM alert_contacts WHERE owner=$1 AND channel=$2`,
        [owner, channel],
      );
      if ((rowCount ?? 0) === 0) return false;
      // Change-gated: only rules that actually name the channel are written.
      await exec.query(
        `UPDATE alert_rules SET channels = array_remove(channels, $2)
          WHERE owner=$1 AND $2 = ANY(channels)`,
        [owner, channel],
      );
      await dropQueuedSends(exec, owner, channel, "contact removed");
      return true;
    });
  }

  public async countByChannel(): Promise<Partial<Record<AlertContactChannel, number>>> {
    // At most one row per (owner, channel): the scan is bounded by wallets × 4.
    const { rows } = await this.exec.query<{ channel: string; c: number | string }>(
      `SELECT channel, COUNT(*)::bigint AS c FROM alert_contacts GROUP BY channel`,
    );
    const out: Partial<Record<AlertContactChannel, number>> = {};
    for (const row of rows) out[row.channel as AlertContactChannel] = Number(row.c);
    return out;
  }
}

class PgAlertLinkCodeRepository implements IAlertLinkCodeRepository {
  constructor(private readonly exec: PgExecutor, private readonly batch: Batch) {}

  public async create(code: Omit<AlertLinkCode, "consumedAt">): Promise<AlertLinkCode> {
    const { rows } = await this.exec.query<LinkCodeRow>(
      `INSERT INTO alert_link_codes (code, owner, channel, created_at, expires_at)
       VALUES ($1,$2,$3,$4,$5)
       RETURNING *`,
      [code.code, code.owner, code.channel, code.createdAt, code.expiresAt],
    );
    return toLinkCode(rows[0]);
  }

  public async consume(
    code: string,
    channel: AlertExternalChannel,
    now: number,
    link?: Omit<AlertContactLink, "owner" | "channel">,
  ): Promise<AlertLinkConsumeResult> {
    return this.batch(async (exec) => {
      // The guarded UPDATE is the single-use gate: of two concurrent consumes
      // the second blocks on the row, re-reads consumed_at, and matches nothing.
      const { rows } = await exec.query<{ owner: string }>(
        `UPDATE alert_link_codes SET consumed_at=$3
          WHERE code=$1 AND channel=$2 AND consumed_at IS NULL AND expires_at > $3
          RETURNING owner`,
        [code, channel, now],
      );
      const owner = rows[0]?.owner;
      if (owner === undefined) {
        const seen = await exec.query<{ owner: string; consumed_at: number | null }>(
          `SELECT owner, consumed_at FROM alert_link_codes WHERE code=$1 AND channel=$2`,
          [code, channel],
        );
        const row = seen.rows[0];
        if (!row) return { ok: false, reason: "unknown" };
        return { ok: false, reason: row.consumed_at !== null ? "used" : "expired", owner: row.owner };
      }
      if (!link) return { ok: true, owner };
      const written = await writeContact(exec, { ...link, owner, channel }, true);
      return { ok: true, owner, link: written };
    });
  }

  public async pruneExpiredChunk(cutoffTs: number, chunkSize: number): Promise<number> {
    // Consumed codes go on the same horizon as expired ones. The OR cannot use
    // idx_alert_link_codes_expires alone; the table holds minutes of codes per
    // wallet, so the scan stays small.
    const { rowCount } = await this.exec.query(
      `DELETE FROM alert_link_codes WHERE code IN (
         SELECT code FROM alert_link_codes
          WHERE expires_at < $1 OR consumed_at < $1
          LIMIT $2
       )`,
      [cutoffTs, chunkSize],
    );
    return rowCount ?? 0;
  }
}

class PgAlertOutboxRepository implements IAlertOutboxRepository {
  constructor(private readonly exec: PgExecutor) {}

  public async enqueue(item: NewAlertOutboxItem): Promise<number> {
    const { rows } = await this.exec.query<{ id: number }>(
      `INSERT INTO alert_outbox
         (notification_id, owner, channel, kind, status, attempts, next_attempt_at, created_at)
       VALUES ($1,$2,$3,$4,'queued',0,$5,$6)
       RETURNING id`,
      [item.notificationId ?? null, item.owner, item.channel, item.kind, item.nextAttemptAt ?? item.now, item.now],
    );
    return rows[0].id;
  }

  public async hasDue(now: number): Promise<boolean> {
    // One probe of the partial idx_alert_outbox_due; an idle outbox reads an empty index.
    const { rows } = await this.exec.query<{ due: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM alert_outbox WHERE status = 'queued' AND next_attempt_at <= $1
       ) AS due`,
      [now],
    );
    return rows[0]?.due === true;
  }

  public async countQueued(): Promise<number> {
    const { rows } = await this.exec.query<{ c: number | string }>(
      `SELECT COUNT(*)::bigint AS c FROM alert_outbox WHERE status = 'queued'`,
    );
    return Number(rows[0]?.c ?? 0);
  }

  public async claimDue(
    limit: number,
    now: number,
    leaseSec: number = OUTBOX_CLAIM_LEASE_SEC,
  ): Promise<AlertOutboxItem[]> {
    if (limit <= 0) return [];
    // ARRAY(subquery) is an uncorrelated InitPlan: evaluated exactly once, so
    // the LIMIT and the row locks apply to one set (an IN-subquery may be
    // re-scanned by a nested loop and lock past its LIMIT). One autocommit
    // statement: an idle poll is a single probe of the partial
    // idx_alert_outbox_due, and the lease outlives the row lock.
    const { rows } = await this.exec.query<OutboxRow>(
      `UPDATE alert_outbox
          SET attempts = attempts + 1, next_attempt_at = $3
        WHERE status = 'queued'
          AND id = ANY(ARRAY(
            SELECT id FROM alert_outbox
             WHERE status = 'queued' AND next_attempt_at <= $1
             ORDER BY next_attempt_at, id
             LIMIT $2
             FOR UPDATE SKIP LOCKED))
        RETURNING *`,
      [now, limit, now + Math.max(1, leaseSec)],
    );
    return rows.map(toOutboxItem).sort((a, b) => a.id - b.id);
  }

  public async markSent(id: number, note: string | null = null): Promise<boolean> {
    const { rowCount } = await this.exec.query(
      `UPDATE alert_outbox SET status='sent', last_error=$2 WHERE id=$1 AND status='queued'`,
      [id, note === null ? null : clampOutboxError(note)],
    );
    return (rowCount ?? 0) > 0;
  }

  public async markDropped(id: number, lastError: string): Promise<boolean> {
    const { rowCount } = await this.exec.query(
      `UPDATE alert_outbox SET status='dropped', last_error=$2 WHERE id=$1 AND status='queued'`,
      [id, clampOutboxError(lastError)],
    );
    return (rowCount ?? 0) > 0;
  }

  public async markRetry(
    id: number,
    nextAttemptAt: number,
    lastError: string,
    failed = false,
  ): Promise<boolean> {
    const { rowCount } = await this.exec.query(
      `UPDATE alert_outbox SET next_attempt_at=$2, last_error=$3, failures=failures + $4
        WHERE id=$1 AND status='queued'`,
      [id, nextAttemptAt, clampOutboxError(lastError), failed ? 1 : 0],
    );
    return (rowCount ?? 0) > 0;
  }

  public async dropQueued(owner: string, channel: AlertContactChannel, lastError: string): Promise<number> {
    return dropQueuedSends(this.exec, owner, channel, lastError);
  }

  public async pruneFinishedChunk(cutoffTs: number, chunkSize: number): Promise<number> {
    // Oldest first along the PK (ids are enqueue-ordered), chunk-bounded like
    // every prune here; queued rows are never pruned.
    const { rowCount } = await this.exec.query(
      `DELETE FROM alert_outbox WHERE id IN (
         SELECT id FROM alert_outbox
          WHERE status <> 'queued' AND created_at < $1
          ORDER BY id ASC LIMIT $2
       )`,
      [cutoffTs, chunkSize],
    );
    return rowCount ?? 0;
  }
}

/**
 * Postgres-backed implementation of {@link IAlertsRepositories}.
 * `cooldownFloorSec` (config.alerts.cooldownFloorSec) is enforced by the rule
 * repository on every cooldown_sec write.
 */
export function createPgAlertsRepositories(
  pg: PgDatabase,
  cooldownFloorSec: number,
): IAlertsRepositories {
  const batch: Batch = (fn) => pg.withTransaction((client) => fn(client));
  return {
    rules: new PgAlertRuleRepository(pg.exec, batch, cooldownFloorSec),
    ruleState: new PgAlertRuleStateRepository(pg.exec),
    notifications: new PgAlertNotificationRepository(pg.exec, batch),
    contacts: new PgAlertContactsRepository(pg.exec, batch),
    linkCodes: new PgAlertLinkCodeRepository(pg.exec, batch),
    outbox: new PgAlertOutboxRepository(pg.exec),
  };
}

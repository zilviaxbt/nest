import type {
  AlertChannel,
  AlertContact,
  AlertContactChannel,
  AlertNotification,
  AlertRule,
  AlertRulePatch,
  AlertRuleState,
  AlertTargetType,
  NewAlertNotification,
  NewAlertRule,
} from "../../types";
import type { PgDatabase, PgExecutor } from "../PgDatabase";

/**
 * Postgres repositories for the alerts subsystem (schema-alerts.sql): rules,
 * crossing state, inbox notifications (+ event-fire dedup) and delivery
 * contacts. Same conventions as PgExplorerRepositories — executor-injected
 * classes, one factory, snake_case rows mapped to camelCase domain types,
 * unix-second BIGINT timestamps.
 *
 * Correctness lives here, not in callers:
 *   - the per-owner rule cap is enforced INSIDE the create transaction;
 *   - a fire is ONE atomic transaction (dedup + cooldown/one-shot/fire-count
 *     + inbox insert) — a re-visited window can never double-fire;
 *   - cooldown_sec is clamped to the config floor (ALERTS_COOLDOWN_FLOOR_SEC)
 *     on every write path (create AND patch) — a rule below the floor cannot
 *     exist, however it was submitted.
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
  /** Owner-scoped delete (notifications/state/dedup rows cascade with the rule). */
  delete(id: number, owner: string): Promise<boolean>;
  /** Enabled rules watching any of `targets` (lowercased) with any of `conditions`. */
  findEnabledByTargets(targets: string[], conditions: string[]): Promise<AlertRule[]>;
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
  /** Mark the owner's listed notifications read; returns rows changed. */
  markRead(owner: string, ids: number[]): Promise<number>;
  /** Mark every unread notification of the owner read; returns rows changed. */
  markAllRead(owner: string): Promise<number>;
  unreadCount(owner: string): Promise<number>;
  /** Delete up to `chunkSize` rows older than `cutoffTs`; returns rows deleted. */
  pruneByAgeChunk(cutoffTs: number, chunkSize: number): Promise<number>;
  /** Delete up to `chunkSize` rows beyond the newest `cap` per owner; returns rows deleted. */
  pruneByOwnerCapChunk(cap: number, chunkSize: number): Promise<number>;
  /** Delete up to `chunkSize` alert_fires_dedup rows created before `cutoffTs`. */
  pruneDedupByAgeChunk(cutoffTs: number, chunkSize: number): Promise<number>;
}

export interface IAlertContactsRepository {
  list(owner: string): Promise<AlertContact[]>;
  upsert(contact: AlertContact): Promise<void>;
  delete(owner: string, channel: AlertContactChannel, destination: string): Promise<boolean>;
}

export interface IAlertsRepositories {
  readonly rules: IAlertRuleRepository;
  readonly ruleState: IAlertRuleStateRepository;
  readonly notifications: IAlertNotificationRepository;
  readonly contacts: IAlertContactsRepository;
}

// --------------------------------- mappers ----------------------------------

interface RuleRow {
  id: number;
  owner: string;
  target_type: string;
  target: string;
  condition: string;
  params: Record<string, unknown>;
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
  verified: boolean;
  created_at: number;
}
function toContact(r: ContactRow): AlertContact {
  return {
    owner: r.owner,
    channel: r.channel as AlertContactChannel,
    destination: r.destination,
    verified: r.verified,
    createdAt: r.created_at,
  };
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
           (owner, target_type, target, condition, params, channels, enabled, one_shot,
            cooldown_sec, created_at, updated_at, created_block)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$10,$11)
         RETURNING *`,
        [
          rule.owner,
          rule.targetType,
          (rule.target ?? "").toLowerCase(),
          rule.condition,
          rule.params,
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
}

class PgAlertContactsRepository implements IAlertContactsRepository {
  constructor(private readonly exec: PgExecutor) {}

  public async list(owner: string): Promise<AlertContact[]> {
    const { rows } = await this.exec.query<ContactRow>(
      `SELECT * FROM alert_contacts WHERE owner=$1 ORDER BY channel ASC, destination ASC`,
      [owner],
    );
    return rows.map(toContact);
  }

  public async upsert(contact: AlertContact): Promise<void> {
    // Re-adding an existing destination updates verification only; created_at
    // keeps the original row's value.
    await this.exec.query(
      `INSERT INTO alert_contacts (owner, channel, destination, verified, created_at)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT(owner, channel, destination) DO UPDATE SET verified=excluded.verified`,
      [contact.owner, contact.channel, contact.destination, contact.verified, contact.createdAt],
    );
  }

  public async delete(
    owner: string,
    channel: AlertContactChannel,
    destination: string,
  ): Promise<boolean> {
    const { rowCount } = await this.exec.query(
      `DELETE FROM alert_contacts WHERE owner=$1 AND channel=$2 AND destination=$3`,
      [owner, channel, destination],
    );
    return (rowCount ?? 0) > 0;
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
    contacts: new PgAlertContactsRepository(pg.exec),
  };
}

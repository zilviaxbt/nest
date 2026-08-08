-- =============================================================================
-- Nest ALERTS — PostgreSQL schema (backend-owned alerts subsystem)
--
-- Rules, per-rule crossing state, inbox notifications, event-fire dedup and
-- (future email/SMS) delivery contacts for the alerts evaluator. Lives in the
-- same `nest` database as the explorer tables; applied on boot by the explorer
-- role beside schema-explorer.sql (PgDatabase extraSchemaFiles). The api role
-- stays DDL-free. See docs/nest-alerts-architecture.md.
--
-- Conventions (matching schema-explorer.sql): idempotent CREATE ... IF NOT
-- EXISTS; timestamps are unix SECONDS in BIGINT; addresses/targets lowercased
-- except alert_rules.owner / alert_notifications.owner / alert_contacts.owner,
-- which hold the checksummed wallet exactly as the session layer presents it.
-- =============================================================================

-- One row per user-created alert rule. `target_type` is WALLET | TOKEN | PAIR |
-- GLOBAL (app-enforced enum); `target` is the lowercased address the rule
-- watches, or '' for GLOBAL rules. `channels` values are INBOX | EMAIL | SMS
-- (WEB_PUSH reserved, not implemented). The per-owner cap
-- (ALERTS_MAX_RULES_PER_OWNER, default 30) is enforced in the create
-- transaction, not by a constraint.
CREATE TABLE IF NOT EXISTS alert_rules (
  id             BIGSERIAL PRIMARY KEY,
  owner          TEXT NOT NULL,
  target_type    TEXT NOT NULL,
  target         TEXT NOT NULL DEFAULT '',
  condition      TEXT NOT NULL,
  params         JSONB NOT NULL DEFAULT '{}',
  -- Optional display name captured from the create picker ("CASHCAT / WETH").
  -- User-supplied text: scrubbed of control characters and length-capped by the
  -- API before it lands here. NULL means "no name was offered" — readers show
  -- the address, never a guess.
  label          TEXT,
  channels       TEXT[] NOT NULL DEFAULT '{INBOX}',
  enabled        BOOLEAN NOT NULL DEFAULT TRUE,
  one_shot       BOOLEAN NOT NULL DEFAULT FALSE,
  cooldown_sec   INTEGER NOT NULL DEFAULT 60,
  created_at     BIGINT NOT NULL DEFAULT 0,
  updated_at     BIGINT NOT NULL DEFAULT 0,
  -- Per-rule floor: the evaluator never fires on block < created_block.
  created_block  BIGINT NOT NULL DEFAULT 0,
  last_fired_at  BIGINT,
  fire_count     BIGINT NOT NULL DEFAULT 0
);
-- Idempotent upgrade for databases created before the display label landed
-- (pre-existing rows keep NULL and render by address, exactly as they do now).
ALTER TABLE alert_rules ADD COLUMN IF NOT EXISTS label TEXT;
-- The evaluator's batched lookup: ONE `target = ANY($1)` probe per condition
-- family per window, over enabled rules only (correctness core §4.8).
CREATE INDEX IF NOT EXISTS idx_alert_rules_target_condition
  ON alert_rules(target, condition) WHERE enabled;
CREATE INDEX IF NOT EXISTS idx_alert_rules_owner_created
  ON alert_rules(owner, created_at DESC);
-- The SNAPSHOT watcher's inverse probe: it has no rows to start from, so it
-- pulls every enabled rule of the snapshot conditions (TOKEN_PCT_MOVE /
-- TOKEN_VOLUME) and then reads token_listings for their targets. The
-- target-leading index above cannot serve a condition-only predicate.
CREATE INDEX IF NOT EXISTS idx_alert_rules_condition
  ON alert_rules(condition) WHERE enabled;

-- Crossing memory for transition conditions (TOKEN_PRICE_CROSS, …): compare
-- stored last_side to current, fire on change only. A CROSSING's first
-- observation arms silently (row insert) and never fires — a level already
-- passed is not a crossing. The LEVEL conditions (TOKEN_PCT_MOVE /
-- TOKEN_VOLUME) instead arm AND fire when the first observation already
-- satisfies them; the row is what stops them repeating. Cascades away with
-- its rule.
CREATE TABLE IF NOT EXISTS alert_rule_state (
  rule_id     BIGINT PRIMARY KEY REFERENCES alert_rules(id) ON DELETE CASCADE,
  last_value  NUMERIC,
  last_side   TEXT,
  aux         JSONB,
  updated_at  BIGINT NOT NULL DEFAULT 0
);

-- Inbox rows — the always-on delivery channel. Cascade-delete with the rule
-- (owner-accepted tradeoff: deleting a rule clears its history). Retention is
-- newest ALERTS_RETENTION_PER_OWNER per owner + ALERTS_RETENTION_DAYS age cap,
-- both applied by the pruner in chunked deletes.
CREATE TABLE IF NOT EXISTS alert_notifications (
  id            BIGSERIAL PRIMARY KEY,
  rule_id       BIGINT NOT NULL REFERENCES alert_rules(id) ON DELETE CASCADE,
  owner         TEXT NOT NULL,
  condition     TEXT NOT NULL,
  fired_at      BIGINT NOT NULL,
  block_number  BIGINT NOT NULL DEFAULT 0,
  payload       JSONB NOT NULL DEFAULT '{}',
  read          BOOLEAN NOT NULL DEFAULT FALSE
);
-- Inbox pagination: newest-first per owner, cursored on id (BIGSERIAL is
-- fire-ordered, so id DESC is stable where fired_at can tie).
CREATE INDEX IF NOT EXISTS idx_alert_notifications_owner_id
  ON alert_notifications(owner, id DESC);
-- Bell badge: unread count is a partial-index-only probe.
CREATE INDEX IF NOT EXISTS idx_alert_notifications_owner_unread
  ON alert_notifications(owner) WHERE NOT read;
-- Age-cap pruning walks oldest-first.
CREATE INDEX IF NOT EXISTS idx_alert_notifications_fired_at
  ON alert_notifications(fired_at);
-- The FK's own column. Two readers need it: the pruner's spent-one-shot sweep
-- (NOT EXISTS anti-join — a rule whose last inbox row aged out is unreachable
-- and must go, or it holds a cap slot forever), and the ON DELETE CASCADE check
-- Postgres runs per deleted rule, which without an index here is a full inbox
-- scan on every rule delete.
CREATE INDEX IF NOT EXISTS idx_alert_notifications_rule_id
  ON alert_notifications(rule_id);

-- Event-fire dedup: a re-visited window can never double-fire a tx-backed rule.
-- The fire transaction inserts here with ON CONFLICT DO NOTHING and skips the
-- notification when the row already exists. Cascades away with its rule.
-- `created_at` (unix seconds, column default — the fire insert never sets it)
-- exists purely for retention: the pruner drops rows older than
-- ALERTS_RETENTION_DAYS, which is safe because the forward-only evaluator only
-- ever re-visits the current in-flight window, never history that old.
CREATE TABLE IF NOT EXISTS alert_fires_dedup (
  rule_id    BIGINT NOT NULL REFERENCES alert_rules(id) ON DELETE CASCADE,
  tx_hash    TEXT NOT NULL,
  log_index  INTEGER NOT NULL,
  created_at BIGINT NOT NULL DEFAULT extract(epoch from now())::bigint,
  PRIMARY KEY (rule_id, tx_hash, log_index)
);
-- Idempotent upgrade for databases created before the retention column landed
-- (pre-existing rows stamp "now", i.e. they start a full retention window).
ALTER TABLE alert_fires_dedup
  ADD COLUMN IF NOT EXISTS created_at BIGINT NOT NULL DEFAULT extract(epoch from now())::bigint;
-- Dedup age pruning walks oldest-first (mirrors idx_alert_notifications_fired_at).
CREATE INDEX IF NOT EXISTS idx_alert_fires_dedup_created
  ON alert_fires_dedup(created_at);

-- Evaluator access paths on the SOURCE tables (schema-explorer.sql, applied
-- before this file by the same boot): the stream tail reads one bounded
-- block_number window per tick, and the existing per-address/per-token indexes
-- cannot serve a bare block-range scan. Kept here so the alerts subsystem owns
-- (and documents) its own footprint on the explorer tables.
CREATE INDEX IF NOT EXISTS idx_tt_block ON token_transfers(block_number);
CREATE INDEX IF NOT EXISTS idx_nt_block ON native_transfers(block_number);

-- Delivery contacts for the email/SMS channels. Schema lands in v1 so provider
-- wiring later is additive; no UI until a provider exists. `channel` is
-- EMAIL | SMS (app-enforced enum); `destination` is the address/number.
CREATE TABLE IF NOT EXISTS alert_contacts (
  owner        TEXT NOT NULL,
  channel      TEXT NOT NULL,
  destination  TEXT NOT NULL,
  verified     BOOLEAN NOT NULL DEFAULT FALSE,
  created_at   BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (owner, channel, destination)
);

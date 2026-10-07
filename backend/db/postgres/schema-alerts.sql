-- =============================================================================
-- Nest ALERTS — PostgreSQL schema (backend-owned alerts subsystem)
--
-- Rules, per-rule crossing state, inbox notifications, event-fire dedup,
-- delivery contacts, Telegram link codes and the external-delivery outbox for
-- the alerts evaluator. Lives in the same `nest` database as the explorer
-- tables; applied on boot by the explorer role beside schema-explorer.sql
-- (PgDatabase extraSchemaFiles). The api role stays DDL-free. See
-- docs/nest-alerts-architecture.md.
--
-- Conventions (matching schema-explorer.sql): idempotent CREATE ... IF NOT
-- EXISTS; timestamps are unix SECONDS in BIGINT; addresses/targets lowercased
-- except alert_rules.owner / alert_notifications.owner / alert_contacts.owner,
-- which hold the checksummed wallet exactly as the session layer presents it.
-- =============================================================================

-- One row per user-created alert rule. `target_type` is WALLET | TOKEN | PAIR |
-- GLOBAL (app-enforced enum); `target` is the lowercased address the rule
-- watches, or '' for GLOBAL rules. `channels` values are INBOX | EMAIL | SMS |
-- TELEGRAM | DISCORD (WEB_PUSH reserved, not implemented); v1 writes only
-- '{INBOX}' — external delivery is contact-driven (alert_contacts below), and
-- removing a contact strips its channel from here. The per-owner cap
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
-- block_number window per tick. Since Explorer Plan A this file declares no
-- index on the explorer history tables: token_transfers and native_transfers
-- are range-partitioned on block_number, every leaf's primary key leads with
-- block_number (it serves those window reads), and an index declared on a
-- partitioned parent would SHARE-lock every partition for the whole boot
-- apply. On a store created before Plan A, idx_tt_block and idx_nt_block stay
-- on the plain tables as they are (this file only stops asserting them) and
-- keep serving the stream there, and below the cutover bound once the table is
-- the legacy partition.

-- Delivery contacts: at most ONE destination per (owner, channel). `channel` is
-- EMAIL | SMS | TELEGRAM | DISCORD (app-enforced enum). `destination` holds the
-- plain chat id for TELEGRAM (an identifier, not a secret) and
-- 'enc:v1:<sealed>' for DISCORD (the webhook URL is a bearer secret, sealed by
-- backend/src/alerts/contactCrypto.ts under ALERTS_CONTACT_KEY). A sealed
-- value carries a random IV, so it is never a lookup key: lookups by
-- destination go through `destination_hash` (sha256 hex of the PLAINTEXT
-- destination), and identity is (owner, channel). The legacy PK still spans
-- `destination`; nothing reads through it.
--
-- A contact receives fires only while `verified AND enabled AND suspended_at
-- IS NULL`. `enabled` is the owner's On/Off (and Telegram /stop); a suspension
-- is set by delivery (blocked bot, dead webhook, `fail_streak` reaching
-- ALERTS_EXTERNAL_SUSPEND_AFTER_FAILS) and cleared only by re-linking.
-- `verify_*` hold the Discord channel-ownership code (hash only, 15-minute
-- TTL, attempt-capped). `meta` is display data from the platform (Discord
-- webhook/guild/channel ids and name; Telegram username) — never a secret.
CREATE TABLE IF NOT EXISTS alert_contacts (
  owner              TEXT NOT NULL,
  channel            TEXT NOT NULL,
  destination        TEXT NOT NULL,
  verified           BOOLEAN NOT NULL DEFAULT FALSE,
  created_at         BIGINT NOT NULL DEFAULT 0,
  label              TEXT,
  enabled            BOOLEAN NOT NULL DEFAULT TRUE,
  suspended_at       BIGINT,
  suspend_reason     TEXT,
  last_delivered_at  BIGINT,
  fail_streak        INTEGER NOT NULL DEFAULT 0,
  verify_code_hash   TEXT,
  verify_expires_at  BIGINT,
  verify_attempts    INTEGER NOT NULL DEFAULT 0,
  meta               JSONB NOT NULL DEFAULT '{}',
  destination_hash   TEXT,
  PRIMARY KEY (owner, channel, destination)
);
-- Idempotent upgrade for databases created with the five-column table. One
-- ALTER, so the lock is taken once; every default is a constant, so no rewrite.
ALTER TABLE alert_contacts
  ADD COLUMN IF NOT EXISTS label TEXT,
  ADD COLUMN IF NOT EXISTS enabled BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS suspended_at BIGINT,
  ADD COLUMN IF NOT EXISTS suspend_reason TEXT,
  ADD COLUMN IF NOT EXISTS last_delivered_at BIGINT,
  ADD COLUMN IF NOT EXISTS fail_streak INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS verify_code_hash TEXT,
  ADD COLUMN IF NOT EXISTS verify_expires_at BIGINT,
  ADD COLUMN IF NOT EXISTS verify_attempts INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS meta JSONB NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS destination_hash TEXT;
-- The table had no writer before this file grew the columns above, so any
-- (owner, channel) duplicate is test residue. Without this delete such a
-- duplicate would fail the unique index below, and with it the whole schema
-- apply (one implicit transaction), crash-looping the explorer role. Keeps the
-- newest row per pair; a no-op on an empty or already-unique table.
DELETE FROM alert_contacts a
  USING alert_contacts b
 WHERE a.owner = b.owner AND a.channel = b.channel
   AND (a.created_at, a.destination) < (b.created_at, b.destination);
-- One destination per channel per wallet (owner ruling U7). The repositories'
-- ON CONFLICT (owner, channel) needs exactly this index as its arbiter. Also
-- serves listActiveByOwners (`owner = ANY($1)`, owner leading).
CREATE UNIQUE INDEX IF NOT EXISTS ux_alert_contacts_owner_channel
  ON alert_contacts (owner, channel);

-- One-time Telegram deep-link codes (`t.me/<bot>?start=<code>`). `code` is 32
-- random bytes as base64url — 43 chars, inside Telegram's 64-char
-- [A-Za-z0-9_-] start-parameter rule. Single use (`consumed_at`), TTL
-- ALERTS_TELEGRAM_LINK_TTL_SEC; expired rows are pruned by
-- AlertNotificationPruner.
CREATE TABLE IF NOT EXISTS alert_link_codes (
  code         TEXT PRIMARY KEY,
  owner        TEXT NOT NULL,
  channel      TEXT NOT NULL,
  created_at   BIGINT NOT NULL,
  expires_at   BIGINT NOT NULL,
  consumed_at  BIGINT
);
-- The pruner's expiry walk.
CREATE INDEX IF NOT EXISTS idx_alert_link_codes_expires
  ON alert_link_codes (expires_at);

-- Durable outbox for the external channels. The fire path (and the api role,
-- for test/verify sends) only INSERTs here; the explorer role's worker claims
-- due rows with FOR UPDATE SKIP LOCKED and sends. A row survives a restart, so
-- a host power-cycle delays a message instead of dropping it. `kind` is
-- 'fire' | 'test' | 'verify'; `notification_id` is set for fires only (an
-- inbox row cascades its pending sends away when retention deletes it).
-- `status` is 'queued' | 'sent' | 'dropped'; `attempts` counts claims (a
-- rate-limit or pacing wait is a claim too); `failures` counts transient send
-- failures only and is the retry budget.
CREATE TABLE IF NOT EXISTS alert_outbox (
  id               BIGSERIAL PRIMARY KEY,
  notification_id  BIGINT REFERENCES alert_notifications(id) ON DELETE CASCADE,
  owner            TEXT NOT NULL,
  channel          TEXT NOT NULL,
  kind             TEXT NOT NULL,
  status           TEXT NOT NULL DEFAULT 'queued',
  attempts         INTEGER NOT NULL DEFAULT 0,
  failures         INTEGER NOT NULL DEFAULT 0,
  next_attempt_at  BIGINT NOT NULL,
  created_at       BIGINT NOT NULL,
  last_error       TEXT
);
-- For a database that created the table before `failures` existed.
ALTER TABLE alert_outbox ADD COLUMN IF NOT EXISTS failures INTEGER NOT NULL DEFAULT 0;
-- The worker's claim probe. Partial: sent/dropped rows (the bulk, until the
-- pruner drains them) never enter it, so an idle poll touches an empty index.
-- It also serves dropping one owner's queued sends on contact removal or
-- suspension: the queued set is small, so filtering it beats a third index
-- written on every enqueue.
CREATE INDEX IF NOT EXISTS idx_alert_outbox_due
  ON alert_outbox (status, next_attempt_at) WHERE status = 'queued';
-- The FK's own column: every inbox row the pruner deletes runs the ON DELETE
-- CASCADE probe here, which without an index is an outbox scan per row.
CREATE INDEX IF NOT EXISTS idx_alert_outbox_notification
  ON alert_outbox (notification_id) WHERE notification_id IS NOT NULL;

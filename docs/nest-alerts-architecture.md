# Nest Alerts — Architecture (adapted, source of truth)

Status: **Phase 0 complete** (2026-08-07). This document supersedes the external design doc
it was adapted from; where they disagree, THIS file and the repo win. Every deviation from
the external doc is logged in §10. Owner constraints are law: **30 active rules per user,
flat** (no free/premium split in v1), **email + SMS are the target channels** and must be
credential-drop-ins once a provider exists, **web push is deferred entirely**.

## 1. Shape

Backend-owned subsystem replacing the client-only Alerts Center v1 (localStorage +
AlertsEngine over the pools cache). Clean cut, no migration — v1 shipped days ago and is
not wallet-scoped; it is retired at UI cutover (§8).

```
indexed tables (swaps, swap_archive, token_transfers, native_transfers, logs,
contract_creations, token_balances, pairs, launches, entity_labels, pair_hourly)
        │  watermark tail (no RPC on the hot path)
        ▼
backend/src/alerts/  AlertsEvaluator (ILifecycle) → RuleMatcher → FirePipeline
        │                                             │
        │                              alert_notifications (inbox rows)
        │                                             │
        │                              ChannelDispatcher → InboxChannel (v1)
        │                                             └→ Email/Sms stubs (§6)
        ▼
backend Express /api/alerts/* (x-nest-api-token, mounted like explorerRoutes)
        ▼
Next BFF app/api/alerts/*  (requireWalletSession + enforceRateLimit + zod)
        ▼
browser: /notifications rebuilt, header bell, watch entry points
```

## 2. Placement (recon-resolved)

- DEX and explorer schemas live in the SAME Postgres database (`nest`), separate pools
  (Application.ts:166,191). One pool can therefore read both table families.
- **Evaluator runs in the `explorer` role** (NEST_ROLE=explorer | all): it owns most source
  tables, adds zero RPC. Config escape hatch `ALERTS_ENABLED` (boot-validated, default true
  only where explorer runs); a dedicated alerts role is a later split if load demands.
- Job contract: `ILifecycle` (backend/src/interfaces/ILifecycle.ts) — plain interface, no
  base class. Construct in Application's composition root, append to explorerStartables.
  `start()` must return fast (schedule, don't work); staggered first run; unref'd timers;
  `stop()` flips a running flag + clears timers (GapReplayer/AddressBackfiller pattern).
- **Watermarks: Postgres explorer meta** (`meta` table, PgExplorerMeta, async), keys
  `alerts:swaps_block`, `alerts:transfers_block`, `alerts:native_block`, `alerts:logs_block`,
  `alerts:deploys_block`. NOT the SQLite MetaRepository (that is the DEX role's; sync).
- DDL: new `backend/db/postgres/schema-alerts.sql` (idempotent style of schema-explorer.sql),
  applied on boot by the explorer role beside schema-explorer.sql. Never touch schema.sql —
  it is a stale unwired snapshot (its own header says so).
- Timestamps: **unix seconds, BIGINT** — repo-wide convention, confirmed.

## 3. Schema (deltas from the external doc in §10)

Tables per the external doc §2 with these changes:
- `alert_rules.channels TEXT[] DEFAULT '{INBOX}'` — enum INBOX | EMAIL | SMS (WEB_PUSH
  reserved, not implemented). `owner` = checksummed wallet.
- Cap: **30 active rules per owner** — enforced in the create transaction backend-side
  (`SELECT count(*) ... FOR UPDATE` guard) AND pre-checked at the BFF. Config knob
  `ALERTS_MAX_RULES_PER_OWNER` default 30.
- `alert_notifications`: cascade-delete with the rule (owner call: accepted). Retention via
  `AlertNotificationPruner` (SwapPruner pattern: interval + chunked deletes): newest 500 per
  owner + 30d age cap, both config knobs.
- Event-fire dedup: UNIQUE index on `(rule_id, tx_hash, log_index)` in a side table
  `alert_fires_dedup` (or directly on notifications where tx-backed) with
  `ON CONFLICT DO NOTHING` — a re-visited window can never double-fire.
- `alert_rule_state` (rule_id PK, last_value NUMERIC, last_side TEXT, aux JSONB) — crossing
  memory. First observation arms silently, never fires.
- NEW (not in external doc): `alert_contacts` (owner, channel EMAIL|SMS, destination TEXT,
  verified BOOLEAN DEFAULT FALSE, created_at) — schema lands in v1 so provider wiring later
  is additive; no UI until a provider exists ("every control is real or absent").
- No push-subscription table in v1 (web push deferred).

## 4. Correctness core (all vitest-covered before UI work)

1. **Forward-only.** Each stream watermark initializes at the CURRENT live watermark on
   first boot (never backfill floor). Advance `to = min(source live watermark, head)` —
   never `max(block)` from the table: **AddressBackfiller writes sparse historical AND
   ahead-of-watermark blocks** (CoreIndexer.ingestBlock is idempotent and does not move the
   watermark), so table-max lies in both directions. Confirmed in recon; this is the
   sharpest trap in the whole build.
2. **Late rows are missed, not double-fired.** GapReplayer lands rows BEHIND the live
   watermark (gap recorded before watermark advances — LogPoller.ts:156-176); the evaluator
   never revisits passed ranges, so replayed rows silently don't fire. Documented tradeoff:
   alerting is forward-looking, the inbox is not an audit log.
3. **Per-rule floor.** Never fire on `block < rule.created_block`.
4. **Confirmations.** Evaluate only ≤ `head − config.indexer.confirmations` (env
   CONFIRMATIONS, default 2). Fires are never retracted; that is the reorg policy.
5. **Crossings are transitions.** Compare stored `last_side` to current; fire on change
   only; NULL/missing metric keeps prior state. Crossing conditions evaluate ON THE SWAP
   STREAM (each new swap carries price_usd), not snapshot diffs — token_listings has no
   price/mcap column (recon), and stream-driven crossing is tighter anyway. Mcap =
   price × tokens.total_supply (SupplyBackfiller feeds it) where needed.
   Known edge — multi-pool interleaving: a token priced by several pools feeds ONE merged
   swap stream, so when two pools sit on opposite sides of the threshold, interleaved
   swaps can ping-pong the side and each transition legitimately fires. Accepted v1
   behavior (no per-pool crossing state); the cooldown floor
   (`ALERTS_COOLDOWN_FLOOR_SEC`) bounds the fire rate it can produce.
6. **Cooldown** (`cooldown_sec`, default 60, floor config-driven) + **one-shot** rules
   disable themselves inside the fire transaction.
7. **Owner rate cap.** Max fires per owner per minute (config; overflow drops with a
   counter in the payload of the last kept row — documented, not silent).
8. **Batching.** Per window: collect distinct addresses from rows, ONE
   `WHERE target = ANY($1)` lookup per condition family (partial index
   `ON alert_rules (target, condition) WHERE enabled`), match in memory. Never per-row SQL.

## 5. Conditions

v1 vertical slice, in build order:
1. `WALLET_ANY_TX` (event; token_transfers + native_transfers + swaps by owner address)
2. `TOKEN_WHALE_TRADE` (event; swaps stream, params {minUsd, side}; UI presets read
   lib/trade-display.ts tiers — extract named threshold exports rather than copying)
3. `TOKEN_PRICE_CROSS` (transition; swap-stream price_usd vs threshold — replaces external
   doc's TOKEN_MCAP_CROSS as the first state condition; mcap variant follows)

The external doc's full catalog (§3 there) is the reserved roadmap — one params zod schema
per condition in `lib/alerts-shared/` (imported by BFF; backend re-validates — mirror how
swap/ shares types, else duplicate with a parity test).

## 6. Delivery — the part built for the owner's future providers

`NotificationChannel` interface: `deliver(notification, rule, contact?) → DeliveryResult`.
- `InboxChannel` — the insert itself; always on; v1's only live channel.
- `EmailChannel` / `SmsChannel` — real classes, config-gated stubs: env
  `ALERTS_EMAIL_ENABLED=false`, `ALERTS_EMAIL_PROVIDER_URL/KEY` (ditto SMS) validated at
  boot; absent ⇒ channel reports `disabled` and the dispatcher skips it WITHOUT error
  (the no-treasury⇒NO_FEE refuse-to-guess pattern). When the owner has a provider:
  set env + implement one `send()` body (~50 lines) + surface contact UI. Nothing else moves.
- Dispatcher drains channels after the inbox insert commits; per-channel status column can
  wait until a second channel is real (avoid speculative machinery).
- No channel picker in the v1 UI — inbox is implicit. UI copy may say "email & SMS coming".

## 7. API

Backend (mounted like createExplorerRouter, behind x-nest-api-token; NOTE the gate is OPEN
when API_AUTH_TOKEN unset — routes must still treat `owner` as data, never as proof of identity):
`POST/GET/PATCH/DELETE /api/alerts/rules`, `GET /api/alerts/inbox?owner&cursor`,
`POST /api/alerts/inbox/read`, `GET /api/alerts/health` (watermarks + lag for ops).

BFF (`app/api/alerts/*`): zod → `enforceRateLimit` (mutations: per-address second limiter,
`fail-closed`, profile-write idiom) → `requireWalletSession(request)` → owner MUST equal
session.address (403) → backend call via `fetchUpstream` + `nestApiHeaders()` → no-store.
Reads are owner-only too (unlike public profile reads). Session rides the `x-nest-session`
header (localStorage token, chat/social mechanism) — so alerts UI is client-fetched; no RSC
auth. Rule caps re-checked backend-side; the client is never believed.

## 8. Frontend

- `/notifications` rebuilt: Inbox tab (cursor-paginated, mark-read, deep links) +
  My Alerts tab (rules table: enable/mute, delete, fire count, last fired). Grammar per
  docs/AURORA.md (outline buttons, mono numerics, em-dash loading, two-stage destructive).
- Bell: unread count via a shared-cache singleton poll (useLiveTrades pattern, ~20s),
  session-authed; logged-out shows the bell linking to the page's connect state.
- Create flow: RuleCreateModal with target picker (token/pair/wallet search reusing
  existing search), condition, params, honest preview line. Entry points prefill it:
  pair masthead (exists today as ?create=), explorer AddressHero, Maps node inspector.
- Retire: lib/alerts/*, components/alerts/AlertsEngine.tsx, old AlertsCenterClient.
  Blast radius is exactly 3 importers (AppShell, Header, notifications page) — recon.
- The unshipped Aurora P1 "watched-wallet activity" promise is fulfilled by WALLET_ANY_TX.

## 9. Ops

- Evaluator writes heartbeat + per-stream lag into explorer meta (`alerts:lag_*`,
  `alerts:heartbeat`); the War Room (indexer process, same Postgres) reads those keys for a
  new `alerts` node — statuses ok/warn/alert mirroring LAG_WARN_BLOCKS=100 /
  LAG_ALERT_BLOCKS=5000. War Room additions touch the hand-synced lists in warroom.ts AND
  warroomPage.ts data-edge attrs (recon warning).
- Kill switches: `ALERTS_ENABLED`, per-channel flags. All knobs (cooldown floor, caps,
  retention, batch size, cadence) via parseInteger/parseBoolean in env.ts loadConfig().

## 10. Deviations from the external design doc

1. AddressBackfiller CAN write ahead of the live watermark → evaluator clamps to meta
   watermark, never table-max (external doc assumed behind-only; its fallback clause adopted).
2. token_listings has no price/mcap column → crossings ride the swap stream; TOKEN_MCAP_CROSS
   demoted from v1 slice in favor of TOKEN_PRICE_CROSS; mcap needs tokens.total_supply.
3. Watermarks in Postgres explorer meta, not a new mechanism and not SQLite (external doc
   left this open; DEX meta is deliberately SQLite and stays untouched).
4. 30 rules/owner flat (owner override) — external free/premium split (5 free + $NEST
   premium) is OUT of v1; premium-check endpoint exists if ever wanted.
5. Web push dropped from v1 entirely (owner priority is email/SMS); no VAPID, no service
   worker, no subscriptions table; channels enum reserves the value.
6. NEW alert_contacts table so email/SMS are additive later (external doc had none).
7. Sessions are header-token (x-nest-session), not cookies — external doc's "session auth"
   adapted to requireWalletSession + explicit owner equality per route.
8. Digest folding deferred with push; inbox rows are always individual.
9. `GET /api/alerts/preview` (would-have-fired) deferred past v1 slice.
10. Timestamp convention resolved: unix seconds BIGINT everywhere.
11. Rule cap semantics: `ALERTS_MAX_RULES_PER_OWNER` counts ALL of an owner's rules —
    muted/disabled included. Muting never mints capacity (the create transaction's
    COUNT(*) carries no `enabled` filter); freeing a slot means deleting a rule.

## 11. Build order

1. ✅ Phase 0 recon (this doc).
2. Schema + repositories + watermark plumbing (+ config, kill switch, meta keys).
3. AlertsEvaluator with WALLET_ANY_TX + TOKEN_WHALE_TRADE end-to-end into inbox rows —
   verified via SQL + lag numbers, NO UI. This is where evaluator throughput meets the
   ~864k blocks/day reality.
4. TOKEN_PRICE_CROSS (transition machinery + alert_rule_state).
5. Backend router + BFF routes + caps.
6. /notifications rebuild + bell + entry points; retire client v1.
7. Email/SMS channel stubs + alert_contacts (schema in step 2, classes here).
8. Remaining conditions incrementally, each with tests: matching lookup, transitions,
   cooldown/dedup, backfill exclusion, per-rule floor.

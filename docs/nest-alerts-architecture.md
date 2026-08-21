# Nest Alerts — Architecture (adapted, source of truth)

Status: **Phase 0 complete** (2026-08-07). This document supersedes the external design doc
it was adapted from; where they disagree, THIS file and the repo win. Every deviation from
the external doc is logged in §10. Owner constraints are law: **30 active rules per user,
flat** (no free/premium split in v1), **email + SMS are the target channels** and must be
credential-drop-ins once a provider exists, **web push is deferred entirely**.

## 1. Shape

Backend-owned subsystem replacing the client-only alert ENGINE of Alerts Center v1
(localStorage + AlertsEngine over the pools cache). Clean cut, no migration — v1's book
shipped days ago and is not wallet-scoped; the store and the engine are retired at UI
cutover and the orphaned key purged. **v1's Center itself stays**: its screenshot is the
UI spec, and the server engine goes in behind it (§8).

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
browser: /notifications (v1 Center, server-backed), header bell, watch entry points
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
  owner + 30d age cap, both config knobs. The same pruner then sweeps the rules those deletes
  strand — `one_shot AND NOT enabled AND last_fired_at IS NOT NULL` with no notification left.
  A spent one-shot is reachable ONLY through its inbox row (§7), so once retention takes that
  row the rule is undeletable by anyone while still holding a slot under the 30-rule cap.
  `last_fired_at IS NOT NULL` is what keeps a MUTED, never-fired one-shot — a live rule the
  owner paused — out of the sweep.
- Event-fire dedup: UNIQUE index on `(rule_id, tx_hash, log_index)` in a side table
  `alert_fires_dedup` (or directly on notifications where tx-backed) with
  `ON CONFLICT DO NOTHING` — a re-visited window can never double-fire.
- `alert_rule_state` (rule_id PK, last_value NUMERIC, last_side TEXT, aux JSONB) — crossing
  memory. A CROSSING's first observation arms silently, never fires; a LEVEL condition's
  first observation fires when it already satisfies the threshold (§5, arm-and-fire).
- `alert_rules.label TEXT` (nullable) — the display name the create picker showed
  ("CASHCAT / WETH"), so a rule reads as itself on another device and after the browser's
  pools cache rotates. User-supplied text: scrubbed of control/bidi characters and capped at
  64 chars at the API edge (shared `scrubAlertLabel`, mirrored backend-side); NULL means the
  reader falls back to the address. Copied into each fire's payload as `payload.label` — the
  inbox is served without a rule join, and a spent one-shot rule can be deleted out from
  under its own history.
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
4. `TOKEN_PCT_MOVE` (SNAPSHOT level, params `{percent}`; fires when |24h change %| ≥ percent)
5. `TOKEN_VOLUME` (SNAPSHOT level, params `{minUsd}`; fires when 24h volume USD ≥ minUsd)

4–5 are the Alerts Center's other two condition types ("24h move", "Volume"), server-side.
Their metrics are ROLLUP columns (`token_listings.price_change_24h` / `.volume_24h_usd`),
not stream events, so they run in `SnapshotWatcher` — its own pass, its own cadence
(`ALERTS_SNAPSHOT_POLL_MS`, default 30s ≈ TOKEN_LISTING_REFRESH_MS), its own try/catch, and
it never reads or writes a stream watermark. `token_listings.address` IS the token address,
which is exactly what a TOKEN rule's `target` holds — the UI's picker supplies it unchanged.
Level semantics with RE-ARM (§4.5 applied to a non-crossing metric): every ENTRY into
satisfied fires, satisfied→satisfied never re-fires, and the rule only re-arms when the
metric drops back out (leaving the satisfied state is not itself an alert). Missing row /
NULL metric keeps the prior state — a delisted token must not re-arm a rule and hand its
owner a duplicate on return.

**A satisfied FIRST observation fires (arm-and-fire).** This is the default case, not an
edge: the user is looking at a token showing "$1.2M vol" when they ask for "volume over
$50k", and v1 answered on the next payload. Arming silently there would make the feature
read as broken — and for a 24h rollup the metric might not fall out and return for days, or
ever. The stored side still does its whole job: it is what makes satisfied→satisfied silent.
**TOKEN_PRICE_CROSS is deliberately the opposite** — its first observation arms silently,
because a level already passed is not a crossing; the price must genuinely cross before the
rule speaks. A level asks "is it big", a crossing asks "did it move".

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

Fired history is deletable, and deleting it deletes the SPENT ONE-SHOT RULE behind it:
`DELETE /api/alerts/inbox/:id?owner` → `{deleted, ruleDeleted}` (per row) and
`POST /api/alerts/inbox/clear {owner}` → `{deletedNotifications, deletedRules}` (bulk).
Without that, a fired one-shot sits disabled and invisible forever while still counting
against the 30-rule cap (§10.11) — 30 fires and the wallet can create nothing. `DELETE
/api/alerts/rules/:id` likewise carries no `enabled` filter, so a spent rule is deletable
from the rules table too. Live rules — enabled, or recurring — are never touched by either
inbox path.

BFF (`app/api/alerts/*`): zod → `enforceRateLimit` (mutations: per-address second limiter,
`fail-closed`, profile-write idiom) → `requireWalletSession(request)` → owner MUST equal
session.address (403) → backend call via `fetchUpstream` + `nestApiHeaders()` → no-store.
Reads are owner-only too (unlike public profile reads). Session rides the `x-nest-session`
header (localStorage token, chat/social mechanism) — so alerts UI is client-fetched; no RSC
auth. Rule caps re-checked backend-side; the client is never believed.

## 8. Frontend — as SHIPPED

The tabbed Inbox / My Alerts rebuild and the RuleCreateModal below were **rejected by the
owner**: the v1 Alerts Center's screenshot is the UI spec, and the server engine went in
BEHIND it. What ships is v1's layout, unchanged in rhythm, reading server rows.

- `/notifications` keeps the v1 two-column Center — left, the create form (pair picker over
  the shared pools cache → Condition → Price level → a compact one-row Repeat toggle →
  Create alert); right, the book: **Active** (the wallet's rules, mute/delete per row, each
  with its live "now …" reading) and **Fired** (the server inbox; opening the page marks it
  read, which zeroes the bell). No tabs, no modal.
- **Identity is asked LATE.** The picker and the form render for everyone; the wallet
  connect and the single off-chain signature happen inside the Create click that needs
  them. There is no gate, no redirect, and no session read that decides what renders.
- **Absent data is `EM_DASH`, never 0**, and every control is real: the counts read `—`
  without a session rather than `0`, and a failed load renders its own error state with a
  retry — never the empty-nest bowl, which is a CLAIM that the wallet has no alerts. This
  also governs the one-frame case: the stored session can only be read in an effect, so the
  "connect, then sign" copy waits on a `sessionChecked` flag rather than telling a returning
  wallet it has no session for a paint.
- **The counts say what they measure.** Active's chip is the SERVER's `count/cap` from
  `GET /api/alerts/rules` — every rule the wallet holds, spent one-shots and muted rules
  included — because that is the number the 409 refusal is about; the LIST stays filtered, so
  it and the chip legitimately differ. Fired's chip is one inbox page: it takes a `+` when
  the response carries a `nextCursor`, never passing a page size off as a total.
- **Deleting a fired row is a server delete** (§7), because a spent one-shot still holds a
  cap slot: the row's trash and the two-stage armed "Clear history" call
  `DELETE /api/alerts/inbox/:id` and `POST /api/alerts/inbox/clear`, and refetch the rules
  list whenever the answer says a rule went with it. There is no client-side hide.
- **Names come from the server.** The create call sends the picker's display name as
  `label`; rows read `rule.label` → the browser's pools cache → a shortened address. A
  fired row reads its own `payload.label` copy, since the inbox carries no rule join and
  the rule may already be deleted.
- **Live delivery**: the bell's singleton poll (~20s, session-authed, shared cache) is also
  the fire signal — a RISE in the unread count toasts the new rows in v1's toast shape and
  refreshes the Center if it is open. The first count read for a wallet is a baseline, never
  an event, so a page load never toasts history. A pair outside the cached top-100 feed
  shows a "no live price" chip: it means this browser cannot price the row, NOT that
  evaluation paused — the server evaluates regardless of any browser's cache.
- Retired: the client engine and its store (`lib/alerts/store.ts`, `lib/alerts/evaluate.ts`,
  `components/alerts/AlertsEngine.tsx`); what survives under `lib/alerts/` is display
  vocabulary, the BFF client, the bell singleton, and a one-time purge of v1's orphaned
  `nest-alerts-v1` localStorage key.
- Entry points prefill the form by pool (`?create=` from the pair masthead, live today);
  explorer AddressHero and Maps node inspector follow when WALLET_ANY_TX gets its UI.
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
6. /notifications re-pointed at the server book + bell + entry points; retire the client
   ENGINE (not the Center). The v1 Alerts Center's layout stays — owner's screenshot is the
   spec — with late identity, server-backed rules, real fired-history deletes, and toasts
   driven by the bell's unread rise (§8 as shipped).
7. Email/SMS channel stubs + alert_contacts (schema in step 2, classes here).
8. Remaining conditions incrementally, each with tests: matching lookup, transitions,
   cooldown/dedup, backfill exclusion, per-rule floor.

## 12. Launch alerts (§launch-alerts)

Two event conditions fired from the `launches` table (multi-launchpad since the registry in
`backend/src/launchpads/registry.ts`; rows carry deployer + factory; ~400 launches/day):

- **`LAUNCH_NAME_MATCH`** — "new launch whose token name/symbol contains `<text>`". GLOBAL
  rule (`target_type='GLOBAL'`, `target=''`): it watches every launch, so the evaluator uses
  the inverse probe (`findEnabledGlobal`) and matches in memory per window. Params
  `{pattern, matchOn?}` where `matchOn` ∈ name | symbol | both (default both).
  **SAFETY (non-negotiable): the pattern is a case-insensitive SUBSTRING ONLY** — both sides
  lowercased, `includes()`, no regex, no glob — capped at 64 chars
  (`ALERT_LAUNCH_PATTERN_MAX_LEN`), never empty/whitespace-only, enforced identically in both
  validation mirrors (`lib/alerts-shared/schemas.ts` + `backend/src/alerts/params.ts`, parity
  fixtures both sides).
- **`LAUNCH_BY_DEPLOYER`** — "new launch by deployer wallet `<address>`". A WALLET rule on
  the lowercased deployer, riding the existing batched `findEnabledByTargets` probe. No
  params. A synthesized launch whose tx sender never resolved carries `deployer=''` — a miss,
  never a probe key.

Stream mechanics: a fourth `tryStream` in the evaluator, meta key
**`alerts:deploys_block`** (`META_ALERTS_LAUNCHES_BLOCK`) — the key §2 reserved, now in use —
clamped to the DEX live watermark (LaunchIndexer / LaunchSynthesizer commit before it
advances), lag written as `alerts:lag_launches`, surfaced in `/api/alerts/health`. Window
reads use `ILaunchRepository.listByBlockRange` over the new `idx_launches_block` index (both
dialects). Fires reuse the pipeline unchanged; launches carry no log_index, so dedup is
whole-tx (log_index 0), same as native transfers.

**THE METADATA RACE (design decision LOCKED — deliberate lag):** a launches row lands in the
same flush wave as its token row, but the token's real name/symbol may persist a beat later.
The launch stream therefore evaluates behind a deliberate lag: its window ceiling is
`dexLive − LAUNCH_ALERT_LAG_BLOCKS` (constant **600**, ~1 min at 10 blk/s), giving metadata
time to persist. At evaluation, names resolve via `repos.tokens.getMany`; a token that is
missing entirely, or whose name/symbol still carries a documented placeholder shape (name =
the address, symbol = `address.slice(0, 8)`, or the shortened `0x1234…abcd` form) counts as
**UNRESOLVED** — name rules simply do not match it (an honest miss, counted and logged at
debug), and they never match against a placeholder. Deployer rules need no metadata and
evaluate regardless. The trade is latency for truth: ~1 minute later, never a fire on a hex
string pretending to be a name.

Fired payloads carry `stream:"launches"`, token, resolved tokenName/tokenSymbol (when known),
deployer, pool, factory, `padName` (registry attribution by pool/event factory, null when the
factory is unregistered), plus `pattern`/`matchOn`/`matchedOn` on name-kind fires. The
frontend (`lib/alerts/display.ts`) speaks them as
`Launch: <SYMBOL or shortened address> matched "<pattern>" on <padName>` and
`New launch by <shortened wallet> on <padName>`. Create-side UI: the Alerts Center form gains
"Launch name" / "Launch deployer" kinds (pattern + matchOn segmented, or a wallet input — no
pair picker, no threshold), and /launchpads' header hosts a "Create launch alert" entry that
opens the pair-page dialog preselecting the launch-name kind.

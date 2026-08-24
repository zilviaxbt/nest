# Mandate #5 — pressing the launch-speed and NFT intel advantages

Status: final proposal, 2026-08-24. Everything here is **propose, don't decide** — no copy,
no visual change, and no product behaviour ships without your sign-off. Effort labels:
**S** = about a day or less, **M** = a few days, **L** = a week or more.

## 1. What this is

Mandate #5 says "keep pressing launch-speed + NFT intel advantages," and we audited what
actually exists before proposing anything. Verified real: the indexer sees a new launch on
the visible pads roughly **5–9 seconds after the block**; the NFT tape holds **1.45 million
sales from genesis** with a real, live wash-trading score (four detectors, explained in the
UI, not an idea); the deployer safety score ships on launch cards with published criteria;
and the alert engine was built so a new alert kind is a small, well-worn change. Also
verified — three problems worth naming plainly: **every launch card is currently mislabeled**
as coming from NOXA (a pad that died in July) because of a one-line hardcode in the web
adapter; **we store no timestamp proving how fast we saw a launch**, so the speed advantage
is real but unprovable — the exact kind of claim we criticize others for; and the launch
pages **load once and never refresh**, so someone watching the page misses new launches
entirely. The shortlist below turns both halves of the mandate into things a user can see
and check for themselves — every number with a receipt, every judgement phrased as
behaviour we observed on-chain (never an identity or intent claim).

## 2. Before any of this is marketed (step 0)

Two credibility items must clear before we promote any of this work. Neither blocks the
building — but promoting an honesty story while these stand hands the argument to the
competition:

- **Remove the fabricated #1 board row** (`TRADER_BOARD_DEMO_PIN` on the box — env blocks
  listed in docs/HANDOFF-2026-08-23.md §2; restart nest-api per HANDOFF-2026-08-24 §5).
  It is the exact thing this product accuses fomo.family of.
- **Delete the false "Favorites Sync" copy** in `app/wallet/WalletClient.tsx` (~lines
  1546–1547 and 1881) — it advertises a feature that does not exist.

## 3. Ranked shortlist

### #1 — Launch receipts: "listed X.Xs after deploy" (M, ~2–3 days)

Three pieces that ship together (two overlapping candidate write-ups merged into one build):

**What the user sees.** Every new launch card carries a small stamp — "indexed 6.2s after
block" — next to the tx hash printed on the same card, so anyone can check the number
against the chain. The public `/launchpad-status` page adds a typical-and-worst-case
detection time (p50/p95). The launch pages quietly refresh themselves (every ~20s, matching
the existing cache), so new launches appear without a reload. And the pad labels finally
become correct: cards say Pons, Party, Openfair — whichever pad actually launched the token
— instead of all saying NOXA.

**Why fomo.family can't copy it quickly.** Printing a verifiable per-row detection time
requires your own node and your own indexer writing down when it saw each launch. They have
neither; we already have both — the only missing piece is one database column and honest copy.

**Honesty guards (built in, not optional).** Historical rows have no recorded time, so they
show an em-dash — we never backfill a synthetic number (that would be the sin we market
against). The stamp measures chain-to-our-database time, never "time until you saw it."
The deliberate ~4s confirmation buffer is owned in the copy: we wait for confirmations on
purpose, correctness over raced speed.

**Builds on (file level).**
- The mislabel fix: `blockchain/adapters/nest-indexer.ts:838-871` hardcodes
  `launch_source:"noxa"` and drops the backend's real pad — ~10-line passthrough + a type fix.
- New `first_seen_at` column (both DB dialects) at the three launch write paths:
  `backend/src/indexers/launches/LaunchIndexer.ts`,
  `backend/src/launchpads/LaunchSynthesizer.ts`,
  `backend/src/indexers/v4/PoolsTradeLaunchIndexer.ts`.
- Serving: `backend/src/api/AnalyticsService.ts` (launches DTO), the shared card
  `components/launches/LaunchCard.tsx`, the stat on `/launchpad-status`
  (`backend/src/api/ApiServer.ts`).
- Refresh: an interval in `app/launchpads/LaunchpadsClient.tsx:105` and
  `components/home/NewLaunchesSection.tsx:27` — zero extra backend load, the existing
  single-flight caches (`ApiServer.ts:60-70`, `app/api/launches/route.ts`) absorb it.

**Owner decisions needed.** Chip wording and units ("listed 6.2s after deploy" vs
"detected in 6.2s") and how the confirmation buffer is disclosed; whether p50/p95 goes
public immediately or after a burn-in; whether to shorten the web cache from 20s toward
5–10s (small deliberate call on the disk-bound box); design of the "new launch appeared"
moment under the no-AI-look ruling (no pulsing dots). Separately — not required for this
build — the timing of switching on pools.trade attribution (`DEX_V4_POOL_MANAGERS` + an
indexer restart + a disk-churn check pre-NVMe) stays your call; the day it lights up, these
same receipts cover the chain's dominant pad and unlock the "only indexer attributing
pools.trade launches" claim.

### #2 — The NFT collection page: every sale has a receipt (S/M, ~1–2 days)

**What the user sees.** Clicking a collection on `/nft` finally opens a real page instead
of a "ships in Stage B" stub: a sales tape where every row links its transaction; the wash
score with its plain-English detector explanations ("same wallet on both sides of 12
sales"); the venue breakdown including an honest "unattributed" slice; and holder
concentration. Optionally, the collection's deployer with their existing safety record.

**Why fomo.family can't copy it quickly.** The page is a window onto a genesis-complete
sales tape plus wash detectors nobody else on this chain computes. They have no tape;
recomputing one means building our backfill.

**Honesty guards.** Floors keep the hollow-glyph rule (last-sale floors are never dressed
up as live listings — we still have no listings data). The wash score stays evidence with
explanations, never a verdict. The unattributed bucket is framed as coverage honesty, not
hidden.

**Builds on (file level).** The backend already serves everything — this is the repo's
highest ratio of finished-backend to missing-frontend: detail + tape endpoints at
`backend/src/api/explorerRoutes.ts:297,306` (service in `ExplorerService.ts`); the stub at
`app/nft/[contract]/page.tsx`; display rules and wash explanations ready to reuse in
`lib/nft/leaderboard.ts`; the BFF pattern to copy at `app/api/nft/leaderboard/route.ts`;
the deployer cross-link joins `nft_collections` to `contract_creations` (already read in
`NftMarketRepository`) reusing `deployerScore.ts` vocabulary.

**Owner decisions needed.** Page layout and section order; copy for the unattributed
bucket (most of the honesty story while 4 of 5 venues stay dark); whether the deployer chip
rides v1 and its phrasing — the record is about *token launches* by that wallet, and the
copy must say so rather than imply NFT history ("token launches by this deployer: 3
collapsed / 1 active"); whether wash detail shows even below the 0.5 chip threshold on a
forensics page.

### #3 — Deployer-tier launch alerts (S then M, in two stages)

**What the user sees.** Stage 1 (about half a day): every launch alert you already get
gains the deployer's record in the message — "High-risk deployer (3 collapsed / 1 active)
launched PEPE on Pons" — with the existing Chart/Token/Deployer buttons. Stage 2 (~1.5
days): a new one-rule alert — "tell me whenever an established deployer launches" or "warn
me when one with collapses does" — that covers *all* launches without spending your 30-rule
budget one deployer at a time.

**Why fomo.family can't copy it quickly.** The tier is judged from `launch_outcomes` on our
genesis-complete index, with published criteria and undercount-only coverage — not a badge
anyone typed in. Copying it means owning the launch history.

**Honesty guards.** Launch alerts fire ~65–75 seconds after the block by locked design (the
metadata-race guard) — the copy sells "judged before you click," never "instant." The fired
message stores the counts as judged at fire time, so old inbox rows stay honest about what
was known when. Tier wording stays behaviour-record language, never identity.

**Builds on (file level).** `backend/src/services/deployerScore.ts` (pure tier functions)
and the batched `summaryByDeployers` probe already at every layer
(`backend/src/interfaces/IRepositories.ts:321`, `PgDexRepositories.ts:2449`); the evaluator
already streams launches with pad + deployer in hand
(`backend/src/alerts/AlertsEvaluator.ts:749-833`) — the only missing wire is passing the
outcomes repository at `backend/src/Application.ts:1047`; kind-addition is the proven
registry recipe (`backend/src/alerts/params.ts`, `lib/alerts-shared/schemas.ts` parity
fixtures, `lib/alerts/display.ts`, `components/alerts/CreateAlertForm.tsx`) — no router,
BFF, or schema changes.

**Owner decisions needed.** Which tiers are selectable and the default; the fired-sentence
grammar (we propose "(N collapsed / M active)"); the tier-picker control shape under the
form-rhythm ruling; whether the Stage-1 stamp appears on existing launch alerts by default.

### #4 — Coverage counters at the point of every claim (S, ~1 day)

**What the user sees.** `/nft` gains one header line — "1.45M sales indexed since genesis ·
N venue-attributed · default sort: unique buyers, the hardest number to fake." The public
stats feed gains traders-scored / positions-verified / NFT-sales-indexed counts. The
landing page gains a small proof strip under the live counters linking the real Top Traders
board and a real trader share card ("every number has a receipt").

**Why fomo.family can't copy it quickly.** The counters are live database facts that
visibly grow; matching them means matching the underlying coverage, not the copywriting.

**Honesty guards.** Counters come from cached rollups, never per-visit table scans on the
disk-bound box. The Seaport line must show attributed vs total — 4 of 5 venues are still
dark, and we say so. **The landing strip is hard-gated on step 0**: we do not link the
board while a fabricated row sits at #1.

**Builds on (file level).** `lib/landing/fetch-stats.ts:5-6,40-49` +
`components/landing/ProofRow.tsx` (which already has an honest SYNCING state); a small
cached aggregate on the backend (`explorerRoutes.ts` / stats payload); the surfaces it
links already carry their own honesty stacks (`components/leaderboards/TopTradersBoard.tsx`
strip ~line 369, `app/trader/[address]/page.tsx` receipts section).

**Owner decisions needed.** Exact copy for every counter line (each doubles as a
methodology claim); whether the landing strip is built dark behind the pin removal or
waits; which counts go public at all — positions-verified reveals platform scale to
competitors; whether the never-published to-the-cent recompute story (HANDOFF-2026-08-23
§1) ships alongside as a short methodology note.

### #5 — Deployer dossier page + follow-a-deployer (M, ~2–3 days)

**What the user sees.** The deployer chip on every launch card becomes a link to
`/deployer/[address]`: every prior launch with its outcome, the tier math shown in the
open (same undercount-only, "a record of behaviour, not an identity claim" criteria the
chip already publishes), and a Follow button — which creates the deployer alert that
already works today, and puts the deployer beside followed traders in the People shelf.
It also fixes today's blind spot where someone can follow a deployer through a bare
address field without ever seeing their record.

**Why fomo.family can't copy it quickly.** The record is computed from genesis with
published criteria; a dossier without the history behind it is just a page.

**Honesty guards.** A dedicated page is a sharper surface than a chip — coverage honesty
(">= N collapsed", undercounts only) leads, and behaviour-not-identity phrasing carries
over verbatim. Launches where we honestly couldn't resolve the deployer show as honest
misses, never guesses. Each follow costs one of the 30 rule slots — the tier alert (#3) is
the deliberate cap-friendly complement, and the UI should present them as a pair.

**Builds on (file level).** `LAUNCH_BY_DEPLOYER` is live end-to-end (zero new backend for
the follow); `summaryByDeployers` + `historyPopulationByDeployers` make the page one
`AnalyticsService` method + one page; `components/launches/LaunchCard.tsx:139` DeployerChip
becomes the link; criteria copy reuses `components/launches/launch-helpers.ts:183-241`
verbatim; follow entry points mirror `app/launchpads/LaunchpadsClient.tsx:703` and
`components/alerts/PeopleShelf.tsx:263`; follow/unfollow governance follows the recorded
rulings in docs/HANDOFF-2026-08-24.md §3 (follow state *is* the rule; unfollow deletes it),
extending `lib/follows/useFollowedWallets.ts`. Depends on #1's adapter fix so the pad
context shown on the dossier is correct.

**Owner decisions needed.** The page's name ("dossier" vs "deployer record"), design, and
all copy; whether chips link from everywhere or launch surfaces only in v1; whether
following a high-risk deployer gets a confirm/notice moment; whether a deployer share card
(reusing the trader OG-image pattern) ships in v1 or later.

## 4. Killed or deferred on honesty/blocker grounds

- **NFT floor-move alerts** — killed for now. We have no listings data, so "floor" is
  really last-sale; alerting on it as a floor would be the kind of number we accuse others
  of publishing. Unlocks only after a listings ingester exists.
- **Any "instant launch alert" claim** — the 600-block metadata guard is a locked design
  decision; alerts fire ~65–75s after the block. Sub-10s alerts are parked behind resolving
  token metadata at insert time (parking lot).
- **Backfilling `first_seen_at` for historical launches** — never. Old rows show an
  em-dash; a synthetic value would be a fabricated receipt.
- **Any new genesis backfill sweep** — blocked by the HostDudes production HOLD until
  written release.
- **Blending NFT flip PnL into the Top Traders ranking** — would silently change the
  board's published criteria; not without an explicit ruling (the flip-record feature
  itself is in the parking lot).

## 5. Recommendation and build order

**Build #1 — Launch receipts — first.** It is the unstarted half of mandate #5, it fixes a
live defect (every card mislabeled with a dead pad) on the way, it converts our loudest
claim from adjective to per-row verifiable number, and it is the substrate the other
builds' cards and buttons land on. Then alternate the two mandate halves.

Suggested order (roughly two weeks of build time, plus your decisions):

1. **Step 0** (with you): remove the demo pin, delete the Favorites Sync copy.
2. **#1a** — the adapter pad-label fix. Ships alone, ~10 lines, corrects every launch card
   immediately.
3. **#1b** — `first_seen_at` + the receipt chip + p50/p95 on `/launchpad-status`
   (chip copy proposed to you first).
4. **#1c** — live-refresh the launch surfaces; your call on the cache TTL.
5. **#3 stage 1** — tier stamp on existing launch alert fires (half a day, instant trust win).
6. **#2** — the NFT collection page (can run in parallel with 3–5; disjoint files).
7. **#3 stage 2** — the deployer-tier alert kind.
8. **#4** — coverage counters; landing strip only after step 0 is confirmed done.
9. **#5** — deployer dossier + follow.

Standing separately: the moment you green-light the pools.trade switch-on
(`DEX_V4_POOL_MANAGERS` + restart, after the disk-churn check), #1's receipts and the
registry attribution cover the dominant pad and the "only us" launch-attribution claim
becomes marketable. And the hooked-pad brand mapping still waits on one token address from
you (a 2-line registry change, per HANDOFF-2026-08-23).

## 6. Parking lot (good, but later)

- **Verified NFT flip record** (L) — per-wallet flip PnL from the 1.45M-row tape, the
  direct extension of the verified-PnL wedge into NFTs. Needs methodology rulings
  (matching rule, wash-flagged sales treatment, coverage denominators) and is friendlier
  to build after the NVMe upgrade.
- **NFT alert kinds** (M) — wash-flag (on score *transition*), volume spike, and
  follow-covers-NFT-trades. After #2 proves the vocabulary; needs a ruling on whether
  "follow" means one rule covering DEX + NFT or two.
- **"Why our numbers are real" page** (M) — compose the fragments that already exist
  verbatim in code plus the to-the-cent recompute story; only after step 0.
- **Sub-10s launch alerts** (M) — resolve token name/symbol inline at insert so the
  600-block guard can shrink honestly.
- **Real-time launch feed (SSE)** (L) — sub-5s chain-to-card; after NVMe and the
  pre-launch auth hardening of :9090/backend API.
- **Per-pad leaderboard pages** (M) — graduation/collapse rates per pad from existing
  tables; makes Nest the canonical pad scoreboard.
- **Wallet-level wash reputation + common-funder detector** (M) — feeds the anti-fake-PnL
  story squared; the funding-graph walk must first prove cheap.
- **Listings ingester** (M/L) — real floors, floor history, and only then floor alerts.
- **Light the 4 dark NFT venues** (M) — human-verified ABIs via the discovery script;
  moves "unattributed" volume into named venues.
- **Public per-row PnL verifier** (L) — "recompute this position live"; the ultimate
  anti-fake artifact, but a heavy read that needs caching + the live-lag gate.
- **Deployer share cards / OG images** (S/M) — follows #5.
- **Move the fomo.family competitive analysis into docs/** (S) — it currently lives only
  in one machine's memory file; trivial, can happen any time.
- **Holder-overlap / collection social graph and ERC-6551 accounts** (L) — after the
  above prove out.

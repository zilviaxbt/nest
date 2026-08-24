# Deployer safety score (mandate #4) — design

**Status: proceeding under the owner's full delegation (2026-08-24, "do what
you think is best"); written before code so the shape is reviewable.**

## What it is

Every launch card answers the question a buyer actually has: **"who is this
deployer, and what happened to their last launches?"** — from chain data Nest
already indexed, with the same honesty grammar as the Top Traders board:
published criteria, verifiable counts, behaviour never identity, and unknown
rendered as unknown.

## What the recon established (2026-08-24, three-agent pass)

- `launches.deployer` is the authoritative deployer for pad tokens (three
  writers; `contract_creations` holds only top-level deploys). It can be `""`
  on synthesized rows where tx-sender resolution failed — an honest miss that
  must render as "deployer unknown", never as a clean slate.
- There is **no by-deployer query or index** on `launches` yet — trivial add.
- **Nothing records what became of a launch.** Liquidity is current-state
  only; holder counts have no time series. But outcomes are *derivable*:
  price trajectory from candles/`pair_hourly`, pool death from
  `pairs.last_ts` staleness, current liquidity from `token_listings`.
- Wallet age exists (`address_stats.first_seen_ts`, coverage-bounded — the
  card must not present it as an absolute birthdate) and funding-cluster
  primitives exist (`address_relationships` + `BundlingAnalyzer`).

## Design

### 1. Materialize outcomes once — `launch_outcomes`

A table, not an on-read scan: computing a deployer's history means reading
candles for every past launch, which is exactly the repeated heavy read the
disk-bound box cannot afford per page view.

```
launch_outcomes (
  token         TEXT PRIMARY KEY,     -- FK-in-spirit to launches
  deployer      TEXT NOT NULL,        -- denormalized for the GROUP BY
  pool          TEXT,
  launched_ts   BIGINT NOT NULL,
  peak_price    DOUBLE PRECISION,     -- max candle high since launch
  last_price    DOUBLE PRECISION,
  drawdown_pct  DOUBLE PRECISION,     -- peak → last, 0..100
  last_trade_ts BIGINT,               -- pairs.last_ts
  liquidity_usd DOUBLE PRECISION,     -- current snapshot at compute time
  status        TEXT NOT NULL,        -- 'active' | 'inactive' | 'collapsed' | 'young'
  computed_ts   BIGINT NOT NULL
)
```

**Status rules (published verbatim in the UI, like the bot criteria):**
- `collapsed` — drawdown ≥ 95% AND (no trade for 7 days OR liquidity < $100).
  Sticky: once recorded, a collapse only re-judges after the token trades
  again (`applyCollapseLatch`) — a dead token whose candles age out of the
  refresh scan window must never launder itself back to clean.
- `inactive` — no trade for 14 days, whatever the price did
- `young` — under 7 days old and not collapsed (as-built addition): too new
  to have proven anything, so it is NOT track record and counts toward no
  summary bucket. Collapses count at any age; survival takes the week.
  Without this, a spammer's same-hour siblings all scored `active` and
  self-certified the wallet as established.
- `active` — everything else

Deliberately named for what the chain shows (a collapsed chart, a dead pool),
not for intent ("rug") — the same behaviour-not-identity line the bot filter
draws. The tooltip shows the numbers behind the word.

`LaunchOutcomeJob` (indexer role): batched, live-lag-gated like every
background job, walks launches oldest-first on first run then keeps a rolling
refresh (recent launches re-checked hourly; settled ones — collapsed/inactive
for 30+ days — weekly). Each token costs one candle-scan once; afterwards the
peak updates incrementally.

### 2. Deployer summary — computed on read, cached

Per-deployer aggregate is a tiny GROUP BY over `launch_outcomes` once the
table exists (deployers have units-to-hundreds of launches):

`{ launches, active, inactive, collapsed }` (judged rows only — `young` counts
toward nothing), plus — as built — a per-deployer population read from the
launches table itself: `totalPrior` (prior tokens mature enough to judge or
already collapsed — the denominator a complete record must reach before the
UI may claim cleanliness) and `rawPrior` (every prior launch at any age, what
"N prior · too new" counts). `firstLaunchTs`/`walletFirstSeenTs` from the
original sketch were dropped: the chip never rendered them and the summary's
MIN included the card's own token.

Served by the backend on the launches feed (batch-enriching the page of
cards) and on a `/deployers/:address` endpooint; BFF caches 60s.

### 3. The tier — four words, each defined by counts

- **First launch** — no prior history (also the `""`-deployer case, worded
  "deployer unknown" instead)
- **Established** — ≥ 2 prior launches, none collapsed
- **Mixed** — history contains both active and collapsed
- **High risk** — ≥ 2 collapsed AND collapsed > active

Chip on the launch card (AutoChip-style), tooltip carrying the actual counts
("3 of 4 previous launches collapsed · deploying since May 2026"), linking to
the deployer's explorer page. The alerts payload already carries `deployer`,
so fired launch alerts can render the same chip later.

### 4. Explicitly deferred

- Funding-cluster escalation ("funded by the same wallet as N collapsed
  deployers") — the strongest signal, but it needs the same care the bot
  thresholds got: measured first, then a published criterion. Phase 2.
- Any composite 0-100 score. A number invites gaming and hides its inputs;
  four defined words with counts do not.

## Order of work

1. Schema + `LaunchOutcomeJob` + repo methods (both dialects) + tests
2. Deployer summary on the launches DTO + BFF
3. The chip + tooltip on launch cards
4. Adversarial review, deploy, verify against known-dead launches

# Warroom chain state — what the words mean

Since PR-1 of the "Chain & catch-up" work (branch `feat/warroom-chain-state`) the
ops snapshot (`GET :9090/metrics.json`), `/warroom.json` and the dashboard stop
measuring lag as `max(0, head − watermark)` against whichever endpoint the
indexer's breaker happens to read. That clamp made the two things that actually
happened in September unrepresentable — the node itself behind the chain
(09-15, 09-25) and a watermark ABOVE the node (09-30) — and both rendered as
"Synced". Everything below is computed once, server side, in
`backend/src/monitoring/chainState.ts` (pure, table-tested) and assembled by
`MetricsService.buildChain`; the dashboard and the warroom only print it.

## References

| Symbol | Meaning | Source |
|---|---|---|
| **H** | the node's EXECUTED head | `eth_syncing.blockNum` while syncing, else `eth_blockNumber` — always on the PRIMARY `HttpChainClient`, never the failover wrapper |
| **T** | the consensus tip | `executionSyncTarget − (messageOfLastBlock − blockNum)` while syncing; H when the node reports synced AND its head is fresh; unknown when it reports synced with a stale head (the 09-15 node said `false` for five days) |
| **W** | a pipeline's watermark | dex_meta `lastProcessedBlock` (DEX), explorer meta `explorerLastBlock` (explorer) |
| **S** | the head the role's own source can serve | H when its breaker is primary. On the fallback: this process's own wrapper head while THIS process's breaker is also on the fallback (one fallback endpoint fleet-wide); else T if it is fresh; else unknown — a stale or unknown T never stands in (PR-2 carries every role's fallback head in its record) |
| headAge | now − timestamp(H) | the node's own block timestamp |

Signed exports: `vsNode = H − W` (negative = watermark ahead of the node),
`vsTip = T − W`; `vsSource = max(0, S − W)` is what the legacy `blocksBehind`
now means ("behind the head this role's source can serve"), and `synced` is
true only when the pipeline is `live`.

**Time alignment.** H and T are probe samples up to 15 s old and the fallback
head a 5 s-cached read, while W is read fresh on every build; at ~10 blk/s a
raw comparison read a healthy tail as parked or catching up every probe cycle.
So before any pipeline comparison each head is projected to the build instant:
H at its rate over the latest probe interval while the node is following or
re-executing (a head that did not move between the last two probes, or a
frozen / unreachable node, is not projected), T at the chain rate (with no
progress object T is H and moves with it), the fallback head at the chain
rate; no sample is projected more than 60 s, and a tip or fallback head older
than that is stale. S, `vsNode`, `vsTip` and `vsSource` are all as of the
build instant. **Tolerance** = confirmations (40) + 5 + two poll intervals of
source advance (`indexer.pollIntervalMs`; 60 blocks at 10 blk/s and 3 s polls):
a tail that commits once per poll sits up to one poll of blocks below c when
it is read, plus the poll's own fetch and commit time. Until the node's rate is
measured (two probes, the first ~15 s after a boot) the chain rate stands in,
so a node re-executing faster than the chain can read `catching-up` for that
window.

The probe costs one localhost `eth_syncing` per 15 s, plus `eth_blockNumber`
when the node reports no progress object and the head block's timestamp only
when H moved. Each call is bounded at 2 s, one probe is in flight at a time,
and a failed or hanging probe leaves the last picture standing; a minute with
no answer reads `unreachable`. Both gap ledgers are read through the snapshot's
60 s / 2 s coalescing cache.

## Node — `chain.node.state`

Evaluation order is the precedence.

| word (dashboard / map) | state | when |
|---|---|---|
| unknown | `unknown` | no probe has answered yet (cold bootstrap) |
| unreachable | `unreachable` | neither call has answered for more than 60 s |
| frozen | `frozen` | head older than 300 s AND H unchanged for 3 min (both the 09-15 `false` shape and the 09-25 progress-object shape) |
| re-executing | `catching-up` | `eth_syncing` is an object, T − H > 1,000 and H moved within 3 min |
| following | `following` | otherwise |

The re-executing sentence carries `executed H · tip T · B behind · +exec blk/s
(chain +c) · ETA → date`, or "not closing on the tip" when the execution rate
does not beat the chain rate.

## Pipelines — `chain.pipelines.dex` / `.explorer`

| word | state | when |
|---|---|---|
| unknown | `unknown` | W or S not available |
| off | `off` | explorer only: the ingestion engine is switched off |
| parked above node | `parked-above-node` | W > S + confirmations + two polls of source advance AND no live commit in the last 30 s — nothing newer exists to ingest until the source passes W. A tail commits only up to its source head − c, so one that committed in the last 30 s is reading a head at or above W + c, whatever the projection says |
| stalled | `stalled` | S − W > 500 AND the LIVE commit counter frozen ≥ 3 min |
| catching up | `catching-up` | S − W > tolerance and committing |
| waiting on node | `waiting-on-node` | at its source, but the source is behind the tip (or the node's head is stale) |
| live | `live` | at its source and the source at the tip |

Parked beats stalled; stalled beats everything below it, so a frozen counter
with blocks available is never excused by a lagging node. The DEX commit
counter is the LIVE-tail meter (`ingestion.liveBlocksPerMin`); gap replay and
the history walk have their own meters (`replayBlocksPerMin`,
`historyBlocksPerMin`) and no longer count as live ingestion. The explorer's is
the `explorer:ingest:blocks_flushed` outcome counter.

## History owed — `chain.gaps.dex` (and `.explorer`)

| state | when |
|---|---|
| `clear` | nothing pending |
| `draining` | replay committed in the last 5 min (or the ledger slope is positive) |
| `held` | a replay gate (DEX live-lag 500/350, explorer-lag 2000/500) is holding it |
| `blocked-by-node` | every pending block lies above H |
| `idle` | nothing has held it and no chunk landed for 10 min |

The DEX aggregate is split at H: `drainableBlocks` (≤ H) and `blockedBlocks`
(> H, approximate — the aggregate is cached 60 s). The drain rate is the slope
of `pendingBlocks` over the last hour of fresh aggregates, else the replay
meter; the gap-backlog task's ETA is this ledger ETA, not one extrapolated
since the process booted.

The explorer ledger follows the healer's own record (below) while it is
fresh: `draining` (its counter moved in the last 5 min), `held` (its lag gate
— pause above 500, resume at ≤ 150 — yields to the explorer live tail),
`idle` (gate open, no chunk for 10 min), `clear`. Without a fresh record (an
explorer build from before it, one silent for more than 90 s when read, or one
written before the owed ranges appeared) it falls back to the ledger slope
alone: `clear`, `draining` or `unknown`, and the sentence says which ("older
explorer build" / "has not reported for 7m" / "has not picked these ranges up
yet").

Silence is not the record's age. The healer writes nothing while nothing is
owed, and with nothing owed it looks again only once a minute, so at the onset
of every run of owed ranges (each explorer fast-forward) its record can be
hours old while the healer is healthy. A record naming no range therefore
counts its silence from the later of its write and this process's first read
of the current owed run; a record naming a range counts it from its write
(the healer re-stamps every 60 s while it holds one). The idle clock likewise
starts no earlier than that first read, and a heal seen before the ledger last
read clear is not a heal of the current run.

## Cross-role records (meta rows, no DDL)

| key | store | writer | shape |
|---|---|---|---|
| `monitor:healer:explorer` | explorer meta | ExplorerGapHealer (explorer role, box B) | `{active, lastLag, range, healedBlocksTotal, blockedBlocks, fallbackHealedBlocks, lastFallbackHealAt, updatedAt}` (`blockedBlocks` = unhealed rows in `explorer_blocked_blocks`, `fallbackHealedBlocks` = rows healed via the fallback RPC; absent in records written before 2026-10-06, read as 0 / null) |
| `listings:last_refresh` | dex_meta | TokenListingRefresher (indexer role, node VM) | `{lastRunAt, lastOutcome: ok \| skipped-no-rate \| refused-empty \| error, lastOkAt, rows, consecutiveSkips}` |

Both are written through `ChangeGatedRecord` (`monitoring/metaRecords.ts`):
only when the content changed, never more than once per 30 s (a failing store
is retried at the same floor). The healer re-stamps an unchanged state every
60 s while a range is owed, so the reader's 90 s stale line means "stopped
reporting", not "nothing changed"; with nothing owed it writes nothing, which
is why a run's onset counts silence from its first read (above). The
refresher reads its record once at its first run, so a restart mid-streak keeps
`consecutiveSkips` and `lastOkAt`. MetricsService reads each with one PK get
behind the 60 s count cache; `chain.gaps.healer` and `chain.listings` carry
them (null when absent). The token-listings task line is the refresher's own
("Rebuild guard held (no ETH/USD reference) · 3× in a row — screener keeps
129,393 rows from 22:15Z"), never a `-1` count.

## Sources — `chain.sources.roles[]`

`primary` "indexer — node (primary)", `fallback` "explorer — Dwellir (fallback
since 22:15Z: reason)", `stale` "api — not reporting (last 3m ago)".
`reset-by-restart` needs the PR-2 failover record and never appears yet.

## Known windows — `chain.windows[]`

`host-snapshot` 07:00–07:50Z (HostDudes VM snapshot; guest writes freeze) and
`pg-dump` 00:30–05:45Z (nightly dump lock window). Owner-ruling defaults in
`knownWindows.ts`. Inside an active window an alert is ANNOTATED
(`… [inside the host-snapshot window 07:00–07:50Z — …]`) and its level never
changes. `/metrics/history.json` returns the static definitions as `windows`.

## Rules (`MetricsService.healthSummary`)

Headlines are what the ops notifier fingerprints (`level|component|headline`,
digits collapsed); annotations and numbers come after the first ` — `.

| level (score) | component | headline | when |
|---|---|---|---|
| critical (−40) | rpc | CHAIN HEAD IS STALE | head timestamp older than 300 s (wall clock, unchanged predicate). Body: re-executing (H → T at net blk/s, ETA; "lag figures below are vs the node"), frozen (+ "execution halted"), unreachable ("not answering RPC"), else the original text |
| warn (−25) | rpc | RPC FALLBACK MODE | any live role on the fallback |
| **critical** (−25) | rpc | RPC FALLBACK MODE | O6: a role on the fallback for more than 15 min |
| **critical** (−20) | rpc | FALLBACK RPC FAILING | O6: the fallback endpoint's own calls failing ≥ 5/min and ≥ 50 % of its calls (owner-ruling defaults; this process's traffic) |
| warn / critical | indexer, explorer | Indexer / Explorer is N blocks behind head | config-relative bands, evaluated on `vsSource` ONLY while the pipeline is catching-up or stalled |
| critical (−35) | indexer | DEX ingestion stopped | DEX pipeline `stalled` (live meter frozen; replay does not count) |
| critical (−35) | explorer | Explorer ingestion stopped | explorer pipeline `stalled` |
| warn (−15) | indexer / explorer | DEX tail parked / Explorer tail parked | pipeline `parked-above-node` — warn, because the stale-head critical already pages for the cause |
| info (0) | indexer / explorer | DEX tail waiting on the node | pipeline `waiting-on-node` |
| warn (−10) | indexer | Gap replay idle | ledger `idle` |
| warn (−10) | indexer | Gap replay starved | the replayer has sat inside one gate for more than 60 min |
| warn (−5) | indexer | Explorer-lag gate stood down | the gate's frozen-watermark valve is open: deferrable DEX writers run ungated |
| warn (−10) | explorer | Explorer gap healer not reporting | the healer has been silent (`chain.gaps.healer.silentMs`, above) for more than 5 min while explorer gaps are owed — "… — silent for 5m while 20,109 explorer blocks are owed" (no record at all = older build, never a warn; suppressed while the explorer pipeline is off) |
| warn (−10) | indexer | Token listings rebuild skipped N× (outcome) | `consecutiveSkips` ≥ 10, or any skip once `lastOkAt` is older than 30 min — "screener frozen on rows from 22:15Z" |

Every string that enters the snapshot passes `scrubText` against the
configured RPC endpoints (an RPC error can quote its URL), and `/warroom.json`
scrubs again.

## Where the words show

- **Dashboard** — hero: three pills `Node <word>` / `DEX <word>` /
  `Explorer <word>` and `RPC calls healthy`; KPI row: `Live blocks / min` and
  `Replay blocks / min`; DEX sync card: state pill, the pipeline sentence,
  node / processed / vs node / vs tip; `#ingestionRow`: live and replay;
  explorer hint `Live tail <word>`; the live-tail waterline is never 100 %
  unless live, and a parked tail is drawn full in warn as "Parked above node
  head"; the relationship line adds the watermark's signed distance to the
  node, and while the explorer tail is not catching up or stalled its KPI
  shows the signed distance to the node ("Vs node head") instead of the
  clamp's 0. The throughput chart draws live and replay blocks/min as two
  series (history rows from before those columns break the line rather than
  draw a zero).
- **Dashboard `#chain` panel** ("Chain & catch-up", after Fleet) — four state
  cards (Node; Pipelines: DEX tail / Explorer tail; History owed: both ledgers
  plus the replay gate line `lag/yield/resume`; Sources: one row per role),
  each a pill, the server's sentence and a mono numbers line. Pill colours:
  following / live / clear / primary good; re-executing, catching up, parked,
  held, fallback, reset-by-restart warn; frozen, unreachable, stalled, idle
  bad; waiting on node and draining cyan; unknown, off, blocked by node and
  stale dim. Below them a block axis (positioned DIVs, no canvas): the domain
  mirrors `timelineDomain` (oldest owed and every mark, 1% padding, 100,000
  minimum span centred on the tip), an executed band up to H and a
  still-to-execute band H → T labelled with the blocks owed above the node,
  marks for tip / node / DEX / EXP / oldest owed (labels on the same side
  that would come within 12px of each other at the axis's rendered width
  merge into one, estimated at 6.6px a glyph, each mark keeping its own
  leader and colour — so the node closing on the tip reads "node 76.60M ·
  tip 76.90M", never two labels drawn over each other), and parked gap
  ranges named beside the axis (the ledger
  aggregate carries no bounds for them). A caught-up fleet is one full-width
  executed bar captioned "all marks within N blocks of the tip". Then six KPI
  cards (node executed head, consensus tip, node behind tip with ETA, both
  watermarks, head age) and, only while one is active, the known-window
  strip. A snapshot without `chain.node` shows "Chain state not in this
  snapshot (older build)"; a malformed block is reported inside the panel and
  never blanks the rest of the page.
- **Warroom** — `chain` block in `/warroom.json` (whitelisted, scrubbed);
  the indexer and explorer cards say the pipeline word instead of "nominal"
  (live / waiting on node → ok, catching up → lag band, parked → warn,
  stalled → alert); the archive card says following / re-executing / frozen /
  unreachable and shows a `node` row with the node word plus the two
  `archiveSlots` lines ("executed H", "tip T · exec blk/s") while it is the
  primary. `indexer-postgres` carries `mode: live | replay`; the page draws
  replay lit but static with short dashes, so replay writes stop looking like
  a flowing tail. While a tail is parked or waiting on the node, the indexer
  "behind" and explorer "lag" slots read `vs node` with the signed distance
  (e.g. `-4,893,516`) instead of the clamp's 0 (the state word when the
  distance is unknown). The indexer and explorer panels open with a "Chain
  state" section printing the node, pipeline, history-owed and source
  sentences verbatim with their numbers; the archive panel prints the node and
  every role's source.
- **History** — ten nullable `metrics_history` columns (`node_exec_head`,
  `chain_tip`, `head_age_sec`, `dex_watermark`, `explorer_watermark`,
  `behind_tip`, `gap_pending_blocks`, `explorer_gap_blocks`,
  `live_blocks_per_min`, `replay_blocks_per_min`), SQLite only. Roles that
  open the file without migrating (explorer, api) record only the columns
  their table has.

## Owner decisions still open

Window minutes; parked = warn; annotate rather than downgrade; the three hero
pill words ("re-executing" for the node); the O6 fallback-error thresholds;
whether the newly fireable DEX ingestion-stopped critical may page once
OpsNotify is enabled. Persisting the breaker across restarts (the root cause of
the 09-30 parked state) is a separate decision outside this work.

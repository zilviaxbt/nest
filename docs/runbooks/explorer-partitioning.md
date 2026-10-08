# Runbook: Explorer Plan A, partitioning the explorer history tables

Status: REHEARSED on a local PostgreSQL 16.15 (§12); nothing has run on the
box. This is PR-4 of Explorer Plan A (design v1 §2 and §9, with amendments
A1, A3, A4, A6, A7 and A8). It turns `logs`, `token_transfers`,
`native_transfers` and `transactions` from plain tables into parents
RANGE-partitioned on `block_number`, whose lowest range `[MINVALUE, C)` is
today's table itself, renamed `<t>_legacy`. Nothing is copied. From then on
the partition manager (PR-3) creates leaves ahead of the head and drops
whole leaves past retention, so the explorer's row DELETEs (about 36% of all
row writes on the box) stop.

Who does what: the **owner** runs the pastes in §4 on one attended
afternoon, 12:00-20:00Z, about 3-4 hours. **Claude** runs the read-only
pastes (A1 and the §5 checks) and watches. The owner merges every PR.

The tool is `backend/scripts/explorer-partition-cutover.mjs`. Every command
is a dry run unless it gets `--write`, and a dry run exits 0 only if the
write would go ahead (a copy-back's dry run cannot see the explorer stop
that comes after it, and reports that gate instead). Every write step
re-checks its gates and refuses with the failing gate named. §11 is the
command reference; §12 is the rehearsal the timings here come from.

---

## 1. What has to be true first

| # | Fact | How to see it |
|---|---|---|
| 1 | PR-0, PR-1, PR-2 and PR-3 are deployed on **every** role: box explorer and api, node-VM indexer | `status` line `roster:` shows all three fresh with `+storage/2` |
| 2 | PR-3's schema pass has run: the boot DDL names none of the four tables | `status` line `schema:` shows checkout = applied and no PROBLEMS |
| 3 | The partition manager publishes its record, is enabled, and its last pass reported no error | `status` line `manager record N s old, enabled` |
| 4 | PR-4 is pulled on the box (scripts and docs only, no restart) | `git -C ~/nest log -1` |
| 5 | The A4 deploy guard (§7) is installed as `~/plan-a-guard.sh` and called by `~/deploy-backend.sh`, `~/deploy-indexer-nodebox.sh` and `~/nest/.git/hooks/post-merge` | the §7 tests: each `PLAN_A_GUARD_FORCE=refuse` run stops at the guard |
| 6 | The free disk passes the derived gate (§6) | `plan` prints `required_free`; A2 passes `--free-gb` |
| 7 | Last night's dump reported ok | `cat /var/backups/nest-pg/last-dump.json` shows `"status": "ok"` |
| 8 | The read-only pre-flight (§3) found nothing unexpected | Claude reports it the morning of the cutover |

The script itself refuses on 1, 2, 3, 6 and 7, and on the per-table facts of
§3. Items 4, 5 and 8 are checks before the afternoon.

## 2. Sequence

| # | When | Action | Go / no-go checks | Rollback |
|---|---|---|---|---|
| 1-3 | done | PR-0, PR-1, PR-2 deployed | roster shows `explorer-storage/2` on every role | revert (nothing partitioned) |
| 4 | done before day D, 12-20Z | PR-3 schema pass, explorer first | `Postgres schema applied`; status record shows four `plain` tables | revert, after `status` shows no `<t>_legacy_range` (A4) |
| 5 | before day D | PR-4 merged, `git -C ~/nest pull --ff-only`; §7 guard installed and wired in its three places | rehearsal report attached to PR-4; the §7 tests | - |
| 6 | day D, 12:00-20:00Z, about 3-4 h | A1 -> A2 -> B -> C x4 -> D (§4) | §5 between tables | paste E per table |
| 6a | A2 until the last legacy drop, daily (Claude, read-only) | `df` row (§6) | free >= remaining projected growth + 100 GB | if short: owner sets `EXPLORER_PARTITION_CONSUMER_HOLD_HOURS=0` and restarts the explorer |
| 7 | D + 1.4 to 2.6 d | the head crosses C | first leaf's `n_tup_ins` grows; no 23514 in the explorer log | pastes F1-F3 (<= 48 h; explorer stopped for minutes; rows in [C, S) hidden until the background copy ends) |
| 8 | C + 72 h | first measurement (§9) and report; **owner checkpoint** | §9 success criteria | forward only after 48 h |
| 9 | about ts(C) + 7.8 d | logs, token_transfers, native_transfers legacy leaves retire on their own | `recentEvents`: storage-floor, detach, drop; disk drops | - |
| 10 | about ts(C) + 14.8 d | transactions legacy leaf retires; PR-5 | disk drops again | - |
| 11 | C + 15 d | final measurement; **Plan A / Plan B checkpoint** | - | - |

## 3. Read-only pre-flight (Claude, the morning of day D)

```bash
docker exec -i nest-pg psql -U nest -d nest -v ON_ERROR_STOP=1 <<'SQL'
SELECT relname, relkind, reloptions, age(relfrozenxid), relacl FROM pg_class
 WHERE relname IN ('logs','token_transfers','native_transfers','transactions');
SELECT attrelid::regclass, count(*) FROM pg_attribute
 WHERE attisdropped AND attrelid IN ('logs'::regclass,'token_transfers'::regclass,'native_transfers'::regclass,'transactions'::regclass) GROUP BY 1;
SELECT DISTINCT r.ev_class::regclass FROM pg_depend d JOIN pg_rewrite r ON r.oid = d.objid
 WHERE d.refobjid IN ('logs'::regclass,'token_transfers'::regclass,'native_transfers'::regclass,'transactions'::regclass) AND r.ev_class <> d.refobjid;
SELECT tgrelid::regclass, tgname FROM pg_trigger WHERE NOT tgisinternal
   AND tgrelid IN ('logs'::regclass,'token_transfers'::regclass,'native_transfers'::regclass,'transactions'::regclass);
SELECT * FROM pg_publication_tables WHERE tablename IN ('logs','token_transfers','native_transfers','transactions');
SELECT stxname FROM pg_statistic_ext WHERE stxrelid IN ('logs'::regclass,'token_transfers'::regclass,'native_transfers'::regclass,'transactions'::regclass);
SELECT conrelid::regclass, conname, convalidated FROM pg_constraint WHERE conname LIKE '%\_legacy\_range';
SELECT name, setting FROM pg_settings WHERE name IN ('checkpoint_timeout','max_wal_size','wal_compression','full_page_writes',
  'default_toast_compression','autovacuum_freeze_max_age','autovacuum_max_workers','max_worker_processes','max_wal_senders',
  'max_prepared_transactions','max_locks_per_transaction','max_connections');
SELECT next_xid FROM pg_control_checkpoint();
SELECT key, left(value, 200) FROM meta WHERE key IN ('balances:covered_from','explorer:prune_enabled','explorerLastBlock',
  'explorerRelBlock','explorer:nft_sales_block','alerts:transfers_block','alerts:native_block','explorer:delta_floor_block',
  'explorer:retention_floors','explorer:storage_floors') OR key LIKE 'monitor:roster:%' OR key = 'monitor:partitions:explorer';
SELECT store, applied_at FROM schema_state;
SELECT pid, application_name, state, now() - xact_start AS age, left(query, 80) FROM pg_stat_activity
 WHERE xact_start < now() - interval '10 minutes' ORDER BY xact_start;
SQL
docker exec nest-pg sh -c 'echo "PGDATA=$PGDATA"'; docker exec nest-pg df -h /var/lib/postgresql/data; df -h /var/backups/nest-pg
cat /var/backups/nest-pg/last-dump.json; findmnt -no OPTIONS --target /var/lib/docker; systemctl is-active nest-pg-dump.service
```

What to look for: no view, rule, trigger, publication, statistics object or
`_legacy_range` constraint; `relacl` empty (the swap copies grants to the new
parent anyway); `age(relfrozenxid)` well under `autovacuum_freeze_max_age`;
no transaction older than 10 minutes; `PGDATA` is `/var/lib/postgresql/data`
(the pastes' `df` uses it); whether the dump directory shares the Postgres
volume (it sizes ΔD in §6); the mount's `discard` option (a legacy DROP
unlinks up to about 220 GB at once).

The xid rate the per-table gate uses is measured by the script over 10 s. Two
`next_xid` readings an hour apart give a steadier one: pass it as
`--xid-per-day N` if the script's measurement looks bursty.

## 4. The pastes

Assumptions: `ssh box`, then paste. `~/nest/backend` is the backend
directory whose `.env` the explorer uses (adjust if not). SQL goes through
`docker exec -i nest-pg psql -U nest -d nest -v ON_ERROR_STOP=1` with quoted
heredocs, so the shell expands nothing inside. A paste that needs a value
(the cutover block C, a table T, a copy-back's PLAN P) sets it once, near
its top, as `__SET_ME__`, and refuses until it is set. Where a dry run
precedes its `--write` in one block, the block runs under `bash -e`, so a
refused dry run stops it before the write. The copy-back, whose report has
to be read before anything is done, has its report and its act in separate
pastes (F1, F2).

**A1 - status and plan (read-only; Claude can run it).**
```bash
cd ~/nest/backend && S=scripts/explorer-partition-cutover.mjs \
 && FREE=$(docker exec nest-pg df -P -BG /var/lib/postgresql/data | awk 'NR==2 {print $4}' | tr -dc 0-9) \
 && node $S status --table all && node $S plan --free-gb "$FREE"     # prints C and required_free
```

**A2 - constrain (about 2 min).** Pauses pruning for the afternoon, then
adds `CHECK (block_number < C) NOT VALID` to each table (catalog only, ACCESS
EXCLUSIVE for milliseconds, `lock_timeout` 4 s, up to 30 attempts). If the
afternoon stops before the swaps, run D anyway (pruning back on). A CHECK
left behind is harmless: the manager warns once C - head < 600,000 and drops
it below 150,000 (its stale-CHECK guard); paste E drops it at once. That
holds while the manager is enabled: a disabled one still publishes its
record but drops nothing and makes no leaf, so every write step refuses it
(`EXPLORER_PARTITION_MANAGER_ENABLED` must not be false from A2 until the
last legacy drop).
```bash
bash -e -c '
C=__SET_ME__                     # <- the C printed by A1
[ "$C" != __SET_ME__ ] || { echo "ABORT: set C first"; exit 1; }
cd ~/nest/backend; S=scripts/explorer-partition-cutover.mjs
H=$(date -u +%H); [ "$H" -ge 12 ] && [ "$H" -lt 20 ] || { echo "ABORT: 12:00-20:00Z only"; exit 1; }
! systemctl is-active --quiet nest-pg-dump.service || { echo "ABORT: dump running"; exit 1; }
FREE=$(docker exec nest-pg df -P -BG /var/lib/postgresql/data | awk "NR==2 {print \$4}" | tr -dc 0-9)
node $S prune off --write
node $S constrain --table all --cutover "$C" --free-gb "$FREE"            # dry run: four statements
node $S constrain --table all --cutover "$C" --free-gb "$FREE" --write
node $S status --table all
'
```

**B - validate (detached, so a tunnel drop cannot kill it).** One sequential
heap read per table under SHARE UPDATE EXCLUSIVE: nobody is blocked. Each
table starts only when the explorer lag is <= 150, no pg_dump session runs,
and the DEX live tail is inside the app's own gate (`dexLivePriority.ts`: it
closes above 500 blocks behind and reopens at <= 350); it waits up to 30
minutes for all three, so the logs and transactions scans never start back
to back behind a fallen DEX tail. A scan cancels itself if the explorer lag
stays above 2,000 for 10 minutes (design §2.4); it does not watch the DEX
tail once it runs, so if prices or charts fall behind during a scan, stop it
with B-stop. A cancelled or stopped table stays NOT VALID and B can simply
run again. validate refuses a table whose VALIDATE is already running, and
one whose C is less than 200,000 blocks ahead of the explorer (its swap
would refuse; take a fresh C). The VALIDATE session sets
`client_connection_check_interval = 10s`, so a dead script's scan ends
within 10 s on the box (Linux; a Windows server refuses the setting and the
log says so); B-stop, not killing the script, is how to stop one.
```bash
bash -e -c '
cd ~/nest/backend
! systemctl is-active --quiet nest-pg-dump.service || { echo "ABORT: dump running"; exit 1; }
FREE=$(docker exec nest-pg df -P -BG /var/lib/postgresql/data | awk "NR==2 {print \$4}" | tr -dc 0-9)
setsid nohup node scripts/explorer-partition-cutover.mjs validate --table all --free-gb "$FREE" --write \
  > ~/explorer-cutover-validate.log 2>&1 < /dev/null &
sleep 20; tail -n 5 ~/explorer-cutover-validate.log
'
# progress: tail -f ~/explorer-cutover-validate.log   (started / validated / cancelled-for-lag / cancelled, per table)
```

**B-stop - stop a running validate.** Cancels this script's running VALIDATEs
of the named tables (pg_cancel_backend) and waits until they end; their
CHECKs stay NOT VALID, and the validate log shows `cancelled <table>` with no
further table started. Without `--write` it only lists them. A VALIDATE
another session started is listed, never cancelled.
```bash
cd ~/nest/backend && node scripts/explorer-partition-cutover.mjs validate --table all --cancel --write && tail -n 3 ~/explorer-cutover-validate.log
```

**C - swap one table.** Repeat in the order `native_transfers`,
`token_transfers`, `logs`, `transactions`, changing `T=` each time, with
Claude's §5 checks between tables. One catalog-only transaction, ACCESS
EXCLUSIVE on the old table for milliseconds once granted: rename to
`<t>_legacy`, create the keyless parent `LIKE` it, attach legacy as
`[MINVALUE, C)` (no scan: the validated CHECK proves the bound), raise
legacy's vacuum thresholds so it gets no last vacuum pass (anti-wraparound
vacuum still runs), record `explorer:partitioning:legacy:<t>`. Right after
it commits, the first two leaves `[C, C+W)` and `[C+W, C+2W)`, each in its own
transaction with the manager's own DDL (SHARE UPDATE EXCLUSIVE on the parent,
like every leaf the manager makes; the manager continues from C + 2W). Then
the post-swap checks and `ANALYZE public.<t>` (A4). A re-run of the same
paste is safe at every point: it makes any first leaf still missing and
repeats the checks.
```bash
bash -e -c '
C=__SET_ME__; T=native_transfers  # <- C from A1 (a table redone after an abort keeps its own C); T = the table
[ "$C" != __SET_ME__ ] || { echo "ABORT: set C first"; exit 1; }
cd ~/nest/backend; S=scripts/explorer-partition-cutover.mjs
! systemctl is-active --quiet nest-pg-dump.service || { echo "ABORT: dump running"; exit 1; }
FREE=$(docker exec nest-pg df -P -BG /var/lib/postgresql/data | awk "NR==2 {print \$4}" | tr -dc 0-9)
node $S swap --table "$T" --cutover "$C" --free-gb "$FREE"            # dry run
node $S swap --table "$T" --cutover "$C" --free-gb "$FREE" --write    # then the post-swap checks and ANALYZE
node $S status --table "$T"
'
```

**D - finish.** Pruning back on: from here the retention floors move again
and the manager retires leaves past them.
```bash
bash -e -c 'cd ~/nest/backend && node scripts/explorer-partition-cutover.mjs prune on --write && node scripts/explorer-partition-cutover.mjs status --table all'
```

**E - abort one table** (state-aware: drops the CHECK if the table is still
plain; reverse-swaps it if it is partitioned and no row >= C exists yet;
refuses otherwise). Then restart the explorer (A7). A table redone after an
abort takes a fresh C from `plan` (A8). E is a rollback, so it is not held
to 12:00-20:00Z: it runs at any hour outside the 00:30-05:45Z dump window
and the 06:00-10:00Z heal and snapshot band, with no pg_dump session, so a
swap that committed at 19:59Z can still be undone that evening. It refuses
at once while a VALIDATE of the table runs (its ACCESS EXCLUSIVE request
would wait behind the scan and stall the table's readers): run B-stop first.
```bash
bash -e -c '
T=__SET_ME__                      # <- the table to abort
[ "$T" != __SET_ME__ ] || { echo "ABORT: set T first"; exit 1; }
cd ~/nest/backend; S=scripts/explorer-partition-cutover.mjs
node $S abort --table "$T" --write && node $S status --table "$T" && pm2 restart nest-explorer
'
```

**F - copy-back after C** (<= 48 h, about 1.7 M blocks; no legacy retired).
Four phases (A3). **swap** (explorer stopped): per table one catalog-only
transaction makes legacy the plain `<t>` again, renames the parent to
`<t>_tail` and pauses pruning. **suffix** (explorer still stopped): rows of
`<t>_tail` at or above S = max(C, the lowest forward watermark of the table)
are copied, so every consumer finds its rows when it resumes. Every
watermark that exists counts, however far behind the head it is: one read
cannot tell a consumer that is catching up from one that has stopped, so
A3's "has not moved in 72 h" is not applied (review back-9); a far-behind
watermark makes the suffix longer, and F1 shows it. Then the explorer starts
and writes into the plain table. **rest**: [C, S) is copied newest first in
background batches behind the explorer and DEX lag gates, then pruning
resumes. **drop** (12:00-20:00Z, no dump): `DROP TABLE <t>_tail`. The cost,
printed by F1: until **rest** ends, user-facing reads of `<t>` miss rows in
[C, S). Roll back several tables under one stop, transactions first.

Three pastes, each with its own value to set. F1 reads and ends with a line
`PLAN=<t>@<C>,...`; F2 acts on exactly the tables of that PLAN and refuses
if a table's C differs; F3 drops the tails later. No deploy and no explorer
restart while F2 runs. Should the explorer start anyway between the swap and
the end of the suffix (a host power-cycle, a deploy), it holds its forward
consumers (relationships, NFT sales, alerts) until the suffix is copied and
logs `Forward consumers held` (review book-9); F2 run again stops it and
finishes.

**F1 - the copy-back report (read-only; Claude can run it).** Per table: C,
S and the watermarks behind it, rows >= C and >= S, the suffix ETA (explorer
stopped) and the rest ETA, the cost, what each phase will check, and last
the PLAN line.
```bash
bash -e -c '
T=__SET_ME__                      # <- the tables to roll back, comma-separated, e.g. transactions,logs
[ "$T" != __SET_ME__ ] || { echo "ABORT: set T first"; exit 1; }
cd ~/nest/backend && node scripts/explorer-partition-cutover.mjs copyback --table "$T"
'
```

**F2 - the copy-back (detached, so a tunnel drop cannot strand the
explorer).** Paste it only after reading F1. `scripts/explorer-copyback-act.sh`
runs, in order: the dump check; the pre-stop check (`copyback --plan P
--phase swap,suffix`, a dry run: on any refusal the explorer is never
stopped); `pm2 stop nest-explorer`; `--phase swap,suffix --write`, which
waits up to 60 s for the explorer's sessions to end; `pm2 start
nest-explorer` on every exit but 11; then, after exit 0 or 1, `--phase rest
--write`.
```bash
bash -e -c '
P=__SET_ME__                      # <- the PLAN value F1 printed, e.g. transactions@84000000,logs@84000000
[ "$P" != __SET_ME__ ] || { echo "ABORT: set P first (copy it from F1)"; exit 1; }
cd ~/nest/backend
setsid nohup bash scripts/explorer-copyback-act.sh "$P" > ~/explorer-copyback.log 2>&1 < /dev/null &
sleep 30; cat ~/explorer-copyback.log
'
# follow it: tail -f ~/explorer-copyback.log
```
What the log ends with: **exit 0**, every table swapped back and its suffix
copied, the explorer restarted, then the rest copy and `pruning resumed`.
**Exit 11**, `EXPLORER LEFT STOPPED`: a table is swapped back and its suffix
is not copied; run F2 again with the same P, which skips what is done (it
prints the equivalent `--phase suffix` command too). **Exit 10**: nothing
changed (refused, or a lock not granted before the first swap; pruning
untouched); the explorer was restarted. **Exit 1**: a later table was refused
after an earlier one was done, or a failure that left nothing half rolled
back; the explorer was restarted and the rest copy runs for what was rolled
back; the log names what was not. **Exit 2**: usage.

**F3 - drop the tails** (later, inside 12:00-20:00Z with no dump running,
once F2's log shows `pruning resumed`).
```bash
bash -e -c '
P=__SET_ME__                      # <- the same PLAN value as F2
[ "$P" != __SET_ME__ ] || { echo "ABORT: set P first"; exit 1; }
cd ~/nest/backend && node scripts/explorer-partition-cutover.mjs copyback --plan "$P" --phase drop --write
'
```

**R1 - emergency leaf** (only if the manager is down and the runway is under
12 h; first try restarting the explorer, whose boot creates leaves ahead).
`leafsql` prints the manager's exact transaction for one missing leaf
(read-only; it refuses a bound that is taken or not a leaf boundary):
```bash
cd ~/nest/backend && node scripts/explorer-partition-cutover.mjs leafsql --table logs --lo 90000000
# review, then paste the printed BEGIN ... COMMIT into:
docker exec -i nest-pg psql -U nest -d nest -v ON_ERROR_STOP=1
```

## 5. Between tables (Claude, read-only)

After each swap, before the next one:
- `node scripts/explorer-partition-cutover.mjs status --table all` exits 0 and
  shows the table `swapped (C=..., 2 leaves >= C)` or more;
- `explorerLastBlock` advances; no `Core indexer cycle failed` in
  `pm2 logs nest-explorer --lines 200 --nostream`;
- `curl -s -o /dev/null -w '%{http_code}' localhost:4000/api/explorer/overview` prints 200;
- plain `EXPLAIN`s (design §8.4) on the swapped tables show index scans per
  leaf, legacy through its own indexes, no `Seq Scan on <t>_legacy`, and no
  `Sort` or `Merge Append` under a `LIMIT` (the logs range read, the NFT
  market's `logsByTopicsInRange`, has no `LIMIT` and may sort inside its
  600-block range, as it does on today's table):
```bash
docker exec -i nest-pg psql -U nest -d nest -v ON_ERROR_STOP=1 <<'SQL'
EXPLAIN SELECT * FROM transactions WHERE hash = (SELECT hash FROM transactions ORDER BY block_number DESC LIMIT 1);
EXPLAIN SELECT * FROM transactions ORDER BY block_number DESC, tx_index DESC LIMIT 25;
EXPLAIN SELECT * FROM logs WHERE block_number = (SELECT max(number) FROM blocks) - 100 AND tx_hash = 'x' ORDER BY log_index;
EXPLAIN SELECT * FROM logs WHERE topic0 = ANY('{0x9d9af8e38d66c62e2c12f0225249fd9d721c54b83f48d9352c97c6cacdcb6f31}')
   AND block_number BETWEEN (SELECT max(number) FROM blocks) - 600 AND (SELECT max(number) FROM blocks)
 ORDER BY block_number ASC, log_index ASC;
SQL
```

## 6. Disk (A6)

The gate is derived, not quoted: `plan` prints

`required_free = I_new·(R+δ+H) + I_legacy·L + B·(L+R+δ+H) + ΔD + 100 GB`

| Term | Meaning | Default flag |
|---|---|---|
| I_new | new-leaf inflow, GB/day | `--inflow-new-gb-day 24.3` |
| I_legacy | growth of today's tables while unpruned (the Step 0 pause measurement if one ran) | `--inflow-legacy-gb-day 30` |
| B | growth outside the four tables (867 -> 905 GB, 09-30 -> 10-06) | `--background-gb-day 6.3` |
| L | C lead in days: (C - head) / 852,500 | from C and the head |
| R | the base retention window, days | `EXPLORER_RETENTION_DAYS` |
| δ | band wait plus grace | `--band-days 0.7` |
| H | `EXPLORER_PARTITION_CONSUMER_HOLD_HOURS` / 24 | from `.env` |
| ΔD | 3 x one dump's projected growth if the dump directory shares the volume, else 0 | `--dump-delta-gb 65` (pass 0 if §3 shows separate volumes) |
| reserve | | `--reserve-gb 100` |

Worked instance at design rates: about 380-430 GB with no consumer hold,
470-520 GB with the 72 h hold, plus about 65 GB when dumps share the volume.
The roughly 0.94 TB free on 10-01 passes. Every write step re-checks it
(`--free-gb`, read by the pastes from `df` inside `nest-pg`).

**Daily row (Claude, read-only), from A2 until the last legacy drop:**
```bash
docker exec nest-pg df -h /var/lib/postgresql/data; df -h /var/backups/nest-pg
cd ~/nest/backend && node scripts/explorer-partition-cutover.mjs status --table all | grep -E 'leaf|legacy'
```
Free must stay >= the remaining projected growth + 100 GB. If it is short,
the lever is the owner's: `EXPLORER_PARTITION_CONSUMER_HOLD_HOURS=0` and an
explorer restart. Nothing else frees disk before a legacy DROP without
hiding in-retention rows, which would be an owner decision.

## 7. The box deploy guard (A4; the owner applies it)

Once any table is partitioned, or carries a cutover CHECK, only builds that
contain PR-1 to PR-3 may run on any role. An older explorer crash-loops in
its boot DDL on the partitioned parents, or, behind a CHECK, stops at C with
no stale-CHECK guard to drop it; an older api or indexer reads `byTx` by hash
across every leaf, and counts a parent exactly whenever the parent has no
statistics (the swap's ANALYZE gives it some; §12 shows an old build then
reading the estimate). Only the explorer role applies the schema, so nothing
else would stop an old build. The manager already pages on a fresh roster
record without the capability, which covers a node-VM snapshot restore; the
deploys must refuse to ship one.

The guard is `scripts/ops/plan-a-guard.sh`, run in CI by
`backend/src/database/planAShellScripts.test.ts`. It judges one commit from
its git-tracked files, before anything is checked out or built:
- every commit may deploy while the four tables are plain with no
  `<t>_legacy_range`;
- otherwise the commit must declare the four tables as `PARTITION BY RANGE
  (block_number)` parents in `backend/db/postgres/schema-explorer.sql` (PR-3's
  boot DDL), contain `backend/src/services/ExplorerPartitionManager.ts`
  (PR-3), and advertise `explorer-storage/2` in
  `backend/src/monitoring/RoleRosterReporter.ts` (PR-1, PR-2). A PR-3 revert
  still advertises the capability, so the capability alone is not enough.

It never reads a `dist/` directory. `npm run build` is `tsc` with no clean
step, so once `~/nest-stage` has built PR-3 its outputs for deleted sources
stay (`dist/services/ExplorerPartitionManager.js` carries the string), and a
`grep -r explorer-storage/2` over the stage dist passes a pre-PR-1 build. It
also refuses whenever it cannot read the catalog (`nest-pg` down): it cannot
then tell whether a table is partitioned.

Install it once on box B. It stays outside every checkout, so no commit it
refuses can change or remove it:
```bash
install -m 0755 ~/nest/scripts/ops/plan-a-guard.sh ~/plan-a-guard.sh
```

Wire it in three places (box-local files the owner edits). Each call comes
before the commit reaches a working tree, so a refusal leaves the live
checkout and the running build as they were:
1. `~/deploy-backend.sh`: right after `~/nest-stage` fetches, before its
   `git reset --hard origin/main`:
   ```bash
   SHA=$(git -C ~/nest-stage rev-parse origin/main) && bash ~/plan-a-guard.sh ~/nest-stage "$SHA" || exit 1
   ```
   and where it brings the live checkout up to date, merge exactly that
   commit instead of pulling: `git -C ~/nest fetch -q && git -C ~/nest merge
   --ff-only "$SHA"`. A refusal stops the deploy before the stage build, the
   live merge, the rsync and any restart.
2. `~/deploy-indexer-nodebox.sh`: before `git -C ~/nest push nodebox main`
   (on box B, which has `nest-pg` and the commit the node VM will build):
   ```bash
   SHA=$(git -C ~/nest rev-parse main) && bash ~/plan-a-guard.sh ~/nest "$SHA" || exit 1
   ```
   and in its remote block, merge exactly `$SHA` (passed in the ssh command)
   instead of pulling: `git fetch -q && git merge --ff-only "$SHA"`, then
   `npm run build`. The node VM then never checks out a commit the guard has
   not passed. A guard placed after its pull would leave src newer than dist,
   and `assertDistFresh` would refuse the indexer's next boot.
3. `~/nest/.git/hooks/post-merge`, as its first line, before its deploy-lock
   back-off and its rebuild:
   ```bash
   bash ~/plan-a-guard.sh --post-merge ~/nest || exit 0
   ```
   This covers the hand pull of the stale-checkout rule (`git -C ~/nest pull
   --ff-only` before a deploy script): a merge of a refused commit is undone
   at once (`git reset --keep ORIG_HEAD`, which keeps local changes or
   refuses), `backend/dist/index.js` is touched so that src is not newer than
   the build still in dist, and the hook does not rebuild.

Repair, should a checkout hold a refused commit anyway (a hand checkout, a
hook not wired yet): do not build or restart from it. In it, run `git reset
--keep <the commit its dist was built from>` (`ORIG_HEAD` right after a
pull), then `touch backend/dist/index.js`; `find backend/src -name '*.ts'
-newer backend/dist/index.js -print -quit` must then print nothing. On the
node VM, the same in its checkout.

Test before day D (tables still plain):
- `bash ~/plan-a-guard.sh ~/nest HEAD` prints `ok ...: the history tables
  are plain, with no cutover CHECK`;
- `PLAN_A_GUARD_STATE="1 0" bash ~/plan-a-guard.sh ~/nest HEAD` prints `ok`
  (this checkout carries PR-1 to PR-3) and `PLAN_A_GUARD_STATE="1 0" bash
  ~/plan-a-guard.sh ~/nest d710c6f` refuses, listing what d710c6f lacks;
- the wiring, one refusal each: `PLAN_A_GUARD_FORCE=refuse ~/deploy-backend.sh`
  stops at `PLAN_A_GUARD: refusing ... (a wiring test; nothing was built)`
  with nothing built, merged or restarted; `PLAN_A_GUARD_FORCE=refuse
  ~/deploy-indexer-nodebox.sh` stops before its push; and `git -C ~/nest
  update-ref ORIG_HEAD HEAD && PLAN_A_GUARD_FORCE=refuse bash
  ~/nest/.git/hooks/post-merge` prints the refusal and `back at ORIG_HEAD`
  (the same commit) and does not rebuild. Set ORIG_HEAD first: the hook moves
  the checkout back to it.

## 8. Rollback at every state

| State | Rollback |
|---|---|
| PR-0 to PR-2 deployed, nothing partitioned | `git revert`, redeploy (code-only); floor keys left in meta are harmless |
| PR-3 deployed, nothing partitioned | revert, **after** `status` shows no `<t>_legacy_range` (A4: run `abort --table all --write` first; the §7 guard refuses the revert while one exists) |
| constrained or validated | paste E: `ALTER TABLE ONLY ... DROP CONSTRAINT IF EXISTS <t>_legacy_range` (catalog only, `lock_timeout` 4 s); B-stop first while a VALIDATE runs |
| swapped, no row >= C yet | paste E: one transaction locks the parent, refuses if any row >= C exists, detaches legacy, drops the empty parent and its empty leaves, renames legacy back, drops the CHECK (IF EXISTS), resets its vacuum options, deletes the legacy key; then `pm2 restart nest-explorer` |
| head >= C, within 48 h (about 1.7 M blocks), no legacy retired | pastes F1-F3 (A3), four phases; the explorer is stopped for minutes, rows in [C, S) are hidden until **rest** ends |
| after 48 h, or after any legacy drop | fix forward only |

Code rollback rule: once any table is partitioned, only builds that contain
PR-1 and the PR-3 schema files may run (old `ON CONFLICT` targets fail with
42P10, the old boot file crash-loops on `ALTER TABLE ... SET`); while any
`<t>_legacy_range` exists on a plain table, only builds with PR-3's
stale-CHECK guard. Once any leaf has been retired, PR-2's writer floors are
required too. The §7 guard enforces this on deploys: in either state it
refuses a commit whose tracked files lack the PR-3 schema, the PR-3 manager
or PR-2's capability, which PR-2's floors and PR-1's writers come with. A
node-VM snapshot restore bypasses it, and the manager's roster page catches
that.

## 9. Measurement (read-only; baseline, PR-2 + 72 h, C + 72 h, last legacy drop + 72 h)

```bash
docker exec -i nest-pg psql -U nest -d nest -v ON_ERROR_STOP=1 <<'SQL'
SELECT COALESCE(i.inhparent::regclass::text, s.relname) AS tbl,
       sum(n_tup_ins) ins, sum(n_tup_upd) upd, sum(n_tup_hot_upd) hot, sum(n_tup_del) del, sum(autovacuum_count) av
  FROM pg_stat_user_tables s LEFT JOIN pg_inherits i ON i.inhrelid = s.relid
 WHERE COALESCE(i.inhparent::regclass::text, s.relname) IN ('logs','token_transfers','native_transfers','transactions','blocks')
 GROUP BY 1;
SELECT wal_records, wal_fpi, wal_bytes FROM pg_stat_wal;
SELECT backend_type, object, context, reads, writes, extends FROM pg_stat_io WHERE writes + extends > 0 ORDER BY writes DESC;
-- sizes: attached, not detach-pending children only (A2: a size call on a pending leaf waits on its ACCESS EXCLUSIVE)
SELECT i.inhparent::regclass, sum(pg_total_relation_size(i.inhrelid)) FROM pg_inherits i
 WHERE i.inhparent::regclass::text IN ('logs','token_transfers','native_transfers','transactions') AND NOT i.inhdetachpending GROUP BY 1;
SQL
```
Also: one hour of `iostat -x 60` on dm-0, `last-dump.json` seconds and bytes,
the explorer's `persistMs`, healer blocks/s. Legacy leaves keep their counters
through the rename (same OID).

Success: deletes on the four trees = 0 after each swap; inserts about the
retained rates; `wal_fpi`/day -50% or better; dm-0 writes/s -30% or better;
explorer index bytes <= 60 GB at ts(C) + 15 d.

## 10. Owner checkpoints: Plan A or Plan B

The owner asked to be reminded until they confirm whether Plan A's results
are enough or they want Plan B (a visibly slimmer explorer) as well. Ask at
step 8 (C + 72 h, first numbers), step 9 (first legacy drop) and step 11
(final report), and repeat the question in every report until the owner
answers.

## 11. Script reference

| Command | Does | Gates (each refuses with its reason) |
|---|---|---|
| `status [--table ...]` | shape, CHECK, leaves, heads, lags, roster, schema, next step per table | none (read-only) |
| `plan [--cutover C]` | C = first multiple of W >= indexed head + 1.2 M; existing CHECKs; `required_free` | prints whether C would pass A8 |
| `prune off\|on --write` | `explorer:prune_enabled` | `on` refuses while a copy-back is incomplete |
| `constrain --table ... --cutover C` | `ADD CONSTRAINT <t>_legacy_range CHECK (block_number < C) NOT VALID` | 12-20Z; no pg_dump; explorer lag <= 500; DEX tail lag <= 500; roster (A4); boot DDL + fingerprint; manager enabled, its last pass under 10 min old and without error; floors; disk (A6); last dump; per table: plain, only its PK unique, no dependents, xid age; A8: C % W = 0, 1 M <= C - head <= 3 M; a different existing C refuses |
| `validate --table ...` | `VALIDATE CONSTRAINT`, one table at a time | as constrain; C - explorerLastBlock >= 200,000; no VALIDATE of it already running; each table waits for explorer lag <= 150, no dump and the DEX tail inside its sticky 500 / 350 gate; cancels itself after 10 min above 2,000 explorer lag |
| `validate --table ... --cancel` | cancels this script's running VALIDATEs of the tables (pg_cancel_backend) and waits for them to end | none; without `--write` it lists them |
| `swap --table t --cutover C` | the catalog-only swap transaction, then the two first leaves (own transactions), ANALYZE, post-swap checks | as constrain; CHECK validated at C; C - explorerLastBlock >= 200,000; no lock holder older than 10 min; leaf names free |
| `abort --table ...` | drop the CHECK, or reverse a swap | outside 00:30-05:45Z and 06:00-10:00Z; no pg_dump; no VALIDATE of the table running (checked before every lock attempt too); head < C; no detach pending; under the lock: no row >= C |
| `copyback --table ...` | the report: C, S, rows, ETAs, cost, what each phase checks, and the `PLAN=` line | read-only |
| `copyback --plan P --phase ...` | A3 phases swap, suffix, rest, drop on exactly the plan's tables | the plan's C is each table's; swap: no dump, outside 00:30-05:45Z, legacy attached, head - C <= 1.7 M, explorer stopped (--write waits up to 60 s; a dry run only reports it); suffix: explorer stopped; rest: lag gates between batches; drop: 12-20Z, no dump. suffix, rest and drop skip a plan table that is not swapped back |
| `leafsql --table t --lo N` | prints one leaf's creation | read-only |

Every lock attempt re-checks the window and pg_dump. Every change re-reads
the catalog under its own lock and refuses if anything moved. Exit codes:
0 done or a dry run that would proceed; 1 refused or failed; 2 usage.
`copyback --write` with swap or suffix: 11 while any table is swapped back
with its suffix not copied (the explorer must stay stopped; it prints how
to resume), else 10 when the run changed nothing (pruning untouched), 1 when
a table of the plan was not rolled back after another was, 0 when all is
done.

Mirrored facts: the leaf DDL, reloptions and indexes (`partitionLayout.ts`),
the consumer watermarks, the dump window and the heal band
(`ExplorerPartitionManager.ts`), the DEX gate lines (`dexLivePriority.ts`),
the roster record (`RoleRosterReporter.ts`), the schema fingerprint
(`PgDatabase.ts`), the copy-back key (`CopybackConsumerGate.ts`). The repo
test `src/database/explorerPartitionCutover.test.ts` pins each mirror to its
source.

## 12. Rehearsal

`backend/scripts/rehearse-explorer-partitions.mjs` (TEST-ONLY) drives this
script, command by command as the pastes run it, against disposable
databases on a local PostgreSQL while the real roles from this checkout run
against them. It refuses a server that is not on a loopback address and a
database whose name does not end in `_rehearsal`; its clock preload refuses
to load anywhere else. Never point it at the box.

```bash
# a build from before PR-1 for the A4 check (d710c6f: PR-0 merged, PR-1 not), outside the checkout:
git archive d710c6f backend | tar -x -C <old dir>    # then link <old dir>/backend/node_modules to a checkout's
cd backend && node scripts/rehearse-explorer-partitions.mjs --pg-bin <pg16>/bin --workdir <empty dir> \
  --admin-url postgres://<user>:<password>@127.0.0.1:<port>/postgres --pg-log <the server's log file> \
  --old-build <old dir>/backend
# about 10 min of seeding (kept 3 h as a template), then about 60 min; the report is <workdir>/rehearsal-report.json
```

### 12.1 What ran

- **Server.** PostgreSQL 16.15, the box's minor, on Windows x64 with a local
  NVMe disk; `max_connections` 100, `max_locks_per_transaction` 64,
  `work_mem` and `autovacuum_vacuum_cost_limit` as on the box;
  `shared_buffers` 2 GB; `log_lock_waits` on with `deadlock_timeout` 1 s.
- **Stores.** A template database gets today's plain shape of the four
  tables verbatim from the box's `pg_dump -s`
  (`scripts/rehearsal/today-history-tables.sql`: fifteen indexes, the pglz
  pins, the per-table autovacuum settings), then the real boot DDL. The real
  explorer and indexer roles ingest 540,000 blocks of synthetic history (2.5
  days at 2.5 blocks/s, ingested at about 1,080 blocks/s) from a fake JSON-RPC
  chain (`scripts/rehearsal/fake-chain.mjs`: transactions, logs, ERC-20 and
  ERC-721 transfers, Seaport sales, contract creations, native transfers).
  The cutover store and a control store are cloned from it. Leaf width
  W = 50,000 through the test-only `EXPLORER_PARTITION_TEST_BLOCKS`;
  retention 1 day (transactions 2); consumer hold 72 h; manager tick 30 s.
- **Running throughout.** On the cutover store: the explorer role (live
  tail, healer, pruner and the PR-3 manager), the api role and the DEX
  indexer. On the control store: a second explorer on the same chain, never
  cut over. The chain runs at 30 blocks/s, with bursts of up to 2,500
  blocks/s to cross C and to reach retirement within the run.
- **Load.** `pg_dump -Fd -j 3 --lock-wait-timeout=120s` of the cutover store
  in a loop: from the refusal test through validate (held while a write step
  runs; the script refuses during a dump anyway, and on the box the dump
  window keeps them apart), and nonstop while the head crossed C, beside the
  manager's create-ahead. Six API readers (overview, blocks, a block, latest
  transactions, a transaction, an address, its transactions and transfers,
  token transfers, search). `pg_locks` sampled every 100 ms for waiters and
  ACCESS EXCLUSIVE holders, and slow API queries' wait events every 500 ms;
  the server log scanned for lock waits over 1 s, statement timeouts and
  deadlocks.
- **Clock.** `scripts/rehearsal/fake-clock.mjs`, preloaded into every role
  and into the script, puts the run inside 12:00-20:00Z at any real hour and
  jumps 25 h to retire a legacy leaf.

### 12.2 Scenarios (each passed)

| # | Scenario | Result |
|---|---|---|
| 1 | Refusals: C too close to the head, C not a multiple of W (A8), a visible pg_dump session | exit 1, nothing changed |
| 2 | A1 status and plan; A2 prune off, constrain x4, constrain again | the re-run is a no-op |
| 3 | B validate x4 with the dump loop running | a table that meets a dump waits for the gap, then validates |
| 4 | E abort of a validated plain table (logs); a fresh plan and a redo at a new C | CHECK dropped; redo at its own C (A8) |
| 4a | B-stop (cut-2): the redo's VALIDATE of logs waits on a SHARE UPDATE EXCLUSIVE the harness holds, as a scan holds it on the box; abort of logs, then `validate --cancel` (dry run, then `--write`) | abort refuses at once (`logs:validate`) and queues no ACCESS EXCLUSIVE request; the cancel ends the VALIDATE, the running validate reports `cancelled logs`, the CHECK stays NOT VALID; the validate that follows succeeds |
| 5 | C swap native_transfers, token_transfers, logs; §5 checks between tables | status 0, tail advancing, overview 200, two leaves >= C, EXPLAINs clean |
| 6 | E abort of a swapped table (token_transfers), the explorer restarted (A7), a fresh C and a redo | no 42P01, no new blocked block |
| 6a | The redo's validate meets a stalled DEX live tail (cut-1): the DEX indexer stopped, the chain at 60 blocks/s, after the preconditions passed | the start gate waits while the DEX lag is 648 then 1,249, and validates once the restarted indexer is back under 350 |
| 7 | C swap transactions; a swap re-run; D prune on | the re-run only repeats the post-swap checks |
| 8 | Post-swap | manager record: four partitioned, no violation; the A1 guard drops nothing; parent `reltuples` >= 0 (A4); `DELETE FROM ONLY` the parent deletes 0; a boot DDL re-apply takes no SHARE or ACCESS EXCLUSIVE lock on the history relations |
| 8a | A4: a pre-PR-1 api and indexer (d710c6f) beside the swapped store | they boot and serve; their row counts read the parents' `reltuples`, and `pg_stat_statements` shows no exact `COUNT(*)` of a parent; the manager flags the old roster record, and clears once the current indexer is back |
| 9 | The head crosses C with dumps running | create-ahead keeps leaves ahead; rows land in the first leaves; a transaction re-mined across C behaves as it does today (legacy keeps the old copy); no 23514 |
| 10 | F1-F3 copy-back of transactions and native_transfers after C | F1 prints the PLAN; the pre-stop check passes with the explorer running; a swap without its suffix exits 11 with the resume line; an explorer started then (a reboot's or a deploy's restart, book-9) holds its forward consumers for 45 s while its live tail runs, and they run again once F2, run again, has copied the suffix (exit 0); a block the restarted explorer re-wrote survives the background copy; the re-mined transaction ends at its new block; tails dropped through the PLAN |
| 11 | Retirement, 25 h later | storage floor, detach, drop for `logs_legacy` and `token_transfers_legacy` inside the band |
| 12 | Row-level equality with the control store, before retirement and at the end | equal: the four tables row by row inside the retained window, and blocks, token_balances, address_stats, address_relationships, nft_transfers, nft_tokens, nft_sales, contract_creations, alert_fires_dedup, alert_notifications, explorer_gaps, explorer_blocked_blocks |
| 13 | `pg_restore -j 4` of a dump taken mid-transition | restores, parents partitioned |

### 12.3 Timings, and what they mean on the box

The final run after the review fixes (2026-10-07 evening, 133 checks, all
passed), with the run just before it in brackets where it differs (132 of
133: its one failure was the order of the PLAN in the exit-11 resume line,
fixed since). The first version's three runs earlier that day gave the same
orders of magnitude.

| Step | Rehearsal | On the box |
|---|---|---|
| constrain, per table | lock wait 0.9-342 ms; ACCESS EXCLUSIVE held 0.68-1.29 s, almost all of it the COMMIT [held 1.2-15 ms, commit under 1 ms]: this run's commits met a WAL flush that took 0.7-1.3 s on this workstation's disk, about seven minutes after two store clones, while a dump that normally takes 2.5 s took 45 s | catalog-only and size-independent, but the hold includes the COMMIT's WAL flush: a slow flush on the box's SATA disk holds the lock as long. The wait is bounded by the longest open transaction on the table (`lock_timeout` 4 s, 30 attempts) |
| validate, per table | 51 ms (69 MB heap), 115 ms (173 MB), 254 ms (515 MB), 320 ms (486 MB) [24-348 ms]: cached reads | does not scale from here. One sequential read each of about 1.8, 17, 77 and 79 GB on SATA under live load: the design's 20-60 min for each of the big two stands |
| validate start gate, DEX tail stalled (cut-1) | the DEX indexer stopped while validate measured the xid rate: the start gate waited at DEX lags 648 and 1,249 [691 and 1,291], about 30 s, and validated once the restarted indexer was back under 350 | the same gate; it waits up to 30 min per table |
| B-stop (cut-2) | logs' VALIDATE held on a lock: abort refused in 180 ms [173 ms] with no ACCESS EXCLUSIVE request; `validate --cancel --write` ended the VALIDATE in 1.1 s; the CHECK stayed NOT VALID | the same; on Linux the session also has `client_connection_check_interval` (this Windows server refused it, 22023, and the log said so) |
| swap, per table | lock wait 0.3 ms; held 8.3-27 ms [7.4-20 ms]; commit under 1 ms; legacy `seq_scan` unchanged, so ATTACH did not scan | the same order, plus the COMMIT's flush |
| first two leaves | 5-12 ms each [to 265 ms in the first version's runs], after the swap commits | the same order |
| `ANALYZE` parent | 0.1-0.4 s | samples legacy and the leaves: seconds to minutes; SHARE UPDATE EXCLUSIVE, blocks nobody |
| one write step | about 10 s (the xid rate is measured over 10 s); a swap about 15 s with its tail check | the same; A2 about 1 min, C about 2 min per table with §5 |
| abort | held 6.7 ms (plain), 16.7 ms (swapped) [3.0 and 15.9 ms] | the same order |
| copy-back swap | held 21.2 ms (transactions) and 6.4 ms (native_transfers) [7.6 and 5.0 ms]; the swap-only run (exit 11) had the explorer down 0.3 s, the resumed run 1.1 s [1.7 s] | the stop is the suffix copy: rows >= S at the planning rate, printed by F1 |
| copy-back copy | transactions 55,853 rows of suffix at 66 k rows/s [107,052 at 76 k rows/s: explorerRelBlock sat below C, so S = C], 50,410 rows of rest at 71 k rows/s; native_transfers 30,476 rows of rest at 63 k rows/s [53 k] | the script's ETAs plan at 12-25 k rows/s |
| crossing C | 1,072 s [1,280 s] for 1.2 M blocks of bursts; the manager created `logs_p0058` and the other leaves ahead while dumps ran | at the chain's rate: 1.4-2.6 days (§2 row 7) |
| retirement | storage floor, detach, drop for `logs_legacy` and `token_transfers_legacy`; 687 s [40 s] from the clock jump, almost all of it both explorers catching up a 236,000-block burst | the DROP unlinks up to about 220 GB at once (§3: the mount's `discard` option) |
| `pg_restore -j 4` of a mid-transition dump | 132 s [16 s] | - |

### 12.4 Reads, locks and dumps

- Through the cutover steps after B (B-stop, the DEX-stall validate, C x4,
  both aborts, D, post-swap, the boot DDL re-apply, the old build beside the
  store, F1, F2 with its exit-11 stop and early restart, the rest copy, F3)
  the API readers saw no error and no request over 300 ms (p50 2-3 ms, p99
  about 31 ms).
- A2 in this run: the readers of each table queued behind its constrain for
  up to 1.3 s (the slow COMMITs above; the lock sampler and the server log
  show those waits behind ACCESS EXCLUSIVE, 1.1-1.2 s), and 6 API requests in
  that window got no answer within the harness's 10 s while the disk was
  saturated. B's phase had 6 requests over 1 s (no error, the longest 2.8 s)
  during a dump that took 45 s. In the run before, A2 held each lock for
  1.2-15 ms, nothing waited, and B saw no slow request.
- The lock sampler saw no other waiter behind any cutover statement: during
  B-stop only the VALIDATE itself, waiting on the harness's lock, and no
  ACCESS EXCLUSIVE request from the refused abort. The server log's other
  lock waits over 1 s are an autovacuum worker behind the harness's
  `CREATE DATABASE ... TEMPLATE` while it cloned the stores; no deadlock.
- Dumps: 175 in the run, none failed (median 2.5 s, longest 88 s, while
  the head crossed C).
- The read errors while crossing C (5), during retirement's catch-up (106)
  and in the comparisons and the restore after it (25) came during the
  2,500 blocks/s bursts, 250 times the chain's rate, and the catch-up that
  follows them: plain key lookups and counts waiting on buffer and WAL
  LWLocks, parallel-worker shutdown or the CPU, which is this workstation
  saturating, not a lock; neither the sampler nor the server log shows a
  lock wait then. The run before had 84, 0 and 3 there.
- Row-level equality with the control store held before retirement
  (native_transfers 167,121 rows, token_transfers 336,205, logs 485,519,
  transactions 1,016,476 inside the retained window) and at the end, and so
  did every derived table compared, after the explorer had restarted in the
  middle of the copy-back: address_relationships, nft_sales and the alert
  deliveries equal the control store's, so the held consumers missed nothing.

### 12.5 What the rehearsal does not show

- **Box I/O.** The tables were under 0.6 GB, on local NVMe, mostly cached:
  VALIDATE, ANALYZE and copy rates do not transfer to the SATA box. The
  catalog-only steps do: their cost does not depend on size, apart from the
  COMMIT's WAL flush (12.3, A2).
- **Lock waits on the box** depend on its longest transactions on the four
  tables (the explorer's persists, the healer, the api). The rehearsal's
  roles were shorter; `lock_timeout` 4 s and 30 attempts bound the wait,
  and each attempt re-checks the window and pg_dump.
- **A dead script's VALIDATE.** `client_connection_check_interval` is
  Linux-only; this Windows server refused it, so a killed script's scan
  ending within 10 s was not rehearsed. B-stop was.
- **The box-local pieces.** The pastes run on the box through
  `explorer-copyback-act.sh` and the deploy guard through the box's own
  deploy scripts and hook; CI runs both shell scripts
  (`src/database/planAShellScripts.test.ts`, with stub `pm2`, `systemctl`
  and `node`, and a scratch git repository), not the rehearsal.
- **Commit latency.** The roles ran with `synchronous_commit = off` to keep
  up with the bursts; the script's own sessions did not.
- **Time.** The fake clock jumps, and the manager's band and grace ran on
  fake time.

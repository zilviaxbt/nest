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
write would go ahead. Every write step re-checks its gates and refuses with
the failing gate named. §11 is the command reference; §12 is the rehearsal
the timings here come from.

---

## 1. What has to be true first

| # | Fact | How to see it |
|---|---|---|
| 1 | PR-0, PR-1, PR-2 and PR-3 are deployed on **every** role: box explorer and api, node-VM indexer | `status` line `roster:` shows all three fresh with `+storage/2` |
| 2 | PR-3's schema pass has run: the boot DDL names none of the four tables | `status` line `schema:` shows checkout = applied and no PROBLEMS |
| 3 | The partition manager publishes its record | `status` line `manager record N s old` |
| 4 | PR-4 is pulled on the box (scripts and docs only, no restart) | `git -C ~/nest log -1` |
| 5 | The A4 deploy guard (§7) is in both box deploy scripts | `grep -c plan_a_guard ~/deploy-backend.sh ~/deploy-indexer-nodebox.sh` prints 1 for each |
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
| 5 | before day D | PR-4 merged, `git -C ~/nest pull --ff-only`; §7 guard in both deploy scripts | rehearsal report attached to PR-4 | - |
| 6 | day D, 12:00-20:00Z, about 3-4 h | A1 -> A2 -> B -> C x4 -> D (§4) | §5 between tables | paste E per table |
| 6a | A2 until the last legacy drop, daily (Claude, read-only) | `df` row (§6) | free >= remaining projected growth + 100 GB | if short: owner sets `EXPLORER_PARTITION_CONSUMER_HOLD_HOURS=0` and restarts the explorer |
| 7 | D + 1.4 to 2.6 d | the head crosses C | first leaf's `n_tup_ins` grows; no 23514 in the explorer log | paste F (<= 48 h; explorer stopped for minutes; rows >= C hidden until the background copy ends) |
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
heredocs, so the shell expands nothing inside. A paste that needs the cutover
block starts with `C=__SET_ME__` and refuses until it is set.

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
it below 150,000 (its stale-CHECK guard); paste E drops it at once.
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
table starts only at explorer lag <= 150 and with no pg_dump session (it
waits up to 30 minutes for both), and cancels itself if the lag stays above
2,000 for 10 minutes; a cancelled table stays NOT VALID and B can simply run
again.
```bash
bash -e -c '
cd ~/nest/backend
! systemctl is-active --quiet nest-pg-dump.service || { echo "ABORT: dump running"; exit 1; }
FREE=$(docker exec nest-pg df -P -BG /var/lib/postgresql/data | awk "NR==2 {print \$4}" | tr -dc 0-9)
setsid nohup node scripts/explorer-partition-cutover.mjs validate --table all --free-gb "$FREE" --write \
  > ~/explorer-cutover-validate.log 2>&1 < /dev/null &
sleep 20; tail -n 5 ~/explorer-cutover-validate.log
'
# progress: tail -f ~/explorer-cutover-validate.log   (started / validated / cancelled-for-lag, per table)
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
abort takes a fresh C from `plan` (A8).
```bash
bash -e -c 'cd ~/nest/backend && node scripts/explorer-partition-cutover.mjs abort --table logs --write && node scripts/explorer-partition-cutover.mjs status --table logs && pm2 restart nest-explorer'
```

**F - copy-back after C** (<= 48 h, about 1.7 M blocks; no legacy retired).
Four phases (A3). **swap** (explorer stopped): pruning paused, then per table
one catalog-only transaction makes legacy the plain `<t>` again and renames
the parent to `<t>_tail`. **suffix** (explorer still stopped): rows of
`<t>_tail` at or above S = max(C, the lowest live forward watermark of the
table) are copied, so every consumer finds its rows when it resumes.
Then the explorer starts and writes into the plain table. **rest**: [C, S) is
copied newest first in background batches behind the explorer and DEX lag
gates, then pruning resumes. **drop** (12:00-20:00Z, no dump): `DROP TABLE
<t>_tail`. The cost, printed by the dry run: until **rest** ends, user-facing
reads of `<t>` miss rows in [C, S). Roll back several tables under one stop,
transactions first.
```bash
bash -e -c 'cd ~/nest/backend; T="logs"     # tables to roll back, transactions first
! systemctl is-active --quiet nest-pg-dump.service || { echo "ABORT: dump running"; exit 1; }
node scripts/explorer-partition-cutover.mjs copyback --table "$T"'   # dry run: rows >= C, S, rows >= S, ETAs
# after reading the dry run (detached, so a tunnel drop cannot strand the explorer):
setsid nohup bash -c 'cd ~/nest/backend; T="logs"
pm2 stop nest-explorer
node scripts/explorer-partition-cutover.mjs copyback --table "$T" --phase swap,suffix --write; rc=$?
# rc 0: suffix done; rc 10: swap did not commit (nothing changed); anything else: swapped, suffix incomplete
if [ $rc -eq 0 ] || [ $rc -eq 10 ]; then pm2 start nest-explorer; else echo "EXPLORER LEFT STOPPED: re-run --phase suffix"; exit 1; fi
[ $rc -eq 0 ] && node scripts/explorer-partition-cutover.mjs copyback --table "$T" --phase rest --write
' > ~/explorer-copyback.log 2>&1 < /dev/null &
```
The explorer stays stopped if the suffix is incomplete: restarting early would
let the consumers skip the missing rows. `--phase suffix` is idempotent; re-run
it, then `pm2 start nest-explorer`, then `--phase rest`. Later, inside
12:00-20:00Z with no dump running:
```bash
bash -e -c 'cd ~/nest/backend && node scripts/explorer-partition-cutover.mjs copyback --table "logs" --phase drop --write'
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

Once any table is partitioned, only builds that advertise
`explorer-storage/2` may run on any role: an older api or indexer reads
`byTx` by hash across every leaf, and counts a parent exactly whenever the
parent has no statistics (the swap's ANALYZE gives it some; §12 shows an old
build then reading the estimate). Only the explorer role applies the schema, so nothing else would stop
an old build. The manager already pages on a fresh roster record without the
capability; the deploy scripts must refuse to ship one. Add this function to
`~/deploy-backend.sh` and `~/deploy-indexer-nodebox.sh`:

```bash
# Explorer Plan A (amendment A4): never ship a build without explorer-storage/2
# while an explorer history table is partitioned. $1 = what is about to go live
# (a dist/ directory, or a src/ tree on the node VM before its in-place build).
plan_a_guard() {
  local parts
  parts=$(docker exec -i nest-pg psql -U nest -d nest -tAX -v ON_ERROR_STOP=1 -c \
    "SELECT count(*) FROM pg_class WHERE relkind = 'p' AND oid IN (to_regclass('public.logs'), to_regclass('public.token_transfers'), to_regclass('public.native_transfers'), to_regclass('public.transactions'))") \
    || { echo "PLAN_A_GUARD: cannot read the catalog; refusing"; return 1; }
  [ "${PLAN_A_GUARD_FORCE_PARTITIONED:-0}" = 1 ] && parts=1   # test hook
  if [ "$parts" != 0 ] && ! grep -rqF 'explorer-storage/2' "$1"; then
    echo "PLAN_A_GUARD: $parts history table(s) partitioned and $1 lacks explorer-storage/2; refusing to deploy"
    return 1
  fi
  echo "PLAN_A_GUARD: ok ($parts partitioned)"
}
```

- `~/deploy-backend.sh`: call `plan_a_guard ~/nest-stage/backend/dist || exit 1`
  after the stage build and its tests, **before** the `rsync` of `dist/` into
  the live checkout. A refusal leaves the live build untouched.
- `~/deploy-indexer-nodebox.sh`: the node VM builds in place, so check the
  source before the build and the result before the restart. Run the catalog
  read on box B (it has `nest-pg`) and pass the count over ssh:
  `PARTS=$(...the SELECT above...)`, then inside the remote block, after the
  `git pull` and before `npm run build`:
  `if [ "$PARTS" != 0 ] && ! grep -rqF explorer-storage/2 backend/src; then echo PLAN_A_GUARD refusing; exit 1; fi`,
  and the same `grep` on `backend/dist` before `pm2 restart`.
- Test before day D (tables still plain): `plan_a_guard /tmp/empty-dir` prints
  `ok (0 partitioned)`; `PLAN_A_GUARD_FORCE_PARTITIONED=1 plan_a_guard /tmp/empty-dir`
  refuses; `PLAN_A_GUARD_FORCE_PARTITIONED=1 plan_a_guard ~/nest/backend/dist` passes.

## 8. Rollback at every state

| State | Rollback |
|---|---|
| PR-0 to PR-2 deployed, nothing partitioned | `git revert`, redeploy (code-only); floor keys left in meta are harmless |
| PR-3 deployed, nothing partitioned | revert, **after** `status` shows no `<t>_legacy_range` (A4: run `abort --table all --write` first) |
| constrained or validated | paste E: `ALTER TABLE ONLY ... DROP CONSTRAINT IF EXISTS <t>_legacy_range` (catalog only, `lock_timeout` 4 s) |
| swapped, no row >= C yet | paste E: one transaction locks the parent, refuses if any row >= C exists, detaches legacy, drops the empty parent and its empty leaves, renames legacy back, drops the CHECK (IF EXISTS), resets its vacuum options, deletes the legacy key; then `pm2 restart nest-explorer` |
| head >= C, within 48 h (about 1.7 M blocks), no legacy retired | paste F (A3), four phases; the explorer is stopped for minutes, rows in [C, S) are hidden until **rest** ends |
| after 48 h, or after any legacy drop | fix forward only |

Code rollback rule: once any table is partitioned, only builds that contain
PR-1 and the PR-3 schema files may run (old `ON CONFLICT` targets fail with
42P10, the old boot file crash-loops on `ALTER TABLE ... SET`). Once any leaf
has been retired, PR-2's writer floors are required too. The §7 guard
enforces the first half on deploys; a node-VM snapshot restore bypasses it,
and the manager's roster page catches that.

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
| `constrain --table ... --cutover C` | `ADD CONSTRAINT <t>_legacy_range CHECK (block_number < C) NOT VALID` | 12-20Z; no pg_dump; lag <= 500; DEX tail; roster (A4); boot DDL + fingerprint; manager record < 10 min; floors; disk (A6); last dump; per table: plain, only its PK unique, no dependents, xid age; A8: C % W = 0, 1 M <= C - head <= 3 M; a different existing C refuses |
| `validate --table ...` | `VALIDATE CONSTRAINT`, one table at a time | as constrain; each table waits for lag <= 150 and no dump; cancels itself after 10 min above 2,000 |
| `swap --table t --cutover C` | the catalog-only swap transaction, then the two first leaves (own transactions), ANALYZE, post-swap checks | as constrain; CHECK validated at C; C - explorerLastBlock >= 200,000; no lock holder older than 10 min; leaf names free |
| `abort --table ...` | drop the CHECK, or reverse a swap | 12-20Z; no pg_dump; head < C; no detach pending; under the lock: no row >= C |
| `copyback --table ... --phase ...` | A3 phases swap, suffix, rest, drop | swap: no dump, outside 00:30-05:45Z, legacy attached, head - C <= 1.7 M, explorer stopped; suffix: explorer stopped; rest: lag gates between batches; drop: 12-20Z, no dump |
| `leafsql --table t --lo N` | prints one leaf's creation | read-only |

Every lock attempt re-checks the window and pg_dump. Every change re-reads
the catalog under its own lock and refuses if anything moved. Exit codes:
0 done or a dry run that would proceed; 1 refused or failed; 2 usage; 10
copy-back swap committed nothing.

Mirrored facts: the leaf DDL, reloptions and indexes (`partitionLayout.ts`),
the consumer watermarks (`ExplorerPartitionManager.ts`), the roster record
(`RoleRosterReporter.ts`), the schema fingerprint (`PgDatabase.ts`). The
repo test `src/database/explorerPartitionCutover.test.ts` pins each mirror to
its source.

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
# about 10 min of seeding (kept 3 h as a template), then about 45 min; the report is <workdir>/rehearsal-report.json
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
| 5 | C swap native_transfers, token_transfers, logs; §5 checks between tables | status 0, tail advancing, overview 200, two leaves >= C, EXPLAINs clean |
| 6 | E abort of a swapped table (token_transfers), the explorer restarted (A7), a fresh C and a redo | no 42P01, no new blocked block |
| 7 | C swap transactions; a swap re-run; D prune on | the re-run only repeats the post-swap checks |
| 8 | Post-swap | manager record: four partitioned, no violation; the A1 guard drops nothing; parent `reltuples` >= 0 (A4); `DELETE FROM ONLY` the parent deletes 0; a boot DDL re-apply takes no SHARE or ACCESS EXCLUSIVE lock on the history relations |
| 8a | A4: a pre-PR-1 api and indexer (d710c6f) beside the swapped store | they boot and serve; their row counts read the parents' `reltuples`, and `pg_stat_statements` shows no exact `COUNT(*)` of a parent; the manager flags the old roster record, and clears once the current indexer is back |
| 9 | The head crosses C with dumps running | create-ahead keeps leaves ahead; rows land in the first leaves; a transaction re-mined across C behaves as it does today (legacy keeps the old copy); no 23514 |
| 10 | F copy-back of transactions and native_transfers after C | rows >= S copied with the explorer stopped; a block the restarted explorer re-wrote survives the background copy; the re-mined transaction ends at its new block; tails dropped |
| 11 | Retirement, 25 h later | storage floor, detach, drop for `logs_legacy` and `token_transfers_legacy` inside the band |
| 12 | Row-level equality with the control store, before retirement and at the end | equal: the four tables row by row inside the retained window, and blocks, token_balances, address_stats, address_relationships, nft_transfers, nft_tokens, nft_sales, contract_creations, alert_fires_dedup, alert_notifications, explorer_gaps, explorer_blocked_blocks |
| 13 | `pg_restore -j 4` of a dump taken mid-transition | restores, parents partitioned |

### 12.3 Timings, and what they mean on the box

The final run (2026-10-07, 124 checks, all passed), with the range over the
two earlier runs of the same cutover day in brackets where it differs.

| Step | Rehearsal | On the box |
|---|---|---|
| constrain, per table | lock wait 0.6-1.8 ms; ACCESS EXCLUSIVE held 1.3-12 ms | catalog-only and size-independent: the same order once granted. The wait is bounded by the longest open transaction on the table (`lock_timeout` 4 s, 30 attempts) |
| validate, per table | 24 ms (70 MB heap), 53 ms (177 MB), 219 ms (514 MB), 240 ms (496 MB) [to 305 ms]: cached reads | does not scale from here. One sequential read each of about 1.8, 17, 77 and 79 GB on SATA under live load: the design's 20-60 min for each of the big two stands |
| validate start gate | waited about 30 s (explorer lag 211 > 150, then a pg_dump) | the same gate; it waits up to 30 min per table |
| swap, per table | lock wait 0.7-1.2 ms; held 7.6-22.7 ms [7.1-29, once 58 ms when its COMMIT took 52 ms]; commit under 1 ms; legacy `seq_scan` unchanged, so ATTACH did not scan | the same order |
| first two leaves | 5-12 ms each [to 265 ms], after the swap commits | the same order |
| `ANALYZE` parent | 0.1-0.4 s | samples legacy and the leaves: seconds to minutes; SHARE UPDATE EXCLUSIVE, blocks nobody |
| one write step | about 10 s (the xid rate is measured over 10 s); a swap about 15 s with its tail check | the same; A2 about 1 min, C about 2 min per table with §5 |
| abort | held 2.6 ms (plain), 16.5 ms (swapped) | the same order |
| copy-back swap | held 8.6 ms (transactions) and 6.2 ms (native_transfers); the explorer stopped 1.1 s [2.0 s] | the stop is the suffix copy: rows >= S at the planning rate, printed by the dry run |
| copy-back copy | transactions 35-42 k rows/s (suffix, 27,561 [69,480] rows), 77-87 k rows/s (rest); native_transfers 48-56 k rows/s | the script's ETAs plan at 12-25 k rows/s |
| crossing C | 1,115 s for 1.2 M blocks of bursts; the manager created `logs_p0058` and the other leaves ahead while dumps ran | at the chain's rate: 1.4-2.6 days (§2 row 7) |
| retirement | storage floor, detach, drop for `logs_legacy` and `token_transfers_legacy`; the DROP held its lock 362 ms on the detached table, which no reader touches | the DROP unlinks up to about 220 GB at once (§3: the mount's `discard` option) |
| `pg_restore -j 4` of a mid-transition dump | 18.6 s | - |

### 12.4 Reads, locks and dumps

- Through the cutover steps themselves (A2, the VALIDATE statements, C x4,
  both aborts, D, post-swap, the boot DDL re-apply, the old build beside the
  store, the copy-back) the API readers saw no error and no request over
  217 ms (p50 2-3 ms, p99 about 31 ms).
- B's phase had 12 slow requests (no error, the longest 4.8 s), all before
  its first VALIDATE: they came while the explorer re-walked a 500-block
  healer gap the harness had just injected, and the overview's 2 s race on
  the chain head timed out against the fake chain. No API query in the
  database ran over 1 s then.
- The lock sampler saw no waiter behind any cutover statement. The server
  log shows one lock wait over 1 s, an autovacuum worker behind the
  harness's `CREATE DATABASE ... TEMPLATE` while it cloned the stores, before
  any cutover step; and no deadlock.
- Dumps: 159 in the run, none failed (median 2.5 s, longest 84 s, during a
  burst).
- The only read errors (27 while crossing C; 10 s statement timeouts, 14 of
  them in the server log) came during the 2,500 blocks/s bursts, 250 times
  the chain's rate. They were plain key lookups on blocks and transactions
  waiting on buffer and WAL LWLocks or on the CPU, which is this
  workstation saturating, not a lock: neither the sampler nor the server log
  shows a lock wait then. The retirement's own 200,000-block burst gave 6
  requests over 1 s (the longest 1.6 s) and no error.
- Row-level equality with the control store held before retirement
  (native_transfers 169,175 rows, token_transfers 340,687, logs 491,889,
  transactions 1,024,217 inside the retained window) and at the end, and so
  did every derived table compared.

### 12.5 What the rehearsal does not show

- **Box I/O.** The tables were under 0.6 GB, on local NVMe, mostly cached:
  VALIDATE, ANALYZE and copy rates do not transfer to the SATA box. The
  catalog-only steps do: their cost does not depend on size.
- **Lock waits on the box** depend on its longest transactions on the four
  tables (the explorer's persists, the healer, the api). The rehearsal's
  roles were shorter; `lock_timeout` 4 s and 30 attempts bound the wait,
  and each attempt re-checks the window and pg_dump.
- **Commit latency.** The roles ran with `synchronous_commit = off` to keep
  up with the bursts; the script's own sessions did not.
- **Time.** The fake clock jumps, and the manager's band and grace ran on
  fake time.

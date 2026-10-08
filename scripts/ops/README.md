# scripts/ops — box-side operational scripts

Repo copies of scripts that live on the box under `/usr/local/sbin`. Nothing
here runs from the repo; the box is the source of truth for what is
*installed*, this directory is the source of truth for what *should be*
installed. Written 2026-09-30 from the ops investigation of the nightly dump
(journal 09-10..09-30) — the facts behind every decision are in the header
comment of each script.

| File | Installs as | Purpose |
|---|---|---|
| `backup-postgres.sh` | `/usr/local/sbin/nest-pg-dump` (root:root 0755) | Nightly parallel directory-format dump, clock-deadlined, atomic `last-dump.json` marker, retention |
| `backup-postgres-mini.sh` | `/usr/local/sbin/nest-pg-minidump` (root:root 0755) | Optional hourly dump of the un-rederivable tables (alerts, labels, meta, gap ledgers) |
| `systemd/nest-pg-dump.service` | `/etc/systemd/system/nest-pg-dump.service` | Oneshot unit (replaces the v1 unit); `TimeoutStopSec=120` so the script's trap can stop the dump container before systemd's SIGKILL |
| `systemd/nest-pg-dump.timer` | `/etc/systemd/system/nest-pg-dump.timer` | 02:00Z UTC timer (replaces the v1 22:30 America/New_York timer) |
| `plan-a-guard.sh` | `~/plan-a-guard.sh` (the dev user, 0755) | Explorer Plan A deploy guard: refuses a commit without PR-1 to PR-3 while an explorer history table is partitioned or carries a cutover CHECK. Called by `~/deploy-backend.sh`, `~/deploy-indexer-nodebox.sh` and `~/nest/.git/hooks/post-merge`; install, wiring and tests in `docs/runbooks/explorer-partitioning.md` §7 |

## Why the nightly dump was restructured

The v1 dump (`pg_dump -Fc -Z 3` streamed through `docker exec` stdout, one
gzip thread behind one COPY backend, fixed 6 h timeout, 22:30 New York start)
timed out on 10 of the 14 nights 2026-09-11..09-24 and, when it did finish,
took 2h46m-5h11m and ended after 06:00Z — inside the morning heal window and
the host's PBS snapshot (measured contention 07:10-09:30Z). `RuntimeMaxSec=`
was silently ignored (Type=oneshot) and `IOSchedulingClass=idle` only ever
applied to the docker CLI, not the postgres backends doing the reads.

v2 changes, all in `backup-postgres.sh`:

- **Format:** `-Fd -j 3 --compress=zstd:3` (both verified against the box's
  pg_dump 16.15). Expected wall time 45-90 min inside a 3h45m budget.
  `NEST_DUMP_JOBS=2` if the explorer tail suffers.
- **Execution:** a throwaway `postgres:16` container joins `nest-pg`'s network
  namespace and connects to 127.0.0.1 (pg_hba `trust` on loopback, verified),
  writing straight into the bind-mounted host directory. No secrets, no stdout
  pipe, `nest-pg` untouched, `--pull never` (no 02:00Z registry fetch),
  `--cpus 3`, `--init` so a deadline SIGTERM reaches pg_dump and cancels the
  worker backends. Client and server majors are compared at run time.
- **Stop path:** the container is named `nest-pg-dump-run` and the
  `timeout … docker run …` runs as a background job under `wait`, because
  bash defers a trapped signal until a foreground child exits. With the dump
  in the foreground, a `systemctl stop` (KillMode=mixed: SIGTERM to the
  script only) did nothing until systemd SIGKILLed the cgroup after its stop
  timeout — and the container, which lives under dockerd rather than in the
  unit's cgroup, kept dumping past the window. Now the trap fires at once,
  `docker stop`s the named container (SIGTERM, 30 s grace, then SIGKILL),
  removes the partial directory and writes the failed marker (`exitCode`
  143). The unit's `TimeoutStopSec=120` covers the trap's worst case (both
  docker calls are bounded). The pre-run cleanup stops a leftover container
  of that name too, so a SIGKILLed previous run cannot survive into the next.
- **Window:** start 02:00Z (+ up to 5 min jitter), refuse to start before
  00:30Z, hard **clock deadline 05:45Z** enforced by the script (timeout =
  deadline − now, not a fixed duration). A `Persistent=` catch-up after a
  reboot at 08:00Z is recorded as a skip, not run.
- **Live-tail courtesy:** waits up to 30 min in 5-min steps while
  `explorer.lag` from `http://127.0.0.1:9090/warroom.json` exceeds 5,000;
  fail-open; never waits past 90 min of remaining budget.
- **Marker:** `/var/backups/nest-pg/last-dump.json` written to a temp file and
  renamed (schemaVersion 2: status ok/failed/skipped, exitCode, path, format,
  compression, jobs, bytes, tocEntries, startedAt, finishedAt, seconds,
  deadlineAt, database, container, host, retained[], freeBytesAfter), plus one
  line per run in `history.log`. Validation is `pg_restore -l` on the finished
  directory (reads only `toc.dat`).
- **Retention:** `NEST_DUMP_RETAIN=2` (≈ +75 GB over v1's single copy; the
  newest could be corrupt and the PBS restore is unproven). Prunes legacy
  `nest-*.dump` files and new `nest-*.dir` directories alike by mtime.

## The dump and deploys — no schema-file change may deploy during the window

`pg_dump -Fd -j` locks in two layers. The leader opens one transaction,
exports its snapshot and takes `ACCESS SHARE` on every table it will dump,
holding all of them until the run ends. Each worker is a separate backend
that imports that snapshot and, before it starts on a table, takes its own
`LOCK TABLE … IN ACCESS SHARE MODE NOWAIT`. `ACCESS SHARE` conflicts with
exactly one mode, `ACCESS EXCLUSIVE` — and Postgres queues every new request
behind an already-waiting conflicting one, so the moment anything queues an
`ACCESS EXCLUSIVE` request on a table the dump has not finished, the next
worker to reach that table fails its `NOWAIT` lock and pg_dump aborts the
whole run:

```
pg_dump: error: could not obtain lock on relation "public.swaps"
This usually means that someone requested an ACCESS EXCLUSIVE lock on the table
after the pg_dump parent process had gotten the initial ACCESS SHARE lock on the table.
pg_dump: error: a worker process died unexpectedly
```

What queues those requests here is a **deploy that changes a schema file**.
Boot-time DDL is fingerprint-gated (`backend/src/database/PgDatabase.ts`
`init()`, since 2026-08-25): a role hashes its schema files and runs the
idempotent DDL only when the digest differs from `schema_state` — i.e. on the
first restart after a change to `backend/db/postgres/schema-dex.sql` (every
role migrates the DEX store) or `schema-explorer.sql` / `schema-alerts.sql`
(the explorer role), or after a manual `DELETE FROM schema_state`. That pass
contains about two dozen `ALTER TABLE … ADD COLUMN IF NOT EXISTS` statements,
and each requests `ACCESS EXCLUSIVE` on its table before it discovers there is
nothing to do (the other `ALTER TABLE`s in the files are storage-parameter
`SET`s, which take only `SHARE UPDATE EXCLUSIVE` and do not conflict, and
renames guarded by `DO` blocks that run once). Its `lock_timeout` is 4 s with 8
attempts per file, after which the role exits and pm2 restarts it — so a
schema-changing deploy launched into a running dump both kills the dump and
crash-loops the role until the dump is gone. A deploy that touches no schema
file is harmless at any hour: boot logs `Postgres schema current — DDL
skipped` and takes no lock at all. So is a bare `pm2 restart`.

**Rule:** no deploy that changes `backend/db/postgres/schema-*.sql`, and no
`DELETE FROM schema_state`, while `nest-pg-dump.service` is active. The
window is **00:30–05:45Z** (earliest permitted start through the clock
deadline); the timer fires 02:00–02:05Z, so in practice it is 02:00Z until
the run has recorded its result. Check before such a deploy:
`systemctl is-active nest-pg-dump.service` must print `inactive` (a running
oneshot prints `activating`) and `docker ps -q -f name=nest-pg-dump-run` must
print nothing. `last-dump.json` cannot tell you a run is in progress — it is
written only when a run ends.

**Failure is loud, not a hang.** pg_dump exits 1, the script records
`status: "failed"`, `exitCode: 1` and `detail: "pg_dump exited 1 (…)"` in
`last-dump.json` and `history.log`, deletes the partial directory and ends the
unit failed (`journalctl -u nest-pg-dump` has pg_dump's stderr with the
relation name). The two retained dumps are untouched; re-run by hand only
inside the window. The opposite order — a dump starting while a DDL pass
already holds `ACCESS EXCLUSIVE` — is bounded by `--lock-wait-timeout=120s`
on the leader's initial locks and is recorded the same way.

## Install (box, as root via `sudo`) — the box is NOT changed by merging this

Dependencies are already present on the box: docker 29.1.3 (`--init`,
`--pull never`), python3, curl, flock, numfmt, timeout, and the `postgres:16`
image (19d88319bea9). If the image is ever missing: `docker pull postgres:16`
by hand — the script never pulls.

```bash
# 1. Stage the files (from a checkout on the box, e.g. ~/nest-stage)
sudo install -o root -g root -m 0755 scripts/ops/backup-postgres.sh      /usr/local/sbin/nest-pg-dump
sudo install -o root -g root -m 0755 scripts/ops/backup-postgres-mini.sh /usr/local/sbin/nest-pg-minidump   # optional
sudo install -o root -g root -m 0644 scripts/ops/systemd/nest-pg-dump.service /etc/systemd/system/nest-pg-dump.service
sudo install -o root -g root -m 0644 scripts/ops/systemd/nest-pg-dump.timer   /etc/systemd/system/nest-pg-dump.timer

# 2. Reload and re-arm the timer (the old unit/timer are overwritten in place)
sudo systemctl daemon-reload
sudo systemctl restart nest-pg-dump.timer
systemctl list-timers nest-pg-dump.timer        # NEXT must read ~02:00-02:05 UTC

# 3. First attended run — ONLY inside the 00:30-05:45Z window, never during a
#    running v1 dump (check: systemctl status nest-pg-dump.service)
sudo systemctl start nest-pg-dump.service
cat /var/backups/nest-pg/last-dump.json         # status "ok", tocEntries > 0
sudo journalctl -u nest-pg-dump --since today
```

Environment knobs (all optional, set in the unit's `[Service]` as
`Environment=` lines if needed): `NEST_DUMP_DEST`, `NEST_PG_CONTAINER`,
`NEST_DUMP_IMAGE`, `NEST_PG_DB`, `NEST_PG_USER`, `NEST_DUMP_JOBS`,
`NEST_DUMP_COMPRESS`, `NEST_DUMP_CPUS`, `NEST_DUMP_RETAIN`,
`NEST_DUMP_EARLIEST`, `NEST_DUMP_DEADLINE`, `NEST_DUMP_HEADROOM`,
`NEST_DUMP_LAG_URL`, `NEST_DUMP_MAX_EXPLORER_LAG`, `NEST_DUMP_LAG_WAIT_MAX`,
`NEST_DUMP_LOCK`.

## Cron alternative (only if cron is preferred over the timer)

Run `sudo systemctl disable --now nest-pg-dump.timer` **first** or the dump
runs twice. Then install as `/etc/cron.d/nest-pg-dump`:

```
SHELL=/bin/bash
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
0 2 * * * root /usr/local/sbin/nest-pg-dump >>/var/log/nest-pg-dump.log 2>&1
```

02:00Z: the box's system timezone is Etc/UTC, so cron's `2` is UTC. The
script's own start-window guard turns a rerun outside 00:30-05:45Z into a
recorded skip, so a stray manual invocation cannot land in the snapshot band.

Optional hourly mini-dump of the un-rederivable tables (same file, or its own
`/etc/cron.d/nest-pg-minidump`):

```
17 * * * * root /usr/local/sbin/nest-pg-minidump >>/var/log/nest-pg-dump.log 2>&1
```

## Restore

```bash
docker run --rm --init --pull never --network container:nest-pg \
  -v /var/backups/nest-pg:/backup:ro postgres:16 \
  pg_restore -h 127.0.0.1 -U nest -d nest --no-owner -j 4 /backup/nest-YYYY-MM-DDTHHMMZ.dir
```

Restore into a *scratch* database first (`createdb nest_drill` then
`-d nest_drill`) — a restore drill has never been run and is still owed.

## Reading the marker

`/var/backups/nest-pg/last-dump.json` is world-readable. Nothing reads it yet:
the :9090 warroom runs in the nodebox indexer process (the box's :9090 is only
the TCP bridge `~/monitor-bridge.js`). Planned integration: a tiny
`GET /internal/backup` on the box's `nest-api` role (marker path from a
`NEST_BACKUP_MARKER` env), fetched by the nodebox warroom builder over WG
(10.203.77.3:4000) into `warroom.json.backup`. Alert rules when that lands:

| Condition | Level |
|---|---|
| `status != "ok"` | warn |
| `now − finishedAt > 26h` | warn |
| `now − finishedAt > 50h` | critical |
| `freeBytesAfter < 2 × bytes` | warn |

## Still owed after this

- Off-box copy: weekly rsync of the newest `.dir` to another host (the PBS
  restore is unproven; HostDudes status/test-restore is an open item).
- A restore drill of one `.dir` into a scratch database.
- The bloat/reindex program in `docs/runbooks/dead-indexes-2026-09-30.md` §6,
  which would roughly halve the dump's read volume (pg_dump reads an 85 GB
  `logs` heap for ~12 GB of live rows).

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
| `systemd/nest-pg-dump.service` | `/etc/systemd/system/nest-pg-dump.service` | Oneshot unit (replaces the v1 unit) |
| `systemd/nest-pg-dump.timer` | `/etc/systemd/system/nest-pg-dump.timer` | 02:00Z UTC timer (replaces the v1 22:30 America/New_York timer) |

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

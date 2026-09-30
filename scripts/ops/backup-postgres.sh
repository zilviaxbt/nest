#!/usr/bin/env bash
# nest-pg-dump v2 (2026-09-30) — nightly application-consistent logical dump of
# Project Nest's Postgres, taken BEFORE the host-side PBS snapshot so the
# snapshot always carries a finished, restorable dump.
#
# Installed on the box as /usr/local/sbin/nest-pg-dump (root:root 0755); the
# repo copy is scripts/ops/backup-postgres.sh. See scripts/ops/README.md for
# the install steps, the systemd units and the exact crontab line.
#
# v1 -> v2:
#  * -Fd directory format, -j parallel workers, zstd compression. v1 was one
#    gzip thread behind one COPY backend: 2h46m-5h11m per night and a 6h
#    timeout on 10 of the 14 nights 2026-09-11..09-24 (journalctl -u nest-pg-dump).
#  * pg_dump runs in a throwaway postgres:16 container that joins nest-pg's
#    network namespace: it connects to 127.0.0.1 (pg_hba: trust) and writes
#    straight to the host directory through a bind mount. No secrets, no stdout
#    pipe, nest-pg itself is untouched. The image major must equal the server's.
#  * The container has a fixed name (nest-pg-dump-run) and the dump runs as a
#    background job under `wait`. bash defers a trapped signal until a
#    FOREGROUND child exits, so with `timeout ... docker run ...` in the
#    foreground a systemd SIGTERM (KillMode=mixed: the script alone gets it) sat
#    unhandled until the dump ended, systemd SIGKILLed the cgroup after its stop
#    timeout, and the container -- which lives under dockerd, not in the unit's
#    cgroup -- kept dumping past the window. Now the trap fires at once, stops
#    the named container (docker stop: SIGTERM -> pg_dump cancels its backends,
#    SIGKILL after a grace) and only then records the failure. The unit's
#    TimeoutStopSec=120 gives it the room.
#  * A CLOCK deadline (default 05:45Z), not a fixed 6h: the run is killed before
#    the 06:00-10:00Z band (morning heal window + host snapshot, measured
#    07:10-09:30Z on 09-27..09-30) no matter when it started, and a late
#    Persistent= catch-up start is skipped instead of run.
#  * last-dump.json is written atomically (tmp + rename) with exit code, bytes,
#    duration and the retained set; history.log gets one line per run.
#  * Retention prunes legacy nest-*.dump files and nest-*.dir directories.
#
# Restore (same pattern, no secrets):
#   docker run --rm --init --pull never --network container:nest-pg \
#     -v /var/backups/nest-pg:/backup:ro postgres:16 \
#     pg_restore -h 127.0.0.1 -U nest -d nest --no-owner -j 4 /backup/nest-YYYY-MM-DDTHHMMZ.dir
set -uo pipefail

DEST=${NEST_DUMP_DEST:-/var/backups/nest-pg}
CONTAINER=${NEST_PG_CONTAINER:-nest-pg}
IMAGE=${NEST_DUMP_IMAGE:-postgres:16}          # pin to the server's major
DB=${NEST_PG_DB:-nest}
DBUSER=${NEST_PG_USER:-nest}
JOBS=${NEST_DUMP_JOBS:-3}                      # parallel COPY workers (each is a backend; 2 if the tail suffers)
COMPRESS=${NEST_DUMP_COMPRESS:-zstd:3}         # PG16 pg_dump: gzip|lz4|zstd[:level]
CPUS=${NEST_DUMP_CPUS:-3}                      # cgroup CPU cap for the compressor container
RETAIN=${NEST_DUMP_RETAIN:-2}
EARLIEST=${NEST_DUMP_EARLIEST:-00:30}          # UTC HH:MM — refuse to start before this
DEADLINE=${NEST_DUMP_DEADLINE:-05:45}          # UTC HH:MM — killed here, ahead of the 06:00Z band
HEADROOM_FACTOR=${NEST_DUMP_HEADROOM:-13}      # tenths: need 1.3x the newest dump free
LAG_URL=${NEST_DUMP_LAG_URL:-http://127.0.0.1:9090/warroom.json}
MAX_EXPLORER_LAG=${NEST_DUMP_MAX_EXPLORER_LAG:-5000}
LAG_WAIT_MAX=${NEST_DUMP_LAG_WAIT_MAX:-1800}   # seconds to wait for the tail, fail-open
LOCK=${NEST_DUMP_LOCK:-/run/lock/nest-pg-dump.lock}
RUN_NAME=nest-pg-dump-run                      # the handle every cleanup path uses to reach the container
STOP_GRACE=30                                  # seconds `docker stop` gives pg_dump to cancel its backends before SIGKILL

STAMP="$DEST/last-dump.json"
HISTORY="$DEST/history.log"
HOST=$(hostname -s)
OUT_PATH=""

mkdir -p "$DEST"
started=$(date -u -Is)
started_s=$(date -u +%s)
today=$(date -u +%F)
earliest_s=$(date -u -d "$today $EARLIEST UTC" +%s)
deadline_s=$(date -u -d "$today $DEADLINE UTC" +%s)
deadline_iso=$(date -u -Is -d "@$deadline_s")
partial="$DEST/.${DB}.dir.partial"
out="$DEST/${DB}-$(date -u +%FT%H%MZ).dir"

retained_json() {  # newest first, as a JSON string list
  find "$DEST" -maxdepth 1 \( -name "${DB}-*.dir" -o -name "${DB}-*.dump" \) -printf '%T@ %f\n' 2>/dev/null \
    | sort -rn | cut -d' ' -f2- | sed 's/.*/"&"/' | paste -sd, -
}

record() {  # status exitCode detail [bytes] [tocEntries]
  local detail=${3//\"/\'}; detail=${detail//\\/\/}
  local now_s; now_s=$(date -u +%s)
  local free_b; free_b=$(( $(df -Pk "$DEST" | awk 'NR==2 {print $4}') * 1024 ))
  local tmp="$STAMP.tmp.$$"
  cat > "$tmp" <<JSON
{
  "schemaVersion": 2,
  "status": "$1",
  "exitCode": $2,
  "detail": "$detail",
  "path": "$OUT_PATH",
  "format": "directory",
  "compression": "$COMPRESS",
  "jobs": $JOBS,
  "bytes": ${4:-0},
  "tocEntries": ${5:-0},
  "startedAt": "$started",
  "finishedAt": "$(date -u -Is)",
  "seconds": $(( now_s - started_s )),
  "deadlineAt": "$deadline_iso",
  "database": "$DB",
  "container": "$CONTAINER",
  "host": "$HOST",
  "retained": [$(retained_json)],
  "freeBytesAfter": $free_b
}
JSON
  chmod 0644 "$tmp" && mv -f "$tmp" "$STAMP"
  printf '%s %s rc=%s seconds=%s bytes=%s %s\n' "$(date -u -Is)" "$1" "$2" "$(( now_s - started_s ))" "${4:-0}" "$detail" >> "$HISTORY"
}

# The docker CLI is only a client: when it dies (timeout's --kill-after, a
# systemd SIGKILL) the container and its pg_dump backends keep running. Every
# exit path therefore stops the container BY NAME. docker stop = SIGTERM to
# PID 1 (tini, --init) -> pg_dump cancels its worker backends and exits;
# SIGKILL after STOP_GRACE. Both calls are bounded so a wedged daemon cannot
# eat the unit's TimeoutStopSec.
stop_run() {
  timeout 60 docker stop -t "$STOP_GRACE" "$RUN_NAME" >/dev/null 2>&1 || true
  timeout 20 docker rm -f "$RUN_NAME" >/dev/null 2>&1 || true
}
cleanup_partial() {
  stop_run
  [ -d "$partial" ] && rm -rf -- "$partial"
  return 0
}
fail() { echo "nest-pg-dump FAIL: $1" >&2; cleanup_partial; record failed 1 "$1"; exit 1; }
skip() { echo "nest-pg-dump SKIP: $1" >&2; record skipped 0 "$1"; exit 0; }
# Fires promptly on SIGTERM/SIGINT because the long children below are started
# with & and awaited with `wait` (bash defers traps while a foreground child
# runs). Order: stop the container, drop the partial, record, exit.
dump_pid=""
on_signal() {
  echo "nest-pg-dump: terminated — stopping $RUN_NAME" >&2
  cleanup_partial
  [ -n "$dump_pid" ] && wait "$dump_pid" 2>/dev/null   # timeout/docker-run collapse once the container is gone
  record failed 143 "terminated by signal"
  exit 143
}
trap on_signal TERM INT

# Single instance: the timer and a manual run must never overlap.
exec 9>"$LOCK"
flock -n 9 || skip "another nest-pg-dump holds $LOCK"

# Start window [EARLIEST, DEADLINE) UTC. A Persistent= catch-up after a reboot
# at, say, 08:00Z lands inside the host-snapshot band and is refused.
now_s=$(date -u +%s)
[ "$now_s" -ge "$earliest_s" ] || skip "start $(date -u +%H:%MZ) is before the earliest start ${EARLIEST}Z"
[ "$now_s" -lt "$deadline_s" ]  || skip "start $(date -u +%H:%MZ) is past the ${DEADLINE}Z deadline (06:00-10:00Z is the heal + host-snapshot band)"

# Preconditions: server up, image present, same major (pg_dump must match the server).
docker inspect -f '{{.State.Running}}' "$CONTAINER" 2>/dev/null | grep -qx true \
  || fail "container $CONTAINER is not running"
docker image inspect "$IMAGE" >/dev/null 2>&1 \
  || fail "image $IMAGE is not present locally (pull it by hand; the dump never pulls)"
server_major=$(docker exec "$CONTAINER" psql -U "$DBUSER" -d "$DB" -tAXc "SHOW server_version_num" 2>/dev/null | cut -c1-2)
client_major=$(docker run --rm --pull never "$IMAGE" pg_dump --version 2>/dev/null | grep -oE '[0-9]+' | head -1)
[ -n "$server_major" ] && [ "$server_major" = "$client_major" ] \
  || fail "pg_dump major ${client_major:-?} != server major ${server_major:-?} (pin NEST_DUMP_IMAGE to the server's major)"

# Live-tail courtesy (fail-open): wait, bounded, while the explorer is far behind.
waited=0
while [ "$waited" -lt "$LAG_WAIT_MAX" ]; do
  lag=$(curl -s -m 8 "$LAG_URL" 2>/dev/null | python3 -c '
import json,sys
try:
    d=json.load(sys.stdin); v=d.get("explorer",{}).get("lag"); print(int(v) if v is not None else -1)
except Exception:
    print(-1)' 2>/dev/null)
  case "$lag" in ''|*[!0-9-]*) lag=-1;; esac
  if [ "$lag" -lt 0 ] || [ "$lag" -le "$MAX_EXPLORER_LAG" ]; then break; fi
  [ $(( deadline_s - $(date -u +%s) )) -gt 5400 ] || break   # keep >= 90 min of budget
  echo "nest-pg-dump: explorer lag $lag > $MAX_EXPLORER_LAG — waiting 300s (waited ${waited}s)" >&2
  sleep 300 & wait $!; waited=$(( waited + 300 ))   # background + wait: a SIGTERM here is not deferred for five minutes
done

# Space guard: 1.3x the newest dump, or 40G on a first run.
prev_b=0
newest=$(find "$DEST" -maxdepth 1 \( -name "${DB}-*.dir" -o -name "${DB}-*.dump" \) -printf '%T@ %p\n' 2>/dev/null \
  | sort -rn | head -1 | cut -d' ' -f2-)
[ -n "$newest" ] && prev_b=$(du -sb -- "$newest" | cut -f1)
need_kb=$(( prev_b > 0 ? prev_b / 1024 * HEADROOM_FACTOR / 10 : 40 * 1024 * 1024 ))
free_kb=$(df -Pk "$DEST" | awk 'NR==2 {print $4}')
[ "$free_kb" -ge "$need_kb" ] \
  || fail "insufficient space: ${free_kb}K free, need ~${need_kb}K (grow the disk or lower NEST_DUMP_RETAIN)"

# The dump. Budget = whatever is left before the clock deadline, minus a minute.
cleanup_partial
budget=$(( deadline_s - $(date -u +%s) - 60 ))
[ "$budget" -gt 600 ] || skip "less than 10 minutes left before the ${DEADLINE}Z deadline"
echo "nest-pg-dump: start $(date -u -Is) jobs=$JOBS compress=$COMPRESS cpus=$CPUS budget=${budget}s deadline=$deadline_iso"

# Background + wait, not a foreground child (see on_signal); --name is how the
# trap and cleanup_partial reach the container once the CLI is gone.
timeout --signal=TERM --kill-after=60 "$budget" \
  docker run --rm --init --pull never --name "$RUN_NAME" \
    --network "container:$CONTAINER" --cpus "$CPUS" \
    -v "$DEST:/backup" \
    "$IMAGE" pg_dump -h 127.0.0.1 -U "$DBUSER" -d "$DB" \
      -Fd -j "$JOBS" --compress="$COMPRESS" --lock-wait-timeout=120s \
      -f "/backup/$(basename "$partial")" &
dump_pid=$!
wait "$dump_pid"; rc=$?
dump_pid=""
[ $rc -eq 0 ] || fail "pg_dump exited $rc (124 = hit the ${DEADLINE}Z clock deadline; 1 after 'could not obtain lock on relation' = a schema-changing deploy ran during the dump, see scripts/ops/README.md; journalctl -u nest-pg-dump has pg_dump's stderr)"
[ -s "$partial/toc.dat" ] || fail "no toc.dat in the dump directory"

# Validate: pg_restore -l reads only the TOC. Then promote atomically.
toc_entries=$(docker run --rm --pull never -v "$DEST:/backup:ro" "$IMAGE" \
  pg_restore -l "/backup/$(basename "$partial")" 2>/dev/null | grep -c '^[0-9]')
[ "${toc_entries:-0}" -gt 0 ] || fail "pg_restore -l could not read the TOC"
mv -- "$partial" "$out" || fail "could not rename the finished dump"
OUT_PATH="$out"
bytes=$(du -sb -- "$out" | cut -f1)

# Retention: keep the RETAIN newest (legacy .dump files and .dir directories alike).
find "$DEST" -maxdepth 1 \( -name "${DB}-*.dir" -o -name "${DB}-*.dump" \) -printf '%T@ %p\n' \
  | sort -rn | tail -n +$(( RETAIN + 1 )) | cut -d' ' -f2- \
  | while read -r old; do
      case "$old" in "$DEST/${DB}-"*) rm -rf -- "$old" && echo "nest-pg-dump: pruned $old";; esac
    done

record ok 0 "$out" "$bytes" "$toc_entries"
echo "nest-pg-dump OK: $out ($(numfmt --to=iec "$bytes"), $(( $(date -u +%s) - started_s ))s, $toc_entries TOC entries)"

#!/usr/bin/env bash
# Explorer Plan A deploy guard (amendment A4; reviews back-1, back-2, book-3, book-4).
#
# Installs as ~/plan-a-guard.sh on box B (the dev user, 0755), outside every
# checkout, so no commit it refuses can remove or change it. It decides
# whether ONE commit may be built and deployed, before anything is built:
#
#   bash ~/plan-a-guard.sh <repo> <commit>        exit 0: it may deploy; 1: refused
#   bash ~/plan-a-guard.sh --post-merge <repo>    first line of <repo>/.git/hooks/post-merge
#
# While logs, token_transfers, native_transfers and transactions are all plain
# tables with no cutover CHECK, every commit may deploy. Once any of them is
# RANGE-partitioned or carries <table>_legacy_range, the commit must carry all
# of these in its git-tracked files (never in a dist/ directory, where tsc
# keeps the outputs of deleted sources and an old build would pass):
#   - backend/db/postgres/schema-explorer.sql declaring the four tables as
#     PARTITION BY RANGE (block_number) parents: PR-3's boot DDL. An older
#     file makes the explorer crash-loop on the partitioned parents;
#   - backend/src/services/ExplorerPartitionManager.ts: PR-3's stale-CHECK
#     guard, create-ahead and retirement. Without it a cutover CHECK stops the
#     explorer once the head reaches C;
#   - the string explorer-storage/2 in backend/src/monitoring/RoleRosterReporter.ts:
#     PR-1's shape-agnostic writes and counts and PR-2's retention floors.
#
# The catalog is read with `docker exec nest-pg psql` (box B). Two knobs, for
# where that read cannot run and for tests:
#   PLAN_A_GUARD_STATE="<partitioned> <constrained>"  replaces the read;
#   PLAN_A_GUARD_FORCE=refuse                         refuses any commit, to test the wiring.
#
# --post-merge checks HEAD after a merge into a live checkout. On a refusal it
# moves the checkout back to ORIG_HEAD with `git reset --keep` (local changes
# are kept, or the reset refuses), touches backend/dist/index.js so that src is
# not newer than the build still in dist/ (assertDistFresh), and exits 1, which
# the hook takes as "do not rebuild".
#
# Tests: backend/src/database/planAShellScripts.test.ts runs this file against a
# scratch git repository.
set -u

TABLES="logs token_transfers native_transfers transactions"
STATE_SQL="SELECT (SELECT count(*) FROM pg_class c WHERE c.relkind = 'p' AND c.oid IN (to_regclass('public.logs'), to_regclass('public.token_transfers'), to_regclass('public.native_transfers'), to_regclass('public.transactions'))) || ' ' || (SELECT count(*) FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid WHERE k.contype = 'c' AND k.conname = c.relname || '_legacy_range' AND c.oid IN (to_regclass('public.logs'), to_regclass('public.token_transfers'), to_regclass('public.native_transfers'), to_regclass('public.transactions')))"

say() { printf 'PLAN_A_GUARD: %s\n' "$*"; }

usage() {
  echo "usage: plan-a-guard.sh <repo> <commit> | --post-merge <repo>" >&2
  exit 2
}

# "<partitioned> <constrained>": how many of the four tables are RANGE-partitioned, and how many carry <table>_legacy_range.
read_state() {
  if [ -n "${PLAN_A_GUARD_STATE:-}" ]; then
    printf '%s\n' "$PLAN_A_GUARD_STATE"
    return 0
  fi
  docker exec -i nest-pg psql -U nest -d nest -tAX -v ON_ERROR_STOP=1 -c "$STATE_SQL" </dev/null
}

# One line per PR-1..PR-3 marker the commit lacks; nothing when it has them all.
missing_markers() {
  local repo=$1 sha=$2 schema t
  schema=$(git -C "$repo" show "$sha:backend/db/postgres/schema-explorer.sql" 2>/dev/null | sed 's/--.*$//' | tr -d '\r' | tr '\n' ' ')
  for t in $TABLES; do
    if ! printf '%s' "$schema" | grep -qE "CREATE TABLE IF NOT EXISTS $t \([^;]*\) *PARTITION BY RANGE \(block_number\);"; then
      echo "backend/db/postgres/schema-explorer.sql does not declare $t as a PARTITION BY RANGE (block_number) parent (PR-3)"
    fi
  done
  git -C "$repo" cat-file -e "$sha:backend/src/services/ExplorerPartitionManager.ts" 2>/dev/null ||
    echo "backend/src/services/ExplorerPartitionManager.ts is missing (PR-3)"
  git -C "$repo" show "$sha:backend/src/monitoring/RoleRosterReporter.ts" 2>/dev/null | grep -qF 'explorer-storage/2' ||
    echo "backend/src/monitoring/RoleRosterReporter.ts does not advertise explorer-storage/2 (PR-1, PR-2)"
}

guard() {
  local repo=$1 rev=$2 sha short st parts checks missing
  sha=$(git -C "$repo" rev-parse -q --verify "$rev^{commit}" 2>/dev/null) || {
    say "refusing: $rev is not a commit in $repo"
    return 1
  }
  short=${sha:0:12}
  if [ "${PLAN_A_GUARD_FORCE:-}" = refuse ]; then
    say "refusing $short (PLAN_A_GUARD_FORCE=refuse: a wiring test; nothing was built)"
    return 1
  fi
  st=$(read_state) || {
    say "cannot read the catalog (docker exec nest-pg psql); refusing $short"
    return 1
  }
  st=$(printf '%s' "$st" | tr -d '\r' | tr -s ' ')
  parts=${st%% *}
  checks=${st##* }
  case "$parts$checks" in
    '' | *[!0-9]*)
      say "unexpected catalog answer \"$st\"; refusing $short"
      return 1
      ;;
  esac
  if [ "$parts" -eq 0 ] && [ "$checks" -eq 0 ]; then
    say "ok $short: the history tables are plain, with no cutover CHECK"
    return 0
  fi
  missing=$(missing_markers "$repo" "$sha")
  if [ -n "$missing" ]; then
    say "refusing $short: $parts history table(s) partitioned and $checks carrying a cutover CHECK, and this commit lacks:"
    printf '%s\n' "$missing" | sed 's/^/PLAN_A_GUARD:   - /'
    if [ "$parts" -eq 0 ]; then
      say "  only CHECKs exist: if this rollback is meant, run the cutover's abort --table all --write first"
    fi
    return 1
  fi
  say "ok $short: $parts partitioned, $checks with a cutover CHECK; the commit carries PR-1 to PR-3"
  return 0
}

post_merge() {
  local repo=$1
  if guard "$repo" HEAD; then
    return 0
  fi
  if ! git -C "$repo" rev-parse -q --verify ORIG_HEAD >/dev/null 2>&1; then
    say "no ORIG_HEAD to go back to: $repo holds a commit this guard refuses; do not build or restart from it"
    return 1
  fi
  if git -C "$repo" reset -q --keep ORIG_HEAD; then
    [ -f "$repo/backend/dist/index.js" ] && touch "$repo/backend/dist/index.js"
    say "$repo is back at ORIG_HEAD $(git -C "$repo" rev-parse --short HEAD); nothing was rebuilt; backend/dist still holds the running build"
  else
    say "git reset --keep ORIG_HEAD failed (local changes in the way): $repo holds a commit this guard refuses; do not build or restart from it; repair by hand (runbook §7)"
  fi
  return 1
}

case "${1:-}" in
  --post-merge)
    [ $# -eq 2 ] || usage
    post_merge "$2"
    exit $?
    ;;
  '' | -h | --help) usage ;;
  *)
    [ $# -eq 2 ] || usage
    guard "$1" "$2"
    exit $?
    ;;
esac

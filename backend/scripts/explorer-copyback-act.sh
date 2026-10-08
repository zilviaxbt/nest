#!/usr/bin/env bash
# Explorer Plan A copy-back, the act of runbook paste F2 (amendment A3; reviews
# book-1, book-2, back-5, book-9). Run from backend/, detached by the paste:
#
#   setsid nohup bash scripts/explorer-copyback-act.sh "<PLAN>" > ~/explorer-copyback.log 2>&1 < /dev/null &
#
# <PLAN> is the PLAN=... value the copyback report (paste F1) printed, e.g.
# transactions@84000000,logs@84000000: the act runs on exactly those tables,
# and the script refuses if a table's C differs. In order:
#   1. it refuses while the nightly dump service is active;
#   2. the pre-stop check, `copyback --plan P --phase swap,suffix` (a dry run),
#      must exit 0, or the explorer is never stopped;
#   3. pm2 stop nest-explorer;
#   4. `copyback --plan P --phase swap,suffix --write`, which waits up to 60 s
#      for the explorer's sessions to end;
#   5. exit 11 from it means a table is swapped back with its suffix not copied:
#      the explorer stays stopped (its consumers would pass the missing rows)
#      and this script exits 11; run F2 again with the same PLAN to resume.
#      On any other exit nothing is left half rolled back: pm2 start nest-explorer;
#   6. after exit 0, or 1 (a later table refused, its earlier ones done), the
#      background copy `copyback --plan P --phase rest --write`, which copies
#      [C, S) for the tables swapped back, skips the others and then turns
#      pruning back on. Exit 10 (nothing changed) ends here.
# Re-running it with the same PLAN resumes: a table already swapped back is not
# swapped again, a suffix already copied is not copied again.
#
# Tests: src/database/planAShellScripts.test.ts runs this file with stub
# pm2, systemctl and node.
set -u

PLAN="${1:-}"
CUTOVER="scripts/explorer-partition-cutover.mjs"
say() { printf '[%s] %s\n' "$(date -u +%H:%M:%SZ)" "$*"; }

case "$PLAN" in
  "" | __SET_ME__) say "ABORT: no plan: copy the PLAN=... value the copyback report (paste F1) printed"; exit 2 ;;
esac
say "copy-back act for PLAN=$PLAN"

if systemctl is-active --quiet nest-pg-dump.service; then
  say "ABORT: the nightly dump is running; the explorer was not stopped"
  exit 1
fi

say "pre-stop check (a dry run; the explorer is still running):"
if ! node "$CUTOVER" copyback --plan "$PLAN" --phase swap,suffix; then
  say "ABORT: the pre-stop check refused (above); the explorer was not stopped"
  exit 1
fi

say "pm2 stop nest-explorer"
if ! pm2 stop nest-explorer; then
  say "ABORT: pm2 stop nest-explorer failed; nothing was swapped"
  exit 1
fi

say "swap and suffix (explorer stopped):"
node "$CUTOVER" copyback --plan "$PLAN" --phase swap,suffix --write
rc=$?
if [ "$rc" -eq 11 ]; then
  say "EXPLORER LEFT STOPPED (exit 11): a table is swapped back and its suffix is not copied yet."
  say "Resume: run paste F2 again with the same PLAN. Do not start the explorer, and do not deploy, until it ends with exit 0."
  exit 11
fi

say "pm2 start nest-explorer (swap and suffix exit $rc)"
pm2 start nest-explorer || say "WARNING: pm2 start nest-explorer failed: start it by hand"

case "$rc" in
  0 | 1) ;;
  10) say "nothing changed (exit 10): no table was swapped back"; exit 10 ;;
  *) say "exit $rc: nothing is left half rolled back; read the lines above"; exit "$rc" ;;
esac

say "rest: [C, S) in the background, behind the explorer and DEX lag gates; then pruning back on:"
node "$CUTOVER" copyback --plan "$PLAN" --phase rest --write
rest=$?
say "rest exit $rest"
if [ "$rc" -ne 0 ]; then
  say "swap and suffix exited $rc: a table of the plan was not rolled back (see above); run F1 for it again later"
  exit "$rc"
fi
exit "$rest"

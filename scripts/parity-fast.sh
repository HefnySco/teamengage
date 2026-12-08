#!/usr/bin/env bash
# The fast parity gate — typecheck, lint and the unit tests related to the
# changed files. No build, no characterization, no e2e: the full gate is
# `npm run parity` (kernel changes and the nightly schedule).
#
# Related tests: `vitest run --changed <base>` where base is the merge-base
# of HEAD with the default branch. --changed covers the committed branch
# delta, staged, unstaged and untracked files, so one command sees the whole
# working state. The fast gate never skips tests silently: when no base is
# found (detached HEAD, no remote), or when --changed finds no related test
# files (clean checkout, docs-only change), the full unit suite runs
# instead. Every summary line names how many test files ran; a unit part
# that ran zero test files is a FAIL, never a pass.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$HERE"

FAILED=0
declare -a SUMMARY=()

files_word() {
  [ "$1" = "1" ] && printf 'test file' || printf 'test files'
}

run_part() {
  local name="$1" files="$2"; shift 2
  printf '\n=== parity-fast: %s ===\n' "$name"
  if "$@"; then
    SUMMARY+=("PASS $name ($files $(files_word "$files"))")
  else
    SUMMARY+=("FAIL $name ($files $(files_word "$files"))")
    FAILED=1
  fi
}

# --- unit tests -------------------------------------------------------------
# vitest output is captured so the run can be judged on what ran, not only
# on the exit code: `--changed` with an empty related set exits 0 after
# printing "No test files found".

UNIT_OUT=""

run_unit_capture() {
  UNIT_OUT="$(npx vitest run "$@" --exclude 'test/characterization/**' 2>&1)"
  return $?
}

unit_files_total() {
  local line
  line="$(grep -E 'Test Files' <<<"$UNIT_OUT" | tail -n1)"
  sed -nE 's/.*\(([0-9]+)\).*/\1/p' <<<"$line" | grep -oE '[0-9]+' | tail -n1
}

unit_has_tests() {
  local total
  total="$(unit_files_total)"
  [ -n "$total" ] && [ "$total" != "0" ] && ! grep -q 'No test files found' <<<"$UNIT_OUT"
}

run_part typecheck 0 npm run typecheck
run_part lint      0 npm run lint

BASE=""
for ref in origin/HEAD origin/master origin/main master main; do
  if git rev-parse --verify --quiet "$ref" >/dev/null; then
    BASE="$(git merge-base HEAD "$ref" 2>/dev/null || true)"
    [ -n "$BASE" ] && break
  fi
done

UNIT_STATUS=0
if [ -n "$BASE" ]; then
  printf 'parity-fast: changed-files base %s\n' "$BASE"
  run_unit_capture --changed "$BASE" || UNIT_STATUS=$?
  if ! unit_has_tests; then
    printf 'parity-fast: --changed found no related test files — running the full unit suite\n'
    printf '%s\n' "$UNIT_OUT"
    run_unit_capture || UNIT_STATUS=$?
  fi
else
  printf 'parity-fast: no merge base found — running the full unit suite\n'
  run_unit_capture || UNIT_STATUS=$?
fi
printf '%s\n' "$UNIT_OUT"
UNIT_FILES="$(unit_files_total)"
UNIT_FILES="${UNIT_FILES:-0}"

printf '\n=== parity-fast: unit ===\n'
if [ "$UNIT_STATUS" = "0" ] && [ "$UNIT_FILES" != "0" ]; then
  SUMMARY+=("PASS unit ($UNIT_FILES $(files_word "$UNIT_FILES"))")
else
  SUMMARY+=("FAIL unit ($UNIT_FILES $(files_word "$UNIT_FILES"))")
  FAILED=1
fi

printf '\n=== parity-fast summary ===\n'
printf '%s\n' "${SUMMARY[@]}"

exit "$FAILED"

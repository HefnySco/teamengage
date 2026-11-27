#!/usr/bin/env bash
# The parity gate — one command that proves a kernel change loses no feature.
# Runs typecheck, lint, unit tests, characterization tests, build and the e2e
# harness, then prints one PASS/FAIL line per part. Exits non-zero when any
# part fails; the summary names every failed part.
#
# Optional git pre-push hook (scripts/pre-push) runs this same gate:
#   cp scripts/pre-push "$(git rev-parse --git-path hooks)/pre-push"
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$HERE"

FAILED=0
BUILD_OK=0
declare -a SUMMARY=()

run_part() {
  local name="$1"; shift
  printf '\n=== parity: %s ===\n' "$name"
  if "$@"; then
    SUMMARY+=("PASS $name")
    [ "$name" = "build" ] && BUILD_OK=1
  else
    SUMMARY+=("FAIL $name")
    FAILED=1
  fi
}

run_part typecheck       npm run typecheck
run_part lint            npm run lint
run_part unit            npx vitest run --exclude 'test/characterization/**'
run_part characterization npx vitest run test/characterization
run_part build           npm run build

# e2e needs the built daemon (dist/daemon/main.js) — a failed build makes its
# result meaningless, so report it as skipped instead of running stale code.
if [ "$BUILD_OK" = "1" ]; then
  run_part e2e npm run test:e2e
else
  SUMMARY+=("SKIP e2e (build failed)")
fi

printf '\n=== parity summary ===\n'
printf '%s\n' "${SUMMARY[@]}"

exit "$FAILED"

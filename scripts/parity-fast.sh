#!/usr/bin/env bash
# The fast parity gate — typecheck, lint and the unit tests related to the
# changed files. No build, no characterization, no e2e: the full gate is
# `npm run parity` (kernel changes and the nightly schedule).
#
# Related tests: `vitest run --changed <base>` where base is the merge-base
# of HEAD with the default branch. --changed covers the committed branch
# delta, staged, unstaged and untracked files, so one command sees the whole
# working state. When no base is found (detached HEAD, no remote) the full
# unit suite runs instead — the fast gate never skips tests silently.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$HERE"

FAILED=0
declare -a SUMMARY=()

run_part() {
  local name="$1"; shift
  printf '\n=== parity-fast: %s ===\n' "$name"
  if "$@"; then
    SUMMARY+=("PASS $name")
  else
    SUMMARY+=("FAIL $name")
    FAILED=1
  fi
}

run_part typecheck npm run typecheck
run_part lint      npm run lint

BASE=""
for ref in origin/HEAD origin/master origin/main master main; do
  if git rev-parse --verify --quiet "$ref" >/dev/null; then
    BASE="$(git merge-base HEAD "$ref" 2>/dev/null || true)"
    [ -n "$BASE" ] && break
  fi
done

if [ -n "$BASE" ]; then
  printf 'parity-fast: changed-files base %s\n' "$BASE"
  run_part unit npx vitest run --changed "$BASE" --exclude 'test/characterization/**'
else
  printf 'parity-fast: no merge base found — running the full unit suite\n'
  run_part unit npx vitest run --exclude 'test/characterization/**'
fi

printf '\n=== parity-fast summary ===\n'
printf '%s\n' "${SUMMARY[@]}"

exit "$FAILED"

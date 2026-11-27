#!/usr/bin/env bash
# Manage the teamengaged systemd user service (Linux).
# Usage: scripts/service.sh install|restart|stop|status|uninstall|reset [--env live|test] [--seed N] [--size small|large]
#
# --env test installs a second daemon (teamengaged-test) bound to TE_PORT 4848
# with TEAMENGAGE_HOME=~/.teamengage-test, serving a generated fake workspace
# at ~/te-test-workspace. Every fake repo's only remote is a local bare repo
# under ~/.teamengage-test/remotes — `te sync` can never reach a real remote.
# The real daemon on 4747 and ~/.teamengage are never touched.
set -euo pipefail

UNIT_DIR="$HOME/.config/systemd/user"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NODE_BIN="$(command -v node)"

ENV_NAME="live"
SEED="7"
SIZE="small"
REST=()
while [ $# -gt 0 ]; do
  case "$1" in
    --env)    ENV_NAME="${2:?--env needs a name (live|test)}"; shift 2 ;;
    --env=*)  ENV_NAME="${1#--env=}"; shift ;;
    --seed)   SEED="${2:?--seed needs an integer}"; shift 2 ;;
    --seed=*) SEED="${1#--seed=}"; shift ;;
    --size)   SIZE="${2:?--size needs small|large}"; shift 2 ;;
    --size=*) SIZE="${1#--size=}"; shift ;;
    *)        REST+=("$1"); shift ;;
  esac
done
ACTION="${REST[0]:-}"

case "$ENV_NAME" in
  live)
    TE_HOME="$HOME"
    UNIT_NAME="teamengaged"
    ;;
  test)
    TE_HOME="$HOME/.teamengage-test"
    WS_ROOT="$HOME/te-test-workspace"
    REMOTES="$TE_HOME/remotes"
    UNIT_NAME="teamengaged-test"
    PORT=4848
    ;;
  *) echo "service.sh: unknown env '$ENV_NAME' (live|test)" >&2; exit 1 ;;
esac
UNIT="$UNIT_DIR/$UNIT_NAME.service"
DAEMON_JSON="$TE_HOME/.teamengage/daemon.json"

# `te` against this environment's home (and port, for a daemon it spawns)
te() {
  if [ "$ENV_NAME" = "test" ]; then
    TEAMENGAGE_HOME="$TE_HOME" TE_PORT="$PORT" "$NODE_BIN" "$HERE/dist/cli/main.js" "$@"
  else
    "$NODE_BIN" "$HERE/dist/cli/main.js" "$@"
  fi
}

stop_spawned() {
  # Stop a daemon that was auto-spawned by a `te` command, so the service
  # can take the port.
  [ -f "$DAEMON_JSON" ] || return 0
  local pid
  pid="$(node -e "console.log(JSON.parse(require('fs').readFileSync('$DAEMON_JSON','utf8')).pid)" 2>/dev/null || true)"
  [ -n "${pid:-}" ] && kill "$pid" 2>/dev/null || true
  sleep 1
}

write_unit() {
  mkdir -p "$UNIT_DIR"
  {
    echo "[Unit]"
    echo "Description=TeamEngage daemon$([ "$ENV_NAME" = "test" ] && echo " (test environment)")"
    echo
    echo "[Service]"
    if [ "$ENV_NAME" = "test" ]; then
      echo "Environment=TEAMENGAGE_HOME=$TE_HOME"
      echo "Environment=TE_PORT=$PORT"
      echo "Environment=TE_ENV=test"
    fi
    echo "ExecStart=$NODE_BIN $HERE/dist/daemon/main.js"
    echo "Restart=on-failure"
    echo
    echo "[Install]"
    echo "WantedBy=default.target"
  } > "$UNIT"
}

# One git repo whose only remote is a local bare repo — the repo exists purely
# so `te sync` has something to push that can never leave this machine.
seed_repo() { # <dir> <remote name>
  local repo="$1" name="$2" bare="$REMOTES/$2.git"
  git -C "$repo" init -b main >/dev/null
  git -C "$repo" add -A
  git -C "$repo" -c user.name="teamengage test env" -c user.email="te-test@localhost" \
    commit -qm "fake workspace (seed $SEED)"
  [ -d "$bare" ] || git init --bare "$bare" >/dev/null
  git -C "$repo" remote remove origin 2>/dev/null || true
  git -C "$repo" remote add origin "$bare"
  git -C "$repo" push -qu origin main
}

make_test_workspace() {
  # the A2 generator writes a deterministic fake task folder
  (cd "$HERE" && npm run --silent fake-workspace -- --out "$WS_ROOT" --seed "$SEED" --size "$SIZE")

  # the fake_repo folder resource becomes the code repo `te sync` pushes;
  # sync_remotes pins every repo's allowed remote list to `origin` — which is
  # always a local bare repo here, so a real remote is never reachable
  (cd "$HERE" && "$NODE_BIN" --input-type=module -e '
import fs from "node:fs";
import YAML from "yaml";
const f = process.argv[1];
const w = YAML.parse(fs.readFileSync(f, "utf8"));
w.repos = ["fake_repo"];
w.sync_remotes = ["origin"];
w.ignore = [...new Set([...(w.ignore ?? []), "AGENTS.md", "CLAUDE.md"])];
fs.writeFileSync(f, YAML.stringify(w));
' "$WS_ROOT/.teamengage/workspace.yaml")

  mkdir -p "$REMOTES"
  seed_repo "$WS_ROOT" te-test-workspace
  seed_repo "$WS_ROOT/fake_repo" fake-repo
}

register_test_workspace() {
  # a "-test" machine name keeps claim holders distinct from the real env
  mkdir -p "$TE_HOME/.teamengage"
  [ -f "$TE_HOME/.teamengage/machine.yaml" ] ||
    printf 'name: %s-test\n' "$(hostname)" > "$TE_HOME/.teamengage/machine.yaml"
  te init --overlay --root "$WS_ROOT" --name fake_ws >/dev/null
}

wait_ready() {
  local i
  for i in $(seq 1 60); do
    curl -sf "http://127.0.0.1:$PORT/health" >/dev/null 2>&1 && return 0
    sleep 0.5
  done
  echo "service.sh: $UNIT_NAME did not answer on port $PORT" >&2
  return 1
}

# AGENTS.md/CLAUDE.md once the daemon is up — the generated snippet then
# carries this environment's real port
write_agent_files() {
  te agents-md > "$WS_ROOT/AGENTS.md"
  printf '@AGENTS.md\n' > "$WS_ROOT/CLAUDE.md"
  git -C "$WS_ROOT" add AGENTS.md CLAUDE.md
  git -C "$WS_ROOT" -c user.name="teamengage test env" -c user.email="te-test@localhost" \
    commit -qm "agent rule files" || true
  git -C "$WS_ROOT" push -q origin main || true
}

case "$ACTION" in
  install)
    [ -f "$HERE/dist/daemon/main.js" ] || {
      echo "no dist build — run npm run build first" >&2
      exit 1
    }
    stop_spawned
    if [ "$ENV_NAME" = "test" ]; then
      [ -d "$WS_ROOT/.teamengage" ] || make_test_workspace
      register_test_workspace
      write_unit
      systemctl --user daemon-reload
      systemctl --user enable --now "$UNIT_NAME" >/dev/null
      wait_ready
      write_agent_files
      echo "teamengaged-test installed and started on port $PORT"
      echo "  workspace: $WS_ROOT  remotes: $REMOTES"
      echo "  point te at it: eval \"\$(te env test)\""
    else
      write_unit
      systemctl --user daemon-reload
      systemctl --user enable --now "$UNIT_NAME"
      echo "teamengaged installed, enabled at login, and started"
    fi
    ;;
  reset)
    if [ "$ENV_NAME" != "test" ]; then
      echo "reset only exists for the test environment: $0 reset --env test [--seed N]" >&2
      exit 1
    fi
    systemctl --user stop "$UNIT_NAME" 2>/dev/null || true
    rm -rf "$WS_ROOT" "$TE_HOME"
    make_test_workspace
    register_test_workspace
    write_unit
    systemctl --user daemon-reload
    systemctl --user enable --now "$UNIT_NAME" >/dev/null
    wait_ready
    write_agent_files
    echo "teamengaged-test reset — new fake workspace at $WS_ROOT (seed $SEED, size $SIZE)"
    ;;
  uninstall)
    systemctl --user disable --now "$UNIT_NAME" 2>/dev/null || true
    stop_spawned
    rm -f "$UNIT"
    systemctl --user daemon-reload
    if [ "$ENV_NAME" = "test" ]; then
      rm -rf "$WS_ROOT" "$TE_HOME"
      echo "teamengaged-test removed — $TE_HOME and $WS_ROOT deleted"
    else
      echo "teamengaged removed — ~/.teamengage data kept"
    fi
    ;;
  restart)
    systemctl --user restart "$UNIT_NAME"
    echo "$UNIT_NAME restarted — run 'npm run ui' for a fresh login link"
    ;;
  stop)
    systemctl --user stop "$UNIT_NAME"
    ;;
  status)
    systemctl --user status "$UNIT_NAME"
    ;;
  *)
    echo "usage: $0 install|restart|stop|status|uninstall|reset [--env live|test] [--seed N] [--size small|large]" >&2
    exit 1
    ;;
esac

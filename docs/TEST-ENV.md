# TEST-ENV — a second TeamEngage deployment for fake tasks

The test environment runs a second `teamengaged` beside the real one, from the
same `dist/` build. It serves a generated fake workspace, so features can be
tried end to end without touching real tasks, real state or real git remotes.

| | real | test |
|---|---|---|
| systemd unit | `teamengaged` | `teamengaged-test` |
| port | 4747 (`DEFAULT_PORT`) | 4848 (`TE_PORT`) |
| state | `~/.teamengage` | `~/.teamengage-test/.teamengage` |
| workspace | the real task folder | `~/te-test-workspace` |
| remotes | real remotes | bare repos under `~/.teamengage-test/remotes` |
| web UI | normal | TEST banner |

`TEAMENGAGE_HOME` is a home override: state lands in
`$TEAMENGAGE_HOME/.teamengage`. `TE_PORT` is the port a spawned daemon binds.
`TE_ENV=test` (or a home dir ending in `-test`) marks the deployment — the
daemon reports `env:"test"` on `/health` and the web UI shows the TEST banner.

## Install

```bash
npm run build
scripts/service.sh install --env test            # optional: --seed N --size small|large
```

This:

1. generates the fake workspace with the A2 generator
   (`npm run fake-workspace -- --out ~/te-test-workspace`),
2. makes `~/te-test-workspace` and `~/te-test-workspace/fake_repo` git repos
   whose only remote is a local bare repo under `~/.teamengage-test/remotes`,
   and sets `repos:` + `sync_remotes: [origin]` in the fake `workspace.yaml`,
3. registers the workspace (`te init --overlay`) in the test home,
4. installs and starts the `teamengaged-test` user unit
   (`TEAMENGAGE_HOME`, `TE_PORT=4848`, `TE_ENV=test`),
5. writes `AGENTS.md`/`CLAUDE.md` in the workspace — the snippet carries port
   4848 because `te agents-md` asks the running daemon for its real port.

Check:

```bash
systemctl --user status teamengaged-test
curl -s http://127.0.0.1:4848/agent
```

The real daemon on 4747 and `~/.teamengage` stay untouched.

## Use

Point `te` and the MCP shim at the test daemon — either export the vars
yourself or let `te env` print them:

```bash
eval "$(te env test)"          # exports TEAMENGAGE_HOME + TE_PORT
te ls                          # lists only fake tasks
te sync                        # pushes only to ~/.teamengage-test/remotes
eval "$(te env live)"          # back to the real daemon
```

Web UI: `te ui` under the test env prints the login URL for port 4848; the
page carries a TEST banner. The browser cookie name carries the port
(`te_token_4747` or `te_token_4848`), so the real and test sessions stay
open side by side.

## Reset

A new fake workspace (new tasks, new tracking state, same unit and port):

```bash
scripts/service.sh reset --env test            # optional: --seed N --size large
```

## Remove

```bash
scripts/service.sh uninstall --env test
```

Stops and removes `teamengaged-test`, deletes `~/.teamengage-test` and
`~/te-test-workspace`. `scripts/service.sh uninstall` (no `--env`) removes the
real unit but keeps `~/.teamengage`.

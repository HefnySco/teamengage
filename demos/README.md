# TeamEngage demos

A demo is one folder under `demos/<name>/`. It is a complete workspace seed:

- `workspace.yaml` — the demo workspace config. `te demo` forces
  `autonomy: strict` in the copied workspace, so every approve and accept
  stays with the human.
- `items/` — the task, plan or pack document files of the demo.
- `packs/` — optional workspace packs. A pack at
  `packs/<pack>/pack.yaml` is resolved by the normal workspace pack loader.
- a seed repo — optional. Declare it as a git resource in `workspace.yaml`,
  for example `resources: { code: { kind: git, path: repo } }`. `te demo`
  runs `git init` in it after the copy when needed.
- `machine.example.yaml` — optional demo machine settings. `te demo` copies
  it as the first `machine.yaml` of the isolated demo instance.

Run a demo:

```bash
te demo --list
te demo tasks
te demo tasks --reset
```

`te demo <name>` copies `demos/<name>/` to
`~/.teamengage/demos/<name>/` and initialises the workspace as a git repo.
It creates a separate home for the demo daemon at
`~/.teamengage/demo-homes/<name>/`, registers only the demo workspace in
that home, and starts or reuses a `teamengaged` process on a port other
than 4747. It prints the team-page link and a `demo shell` export line.
Use that export line before running `te` commands against the demo.

`te demo --list` prints the available demos. When a demo instance is
running, its line also carries that instance's team-page link.

`--reset` deletes only that demo copy, creates it again, and restarts only
that demo instance. The command refuses names that leave
`~/.teamengage/demos/`. It writes nothing to the real
`~/.teamengage/workspaces.yaml` and never restarts or stops the real daemon.

Demo data is fictional. A demo never reuses the name of a real workspace:
if the workspace name in `workspace.yaml` is already registered at another
root, `te demo` refuses to replace it.

## Run one demo at a time — or several in parallel

Each demo is a self-contained daemon plus home. Starting, resetting or
stopping one never touches the others or the real daemon — run them alone
for a pitch, or start two or three at once for a side-by-side comparison.
Every demo keeps its own daemon home and its own port, so parallel runs do
not collide. One name still maps to one home: `te demo tasks` twice is one
instance, not two.

1. `te demo <name>` — start only that demo (safe to re-run).
   `te demo <name> --port 5600` — prefer a port of your choice instead of
   the derived one (useful when the default collides or you want a round
   number per terminal). If the port is taken the daemon binds a random
   free one — trust the `demo shell` line it prints, not your flag.
2. Paste the `demo shell` export it prints — it aims `te` at the demo
   daemon. Without it `te` talks to your real workspaces. The export is
   stable per demo (the port is derived from the name), so the blocks
   below work verbatim. The export is also what an agent shell needs —
   run it in any terminal where an agent or `te` should see the demo.
3. `te ui` — prints the team-page link; the token changes on every demo
   restart, so always take the fresh one.
4. Present — the steps live in `demos/<name>/SCRIPT.md`; the key commands
   are listed per demo below. A demo home holds exactly one workspace, so
   `--ws` is never needed.
5. `te demo <name> --reset` — fresh copy for the next run, only that demo.

### tasks — the agent floor (port 5059)

```bash
te demo tasks
export TEAMENGAGE_HOME="$HOME/.teamengage/demo-homes/tasks" TE_PORT=5059
te ui                                    # board link for the audience

te dispatch on --max 3                   # coders claim TD-0001..TD-0003 in parallel
# TD-0003 lands on your desk with a question — answer it on the board
# reviewers sign off; accept each card on your desk
te dispatch off

te demo tasks --reset                    # fresh run next time
```

### strategy — the company strategy tree (port 5336)

```bash
te demo strategy
export TEAMENGAGE_HOME="$HOME/.teamengage/demo-homes/strategy" TE_PORT=5336
te ui
```

"0 items" at startup is expected — the seeds live in type folders and the
board shows the full tree. Walk the org chart (`org` view: corporate,
two branches and a department, each with head, member count and
supervisors; eight people with job titles, managers and emails) then
ST-0001 → pillars → strategic goals → goals →
kpis → initiatives (agent vs human `executor:`). Branch goals carry `unit:`
and `contributes_to:` edges; `strategy?unit=ST-0602` shows one branch's
part. The live moments: the Gulf branch head approves drafted goal
ST-0304 (`as` its unit's approver — another unit's person is refused), and
the agent claims check-in ST-0500 while you accept it on the board:

```bash
cd ~/.teamengage/demos/strategy          # an agent session started here sees the demo
# have the agent claim ST-0500, record the check-in, submit — you accept it on the board

te demo strategy --reset
```

### pmo — the programme office (port 5071)

```bash
te demo pmo
export TEAMENGAGE_HOME="$HOME/.teamengage/demo-homes/pmo" TE_PORT=5071
te ui

te done PRJ-0002                         # the human passes the stage gate
# the due checkup CHK-0001 fires on the next sweep and spawns PM-0001
cd ~/.teamengage/demos/pmo               # an agent claims PM-0001 and writes the report
te validate                              # clean — no errors

te demo pmo --reset
```

### focus — one person's "what do I do now" (no agents)

```bash
te demo focus --reset
# run the printed demo shell export line, then:
te ui                                    # the Focus screen: capture box, Now? answer, focus mode
te now                                   # the one pick and the reason (ITM-0002 on the seed dates)
```

See [focus/README.md](focus/README.md) for the seed and the script.

### Stop one demo completely

There is no `--stop` flag — kill the demo instance's pid, or just
`--reset` it next time:

```bash
kill "$(node -p "require(process.env.TEAMENGAGE_HOME + '/daemon.json').pid")"
```

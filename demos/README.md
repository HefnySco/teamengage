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

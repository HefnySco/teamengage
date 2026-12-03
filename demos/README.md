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

Run a demo:

```bash
te demo --list
te demo tasks
te demo tasks --reset
```

`te demo <name>` copies `demos/<name>/` to
`~/.teamengage/demos/<name>/`, initialises the workspace as a git repo,
registers the workspace in `~/.teamengage/workspaces.yaml`, reloads the
daemon when the running daemon must pick up the workspace, and prints the
team-page link. `--reset` deletes only that demo copy and creates it again.
The command refuses names that leave `~/.teamengage/demos/`.

Demo data is fictional. A demo never reuses the name of a real workspace:
if the workspace name in `workspace.yaml` is already registered at another
root, `te demo` refuses to replace it.

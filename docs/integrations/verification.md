# One-prompt verification record — Antigravity and VS Code + Copilot

What is proven where, and what is not. Two kinds of evidence, kept
apart:

- **Automated** — reproducible on any machine, re-checkable: the
  isolated test `test/agent-setup.test.ts` and the `te setup` runs
  recorded below. These prove the install path and the wire — never
  that a real editor's agent read a task.
- **Real client** — a dated run inside the actual editor, with its
  agent and sign-in. A task read through the client is the only
  `connected` evidence. Neither client has one yet — see the per-client
  records.

## Environment

|             |                                                                                |
| ----------- | ------------------------------------------------------------------------------ |
| Host        | mhefnyDT                                                                        |
| OS          | Linux 7.0.0-44-generic (Wayland session)                                        |
| TeamEngage  | `te` 3.7.6 (`npm link` from this repo)                                          |
| VS Code     | 1.149.0 — installed; the Copilot Chat extension is **absent** from this install |
| Antigravity | 1.107.0 — installed; the agent's Google sign-in lives in the personal profile   |
| Date        | 2026-12-13                                                                      |

## The automated isolated test

`test/agent-setup.test.ts` (vitest — disposable homes and workspaces
only, never a real profile). Run it:

```bash
npx vitest run test/agent-setup.test.ts        # 6 tests
```

It covers, against the real client adapters and the real `te mcp`
entry point:

- apply merges the `teamengage` entry next to existing servers — a
  seeded comment and a foreign `filesystem` server survive;
- a second identical apply reports `'teamengage' already set` — no
  duplicate entry, no changed file;
- `--uninstall` restores the config file byte-for-byte and unlinks the
  `te-*` skills (Antigravity scope);
- a client setup cannot reach stops with a named next action — an
  unknown client reports `unsupported` plus the manual path, and
  `--profile human` is refused;
- the stdio handshake a client performs on launch: spawn
  `te mcp --profile coder` exactly as the registered entry does,
  `initialize`, `tools/list`, and `tools/call brief` on a sample task —
  the reply carries the task id and title, and the item stays
  `ready` with no claim file.

A green run here is **not** a client result — no editor, no agent and
no sign-in take part.

## Repeat setup and removal — recorded run, 2026-12-13

Real `te` 3.7.6 under a disposable `HOME` and a disposable workspace
(`/tmp/te0743-run-*`), with seeded configs carrying a comment and a
foreign `filesystem` server:

**VS Code + Copilot** (workspace scope → `.mcp.json`):

- `te setup --agent vscode-copilot --apply --yes` merged
  `{"command": "te", "args": ["mcp", "--profile", "coder"]}` next to
  `filesystem`; the comment survived. Result `user_action_required` —
  the client owns the server trust prompt and the reload.
- A second identical apply: `'teamengage' already set` — no duplicate.
- `te setup --agent vscode-copilot --check`: `configured` — the server
  is runnable; skills `unproven` (Copilot reads `AGENTS.md`), automation
  `unproven`. Neither is claimed.
- `--uninstall`: the entry removed and the file came back
  byte-identical — comment and `filesystem` intact. A backup sits under
  `~/.teamengage/setup-backups`.

**Antigravity IDE** (workspace scope → `.agents/`):

- `te setup --agent antigravity --apply --yes` merged the same entry
  into `.agents/mcp_config.json` and linked 11 `te-*` skills into
  `.agents/skills/`. Result `user_action_required` — the client owns
  the MCP Store refresh / a new agent session.
- A second identical apply: entry `already set`, all 11 links
  `already linked` — no duplicates.
- `te setup --agent antigravity --check`: `configured` — runnable once
  the client reloads; `workspace skills 11/11 linked`; proof inside the
  client named as still manual.
- `--uninstall`: entry removed, every link unlinked, the config file
  byte-identical afterwards.

**Restricted clients — setup stops with a precise next action:**

- `te setup --agent frobnicate-ide`: `unknown — no adapter and no
  documented setup`, `status: unsupported` — prints the server command,
  a paste-ready `mcpServers` block, `verify by hand` and the
  `curl http://127.0.0.1:4747/agent` fallback.
- `te setup --agent vscode-copilot --profile human`: refused —
  `'human' and 'full' grant powers setup never installs`.
- Both real applies above also stop at `user_action_required` and name
  the steps only the client can do (server trust prompt, window reload
  / MCP Store refresh).

## VS Code + Copilot — real-client record

| Field          | Value                                                                                            |
| -------------- | ------------------------------------------------------------------------------------------------ |
| Status         | **unverified — human test requested**                                                             |
| OS             | Linux 7.0.0-44-generic                                                                            |
| Client version | VS Code 1.149.0 (detected: `code` on PATH)                                                        |
| Blocker        | no Copilot Chat extension on this install — the agent needs a GitHub sign-in a disposable profile cannot have |
| Prompt         | the one-prompt in [vscode-copilot.md](vscode-copilot.md)                                          |
| Consent steps  | — pending                                                                                          |
| Reloads        | — pending                                                                                          |
| Task read      | — pending (task ID and title)                                                                      |

## Antigravity IDE — real-client record

| Field          | Value                                                                                            |
| -------------- | ------------------------------------------------------------------------------------------------ |
| Status         | **unverified — human test requested**                                                             |
| OS             | Linux 7.0.0-44-generic                                                                            |
| Client version | Antigravity 1.107.0 (detected: `antigravity` on PATH)                                             |
| Blocker        | the agent's Google sign-in lives in the personal profile — a disposable profile cannot run the agent |
| Prompt         | the one-prompt in [antigravity.md](antigravity.md)                                                |
| Consent steps  | — pending                                                                                          |
| Reloads        | — pending                                                                                          |
| Task read      | — pending (task ID and title)                                                                      |

## Human test — the steps that finish each record

For each client, in a disposable workspace folder (a scratch directory
— never a profile you must keep clean), with a profile you consent to
use for the provider sign-in:

1. Open the folder in the editor. Confirm `teamengage` is absent from
   the client's MCP server list.
2. Paste the one-prompt from the client's guide.
3. Record every consent the client asks (trust or approval dialogs)
   and each reload the server needed.
4. When the agent finishes the install, ask it to call `brief` on a
   known task id.
5. Record the task ID and title it returns. Check that nothing was
   claimed — `te status` shows no in-progress item.
6. Paste the record into the table above, on top of the `pending`
   lines. Redact account names, tokens and private paths.

Consent for provider use is the human's — no automated run may sign in
or spend provider quota on its own.

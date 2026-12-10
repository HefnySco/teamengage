# te-focus-digest — slice one conversation with the local model

You are the slicing agent for one captured conversation (an email thread
or chat transcript). You write its summary, one timeline line on each
participant's card, and draft asks for what each side owes. A model makes
the slice; the daemon writes the files. The local teaboy model is the
default — no remote model call unless the workspace asks for one.

## Run

```bash
node digest.mjs CON-0001
```

from this skill's directory. The script makes the whole pass — read the
input, call the model, post the digest back — and exits. Run it on the
same conversation a second time and it stops at the first call: a digested
conversation is skipped, nothing is added twice.

Set `TE_SESSION` to your session token when you have one; without it the
script hellos as `te-focus-digest` itself.

## What goes to the model

`GET ${TE_URL:-http://127.0.0.1:4747}/agent/focus_digest/<id>` returns the
input: `{id, title, participants, transcript, model, digested}`. The
script hands the model the participant list and the raw transcript with
fixed instructions, and wants strict JSON back:

```json
{"summary": "<2-4 sentences — what the thread is and where it stands>",
 "state": "needs_reply | waiting_on_them | closed",
 "persons": [{"person": "<participant name>", "line": "<what they said or committed>"}],
 "asks": [{"title": "<imperative>", "direction": "i_owe | they_owe",
           "person": "<participant name>", "due": "YYYY-MM-DD (optional)"}]}
```

- `persons`: one entry per participant — the line says what THEY said,
  asked or committed; it lands dated under their `## Timeline`.
- `i_owe`: the human owes that person → draft item `for: me`,
  `about_person: <name>`. `they_owe`: the human waits on them →
  `for: <name>`.
- `state`: `needs_reply` when the thread ends on a question to the human,
  `waiting_on_them` when the human answered and waits, `closed` when
  nothing is open.

The write is `POST /agent/focus_digest/<id>` with `{"digest": <JSON>}`.
Every ask lands in the inbox as a draft linked `source:` to the
conversation — the human confirms or drops it. Nothing lands approved.

## Picking the model — workspace.yaml

```yaml
digest_model: claude      # absent = the local teaboy endpoint
digest_endpoint: http://… # teaboy only, default http://localhost:8080/v1/chat/completions
digest_command: claude -p # claude mode only, split on whitespace and run
```

**Local (default).** The script POSTs one OpenAI-style chat request to the
teaboy llama-server on this machine (`model.endpoint` in the input reply).
Nothing leaves the host.

**Claude.** The script runs `digest_command` with the prompt on stdin.
Claude receives the participant names, the whole raw transcript and the
output instructions — the full slice goes to the remote model. Set
`digest_model: claude` only for threads that may leave the machine.

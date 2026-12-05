# PACK-SCREEN-TRUST — who may run a screen someone else wrote (TE-0581 / PS7)

This spike answers the trust question PS4 left open. This document changes
no code.

## The exposure, as built

PS4 (TE-0578) lets a pack view name a JS module (`screen:`) inside its pack
folder. The daemon serves that file read-only at
`GET /api/view-screen/<id>` and the web dynamic-imports it same-origin. The
module is arbitrary JavaScript in the page:

- it can call `fetch` on any `/api` route — the httponly
  `te_token_<port>` cookie rides every same-origin request — so it can read
  and change every item in every workspace the daemon serves;
- the `kit` helpers (`api`, `post`) do the same on purpose;
- there is no Content-Security-Policy on the app page, so the module can
  also send data to any external host.

A pack folder arrives without an install step. Workspace packs resolve
under the task folder's `packs/` dirs, which live inside the human's plans
git repo — a collaborator's commit can add one. `TE_PACK_PATH` and the
tool's shipped `src/packs/` are the other two sources. Pack load checks
that `screen:` stays inside the pack folder and that `kit:` matches the
shipped kit major, but nothing records who wrote the module.

## The four questions

### 1. Who may install a pack with a screen?

Anyone may place the files — packs are data, and the plans repo already
carries them between machines. What must be gated is not the install but
the **run**: a screen executes only after the human on that machine
approves that exact pack version. Trust is a property of the machine and
the human, so the record must live machine-local (`~/.teamengage/`), never
in the shared plans repo — a record inside the repo would let the pack
author approve themselves.

### 2. What does the human confirm?

There is no install command to hang a dialog on, so confirmation happens
at first render: when a view's screen is not yet trusted, the page shows
the generic view plus one line — pack name, pack folder, the declared
screen files, the kit major, and the capability statement ("this screen
can read and change everything your login can"). One approve covers that
pack content hash; any change to `pack.yaml` or a screen file asks again.
Work continues on the generic screen while the question waits, so a bad
pack can never block the board.

### 3. Does a screen get a narrower token?

Only with real isolation, and that is expensive. The UI token is a single
ambient credential: httponly, sent by the browser on every same-origin
fetch. Wrapping the `kit` helpers cannot scope it — a hostile module can
ignore `kit` and call `fetch` directly, and the cookie still authenticates.
A scoped credential only works if the screen runs where the ambient cookie
does not reach: a sandboxed iframe on a separate origin (the pattern the
daemon already uses for mockup/svg/htm responses,
`content-security-policy: sandbox`), with `data`, `onOpen`, `reload` and
`kit` bridged over `postMessage`. That is a rewrite of the PS4 host, not a
flag on it. Recommendation: **defer**. Ship the trust gate first; adopt
isolation only if packs from strangers become routine. As a cheap
mitigation now, a `connect-src 'self'` CSP on the app page would stop a
screen from exfiltrating to external hosts — it would still be able to
write to the local daemon, so it complements the trust gate rather than
replacing it.

### 4. How does a pack declare the kit version it needs?

Already answered by PS4: each `views:` entry carries `kit: <major>`, pack
load refuses a mismatch against `WEB_KIT_MAJOR`, and the whole kit
namespace arrives through the `kit` prop. Keep it. Within a major the kit
is additive — new helpers appear, none are removed — so screens written
against kit 1 keep working as the kit grows.

## Options compared

**A. Machine-local trust list keyed by pack hash (recommended).**
The daemon hashes the pack (pack.yaml plus its declared screen files) and
compares it to a `~/.teamengage/` trust store. Untrusted screens answer an
error at `/api/view-screen`; the web shows the generic view and the
approve line. Cost: small — one hash, one JSON file, one serve-time check,
one confirm UI, tests on the existing fallback path.

**B. Scoped/read-only screen credential.**
Serve screens from a sandboxed iframe on a separate origin with a token
that may only read view data. Cost: high — new serving origin, a
postMessage bridge re-implementing the `{ data, onOpen, reload, kit }`
contract, and a second token type in the auth hook. Buys real isolation;
too much machinery for the current threat (collaborators on a private
plans repo).

**C. Review-at-commit plus static lint only.**
Rely on plans-repo review and a PS3-style guard test that flags dangerous
patterns in screen sources. Cost: lowest code, weakest guarantee —
obfuscation defeats lint, and review discipline varies per collaborator.
Fine as a complement to A, not as the gate.

**D. Pin the hash in `workspace.yaml` or sign the pack.**
Cost: medium-high, and self-defeating as stated — `workspace.yaml` lives
in the shared repo, so the pack author can edit the pin; signing needs
key management a local tool should not impose. The hash idea survives
inside A, where the trusted hash lives on the machine, not in the repo.

## Recommendation

Option A. It matches how the tool already treats the plans repo (data,
reviewed by git) while keeping the one irreversible step — running
someone else's code with the human's token — under the human's own hand,
on their own machine, per pack version. Option C's lint is worth adding
later as a warning layer. Option B stays on the shelf until untrusted
packs are a normal occurrence.

## What changes in PS4 code if A is accepted

- **Pack identity** — pack load computes and carries a content hash
  (pack.yaml plus declared `screen:` files) on `Pack`.
- **Trust store** — `~/.teamengage/trusted-packs.json` records
  `{pack, hash, approved_at}` per machine; never written into a plans
  repo.
- **Serve gate** — `viewScreen()` in `src/daemon/api/ops.ts` refuses an
  untrusted screen with a distinguishable error; `/api/view-screen`
  answers it instead of the module text. Pack load itself stays
  unchanged — trust is checked at serve time so a changed file asks
  again without breaking the load.
- **Approval route** — one UI-only POST records the current hash as
  trusted.
- **Web** — `web/kit/pack-view.js` / `pack-screen.js` render the generic
  view plus the approve line on the untrusted response; approving posts
  the trust record and reloads the screen.
- **Tests** — `view-screen.test.ts` / `pack-screen.test.ts` cover:
  untrusted → fallback + prompt, approve → module serves, hash change →
  asks again.

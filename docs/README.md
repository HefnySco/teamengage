# docs/ — design and protocol docs

Start with the top-level [README](../README.md), then
[wiki/ARCHITECTURE.md](../wiki/ARCHITECTURE.md) for how the system works.

## Concepts and protocol

| File | Contents |
|---|---|
| `DESIGN.md` | The concepts and design decisions (the `§N` and `XX-NNNN` refs in code comments point here). |
| `AGENTS-SETUP.md` | The agent protocol in detail — start/claim/log/ask/submit, sessions, the `/agent` HTTP API. |
| `AGENT-OUTPUT.md` | The compact output format agents see (`format.ts` implements it). |
| `TASK-FORMAT.md` | The task-file standard `propose` and the importer target. |
| `FEATURES.md` | Feature inventory: every command, agent verb, API route, MCP tool and UI view, with its test. |

## Kernel and packs

| File | Contents |
|---|---|
| `KERNEL.md` | The kernel / pack split: what the kernel owns, what a pack declares. |
| `KERNEL-SURFACES.md` | Every place outside the kernel that still names pack words. |
| `MULTI-PACK.md` | Design studies for work across packs: people and rules (TE-0523), requirements, contracts and traceability (TE-0854). |
| `STORAGE-CONTRACT.md` | How each machine stores and merges plan state (`SC-NN` rules with conformance tests). |
| `PACK-SCREEN-TRUST.md` | Who may run a pack screen that someone else wrote. |
| `FOCUS-PACK.md` | The shipped personal pack: item/note/person/conversation types, capture → digest, the local-vs-Claude digest setting, reply queue and ask box. |
| `APP-PACK-FIT.md`, `OPS-PACK-FIT.md`, `STRATEGY-PACK-FIT.md` | Spikes: does the App layer, ops, and company strategy fit the pack form? |

## Ops and testing

| File | Contents |
|---|---|
| `OPS.md` | Repeatable playbooks, jobs, targets, machines and gates (`te ops`). |
| `TEST-ENV.md` | A second TeamEngage deployment for fake tasks. |

## Plans

| File | Contents |
|---|---|
| `IDEAS-PAGE.md` | The ideas page plan (`#/ideas`). |

Screenshots for the README live in `screenshots/`.

# skills/ — agent skills

Ready-to-install skills (standard `SKILL.md` format, works for Claude Code
and Devin) that teach an agent how to work with a TeamEngage task bank over
plain HTTP.

| Skill | Use |
|---|---|
| `te-work/` | Implement / continue / pick up a task: hello → claim → log/ask → submit. |
| `te-review/` | Peer-review another session's submission: verify the work, record a verdict — `issues` sends it back. |
| `te-plan/` | Break a goal into new tasks with a single `propose` call. |
| `te-tag/` | Tag untagged tasks with domains: propose a plan, get the human's OK, apply. |
| `te-analysis/` | Read-only analysis of the task bank: stale drafts, blockers, dependency order. |
| `te-engineering/` | Read-only engineering analysis of App design documents, decisions, artifacts and evidence gaps. |
| `te-ops/` | Run an ops playbook as an agent: start a job, `te ops exec`, post evidence, stop at gates. |
| `te-advise/` | Write the daily advice: read the inbox, store one recommendation per waiting item — never decides. |
| `te-discuss/` | Save a chat as a discussion, plan from saved discussions with `relates`, promote guidelines with `promote`. |
| `te-prune/` | Write the digest of each done item so `te prune --run` can archive its mechanical records. |
| `te-as-human/` | Sit in the human seat for a named scope: approve, answer, accept, reject — drive a task or a plan tree to done. |

Install with `te skills --install`: it links (never copies) each folder into
every detected agent skills directory (`~/.claude/skills/`,
`~/.config/devin/skills/`, `~/.codeium/windsurf/`). `te skills --check`
reports a copied or stale skill. A pack can ship its own skills;
`te skills --install --ws <name>` links those into that workspace only.

A workspace's own skills (`<task folder>/skills/<name>/SKILL.md`) follow
their lifecycle: when the human marks one done the daemon links it into
each agent skills folder that exists, and hold or draft removes only the
link that points at that folder — a real folder or a foreign link with
the same name is kept and named in the action's reply. `te skills
--install --ws` and `--check` apply the same rule: only done skills are
linked, and a link whose skill is not done counts as drift.

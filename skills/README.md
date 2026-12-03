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
| `te-ops/` | Run an ops playbook as an agent: start a job, `te ops exec`, post evidence, stop at gates. |
| `te-advise/` | Write the daily advice: read the inbox, store one recommendation per waiting item — never decides. |
| `te-discuss/` | Save a chat as a discussion, plan from saved discussions with `relates`, promote guidelines with `promote`. |
| `te-as-human/` | Sit in the human seat for a named scope: approve, answer, accept, reject — drive a task or a plan tree to done. |

Install by symlinking these folders into the agent's skills directory
(`~/.claude/skills/`, `~/.config/devin/skills/`).

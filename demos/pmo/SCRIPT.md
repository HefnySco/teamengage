# PMO demo script

Use this script when you show the demo.

1. Run `te demo pmo --reset`.
2. Open the team page link that the command prints.
3. Open the human inbox.
4. Show PRJ-0001. Point out the `due_soon` attention flag.
5. Open PRJ-0002. Explain that the project waits at the stage gate.
6. Run `te done PRJ-0002 --ws demo_pmo`. Explain that this is the human
   gate pass. Show that the project moves to `done`.
7. Wait for the daemon sweep. Show PM-0001 in the ready queue. Explain
   that CHK-0001 spawned exactly one checkup task.
8. Let an agent claim PM-0001. Have the agent write the portfolio report
   and submit it.
9. Open SITE-0001. Show the Northstar deployment context. Point out the
   green RAG value, KPI 91, and the KPI history 91, 87, 82.
10. Run `te validate --ws demo_pmo`. Show that there is no error.

Reset the demo with `te demo pmo --reset` before a second presentation.

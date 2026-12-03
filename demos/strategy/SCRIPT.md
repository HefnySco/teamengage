# Presenter script — strategy demo

Use this script after `te demo strategy --reset` prints the team page link.

## Before the demo

1. Say that Fableline Robotics is fictional.
2. Say that every person and number is fictional.
3. Open the team page link in a browser.

## Show the strategy tree

1. Open the board.
2. Open `ST-0001`, the Fableline 2026 cycle.
3. Show the three pillars under it.
4. Open `ST-0100`, the city-pilot pillar.
5. Show objective `ST-0200` under the pillar.
6. Show KPI objectives `ST-0300` and `ST-0301` under the objective.
7. Open initiative `ST-0400`.
8. Show its parent chain back to the cycle.

## Show ownership and execution

1. Open KPI objective `ST-0300`.
2. Show that Mira Venn owns it.
3. Show the baseline, target, unit and observed value.
4. Open initiative `ST-0400`.
5. Show `executor: agent`.
6. Open initiative `ST-0401`.
7. Show `executor: human`.

## Live moment — the agent records a check-in

1. Open check-in `ST-0500`.
2. Say that it is approved and ready.
3. Start one agent session against the demo instance. Use the printed demo port or the printed `demo shell` export.
4. Give the agent this instruction:

   > Claim ST-0500. Record 4 active city pilots in Results. Add one short
   > learning in Learnings. Submit the check-in for review.

5. Wait while the agent claims `ST-0500`.
6. Watch the card move to execution on the board.
7. Watch the card move to review when the agent submits it.
8. Open `ST-0500` as the human.
9. Read the recorded result.
10. Approve the work on the board with the accept action.
11. Show that the card is now achieved.

## Close the demo

1. Say that the human gate stayed with the human.
2. Say that the agent did the measurement work.
3. Say that the same engine carried the tree, the owners, the evidence and the approval.
4. Open `README.md` if the audience asks which strategy constructs are still kernel gaps.

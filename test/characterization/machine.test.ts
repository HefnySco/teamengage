/**
 * Characterization: src/core/state/machine.ts (TE-0263).
 * The full transition matrix — every action × every stored status × every
 * actor kind × every item type — recorded as allowed (new status, effects,
 * changed meta) or refused (error class + message), plus the context-gated
 * paths the matrix cannot reach (claims, questions, reviews, tiers).
 * This freezes CURRENT behavior; a change in the machine breaks a snapshot.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  ACTION_BUILDERS,
  ACTOR_KINDS,
  ACTORS,
  ITEM_TYPES,
  NOW,
  STATUSES,
  agent1,
  agent2,
  agentRemote,
  claimFor,
  ctxFor,
  daemon,
  human,
  metaFor,
  runRow,
} from "./helpers.js";
import { REVIEW_ACTION, HOLD_ACTION } from "../../src/core/state/machine.js";

const here = dirname(fileURLToPath(import.meta.url));

const actionNames = Object.keys(ACTION_BUILDERS);

// a matrix replay is a synchronous CPU burst — yield between item types so
// a loaded worker's RPC channel stays alive (the vitest onTaskUpdate call
// times out when no event-loop turn happens for 60 s)
const tick = () => new Promise((r) => setImmediate(r));

function matrix(ctxClaim: boolean): (action: string) => Promise<string[]> {
  return async (action) => {
    const lines: string[] = [];
    for (const type of ITEM_TYPES) {
      for (const status of STATUSES) {
        for (const kind of ACTOR_KINDS) {
          const actor = ACTORS[kind];
          const ctx = ctxFor({
            depsDone: true,
            // in the claimed matrix the acting agent holds the claim;
            // human and daemon act over a claim held by agent1
            ...(ctxClaim
              ? { claim: claimFor(kind === "agent" ? actor.session : agent1.session) }
              : {}),
          });
          const line = runRow(
            metaFor(type, status),
            ACTION_BUILDERS[action](actor),
            actor,
            ctx,
          );
          lines.push(`${type} ${status} ${kind} :: ${line}`);
        }
      }
      await tick();
    }
    return lines;
  };
}

describe("matrix: no claim on file, deps done", () => {
  it.each(actionNames)("action %s", async (action) => {
    expect(await matrix(false)(action)).toMatchSnapshot();
  });
});

describe("matrix: a claim file exists (agent actor holds it)", () => {
  it.each(actionNames)("action %s", async (action) => {
    expect(await matrix(true)(action)).toMatchSnapshot();
  });
});

const inReview = (over: Record<string, unknown> = {}) =>
  metaFor("task", "in_review", over);
const inProgress = (over: Record<string, unknown> = {}) =>
  metaFor("task", "in_progress", over);
const heldBy1 = claimFor(agent1.session);

// [name, action type, run] — the action type feeds the allowed/refused tally
const VARIANT_ROWS: Array<[string, string, () => string]> = [
    [
      "peer review ok by another session stays in_review",
      "review",
      () =>
        runRow(
          inReview(),
          { type: "review", verdict: "ok", summary: "fine" },
          agent2,
          ctxFor({ claim: heldBy1 }),
        ),
    ],
    [
      "peer review issues sends back to the live holder",
      "review",
      () =>
        runRow(
          inReview(),
          { type: "review", verdict: "issues", note: "tests fail" },
          agent2,
          ctxFor({ claim: heldBy1 }),
        ),
    ],
    [
      "peer review issues at the bounce cap stays in_review",
      "review",
      () =>
        runRow(
          inReview(),
          { type: "review", verdict: "issues", note: "still broken" },
          agent2,
          ctxFor({ claim: heldBy1, priorBounces: 2 }),
        ),
    ],
    [
      "peer review issues with the holder on another machine keeps the claim",
      "review",
      () =>
        runRow(
          inReview(),
          { type: "review", verdict: "issues", note: "broken" },
          agent2,
          ctxFor({ claim: claimFor(agentRemote.session, "laptop") }),
        ),
    ],
    [
      "peer review issues with a dead holder releases to ready",
      "review",
      () =>
        runRow(
          inReview(),
          { type: "review", verdict: "issues", note: "broken" },
          agent2,
          ctxFor({ claim: heldBy1, holderAway: true }),
        ),
    ],
    [
      "peer review issues at max attempts holds the item",
      "review",
      () =>
        runRow(
          inReview({ attempts: 4 }),
          { type: "review", verdict: "issues", note: "broken again" },
          agent2,
          ctxFor({ claim: heldBy1 }),
        ),
    ],
    [
      "peer review issues escalates the tier and frees a lower-tier claim",
      "review",
      () =>
        runRow(
          inReview({ attempts: 1 }),
          { type: "review", verdict: "issues", note: "broken" },
          agent2,
          ctxFor({ claim: { ...heldBy1, tier: "light" } }),
        ),
    ],
    [
      "a review by the holder's own session is refused",
      "review",
      () =>
        runRow(
          inReview(),
          { type: "review", verdict: "issues", note: "x" },
          agent1,
          ctxFor({ claim: heldBy1 }),
        ),
    ],
    [
      "a reviewer with the same declared model is refused",
      "review",
      () =>
        runRow(
          inReview({ submitted_model: "swe-2-high" }),
          { type: "review", verdict: "ok" },
          { ...agent2, model: "swe-2-high" },
          ctxFor({ claim: heldBy1 }),
        ),
    ],
    [
      "a reviewer with a different declared model may review",
      "review",
      () =>
        runRow(
          inReview({ submitted_model: "swe-2-high" }),
          { type: "review", verdict: "ok" },
          { ...agent2, model: "sonnet" },
          ctxFor({ claim: heldBy1 }),
        ),
    ],
    [
      "review_models: a heavy item needs the deep model",
      "review",
      () =>
        runRow(
          inReview({ tier: "heavy" }),
          { type: "review", verdict: "ok" },
          { ...agent2, model: "sonnet" },
          ctxFor({ claim: heldBy1, reviewModels: { deep: "opus", quick: "sonnet", deep_from_tier: "heavy" } }),
        ),
    ],
    [
      "review_models: the deep model reviews a heavy item",
      "review",
      () =>
        runRow(
          inReview({ tier: "heavy" }),
          { type: "review", verdict: "ok" },
          { ...agent2, model: "opus" },
          ctxFor({ claim: heldBy1, reviewModels: { deep: "opus", quick: "sonnet", deep_from_tier: "heavy" } }),
        ),
    ],
    [
      "human review ok is refused — the human's review is the send-back",
      "review",
      () => runRow(inReview(), { type: "review", verdict: "ok" }, human, ctxFor({ claim: heldBy1 })),
    ],
    [
      "human review issues sends back and is never capped",
      "review",
      () =>
        runRow(
          inReview({ attempts: 2 }),
          { type: "review", verdict: "issues", note: "fix it" },
          human,
          ctxFor({ claim: heldBy1, priorBounces: 9 }),
        ),
    ],
    [
      "an ok review on an unverified submission flags needs_human",
      "review",
      () =>
        runRow(
          inReview({ unverified_reason: "no test env" }),
          { type: "review", verdict: "ok" },
          agent2,
          ctxFor({ claim: heldBy1 }),
        ),
    ],
    [
      "a review with findings replaces the findings checklist",
      "review",
      () =>
        runRow(
          inReview(),
          {
            type: "review",
            verdict: "issues",
            findings: [
              { text: "acceptance 2 fails", where: "x.ts:1", severity: "must" },
              { text: "name the var better", severity: "should" },
            ],
          },
          agent2,
          ctxFor({ claim: heldBy1 }),
        ),
    ],
    [
      "claim takeover of an issues-flagged submission on the same machine",
      "claim",
      () =>
        runRow(
          inReview({ ai_review: { verdict: "issues", reviewed_by: agent2.session, reviewed_at: NOW } }),
          { type: "claim", claim: claimFor(agent2.session) },
          agent2,
          ctxFor({ claim: heldBy1, depsDone: true }),
        ),
    ],
    [
      "claim takeover is refused when attempts ran out",
      "claim",
      () =>
        runRow(
          inReview({ attempts: 4, ai_review: { verdict: "issues", reviewed_by: agent2.session, reviewed_at: NOW } }),
          { type: "claim", claim: claimFor(agent2.session) },
          agent2,
          ctxFor({ claim: heldBy1, depsDone: true }),
        ),
    ],
    [
      "claim takeover of an in_progress item whose holder is away",
      "claim",
      () =>
        runRow(
          inProgress(),
          { type: "claim", claim: claimFor(agent2.session) },
          agent2,
          ctxFor({ claim: heldBy1, depsDone: true, holderAway: true }),
        ),
    ],
    [
      "claim refuses unfinished dependencies",
      "claim",
      () =>
        runRow(
          metaFor("task", "ready"),
          { type: "claim", claim: claimFor(agent1.session) },
          agent1,
          ctxFor({ depsDone: false }),
        ),
    ],
    [
      "claim refuses a paused subtree (plan on hold)",
      "claim",
      () =>
        runRow(
          metaFor("task", "ready"),
          { type: "claim", claim: claimFor(agent1.session) },
          agent1,
          ctxFor({ depsDone: true, planHold: "CH-0099" }),
        ),
    ],
    [
      "claim refuses an archived item",
      "claim",
      () =>
        runRow(
          metaFor("task", "ready", { archived: true }),
          { type: "claim", claim: claimFor(agent1.session) },
          agent1,
          ctxFor({ depsDone: true }),
        ),
    ],
    [
      "claim refuses a tier below the item's tier",
      "claim",
      () =>
        runRow(
          metaFor("task", "ready", { tier: "heavy" }),
          { type: "claim", claim: claimFor(agent1.session) },
          { ...agent1, tier: "light" },
          ctxFor({ depsDone: true }),
        ),
    ],
    [
      "claim allows a session with no declared tier on a tiered item",
      "claim",
      () =>
        runRow(
          metaFor("task", "ready", { tier: "heavy" }),
          { type: "claim", claim: claimFor(agent1.session) },
          agent1,
          ctxFor({ depsDone: true }),
        ),
    ],
    [
      "a human may claim a ready item",
      "claim",
      () =>
        runRow(
          metaFor("task", "ready"),
          { type: "claim", claim: claimFor("human") },
          human,
          ctxFor({ depsDone: true }),
        ),
    ],
    [
      "the human answers an open question on a ready item — it stays ready",
      "answer",
      () =>
        runRow(
          metaFor("task", "ready", { question: { text: "scope?", asked_by: agent1.session, asked_at: NOW } }),
          { type: "answer", decisionId: "D-0010", decisionTitle: "widen it" },
          human,
          ctxFor({ claim: heldBy1 }),
        ),
    ],
    [
      "the human answers an open question on an in_progress item",
      "answer",
      () =>
        runRow(
          inProgress({ question: { text: "scope?", asked_by: agent1.session, asked_at: NOW } }),
          { type: "answer", decisionId: "D-0011", decisionTitle: "keep it" },
          human,
          ctxFor({ claim: heldBy1 }),
        ),
    ],
    [
      "a question on a terminal item cannot be answered",
      "answer",
      () =>
        runRow(
          metaFor("task", "done", { question: { text: "?", asked_by: agent1.session, asked_at: NOW } }),
          { type: "answer", decisionId: "D-0012", decisionTitle: "too late" },
          human,
          ctxFor(),
        ),
    ],
    [
      "ask to a peer stays in_progress with the question open",
      "ask",
      () =>
        runRow(
          inProgress(),
          { type: "ask", question: { text: "peer?", asked_by: agent1.session, asked_at: NOW }, to: "peer" },
          agent1,
          ctxFor({ claim: heldBy1 }),
        ),
    ],
    [
      "a second open question is refused",
      "ask",
      () =>
        runRow(
          inProgress({ question: { text: "open?", asked_by: agent1.session, asked_at: NOW } }),
          { type: "ask", question: { text: "again?", asked_by: agent1.session, asked_at: NOW } },
          agent1,
          ctxFor({ claim: heldBy1 }),
        ),
    ],
    [
      "a peer answers a peer question — the item keeps its holder",
      "answer_peer",
      () =>
        runRow(
          inProgress({ question: { text: "peer?", asked_by: agent1.session, asked_at: NOW, to: "peer" } }),
          { type: "answer_peer", answer: "yes, do it" },
          agent2,
          ctxFor({ claim: heldBy1 }),
        ),
    ],
    [
      "the asker may not answer its own peer question",
      "answer_peer",
      () =>
        runRow(
          inProgress({ question: { text: "peer?", asked_by: agent1.session, asked_at: NOW, to: "peer" } }),
          { type: "answer_peer", answer: "self" },
          agent1,
          ctxFor({ claim: heldBy1 }),
        ),
    ],
    [
      "a lower-tier peer may not answer a heavy peer question",
      "answer_peer",
      () =>
        runRow(
          inProgress({ question: { text: "peer?", asked_by: agent1.session, asked_at: NOW, to: "peer", peer_tier: "heavy" } }),
          { type: "answer_peer", answer: "lite" },
          { ...agent2, tier: "light" },
          ctxFor({ claim: heldBy1 }),
        ),
    ],
    [
      "a timed-out peer question escalates to the human",
      "peer_timeout",
      () =>
        runRow(
          inProgress({ question: { text: "peer?", asked_by: agent1.session, asked_at: NOW, to: "peer", peer_tier: "standard" } }),
          { type: "peer_timeout" },
          daemon,
          ctxFor({ claim: heldBy1 }),
        ),
    ],
    [
      "peer_timeout by an agent is refused",
      "peer_timeout",
      () =>
        runRow(
          inProgress({ question: { text: "peer?", asked_by: agent1.session, asked_at: NOW, to: "peer" } }),
          { type: "peer_timeout" },
          agent1,
          ctxFor({ claim: heldBy1 }),
        ),
    ],
    [
      "the human dismisses a drop flag",
      "unflag_drop",
      () =>
        runRow(
          inProgress({ drop_request: { by: agent2.session, reason: "stale", at: NOW } }),
          { type: "unflag_drop" },
          human,
          ctxFor({ claim: heldBy1 }),
        ),
    ],
    [
      "an agent may not dismiss a drop flag",
      "unflag_drop",
      () =>
        runRow(
          inProgress({ drop_request: { by: agent2.session, at: NOW } }),
          { type: "unflag_drop" },
          agent2,
          ctxFor({ claim: heldBy1 }),
        ),
    ],
    [
      "the human unstars a starred item",
      "unstar",
      () =>
        runRow(
          metaFor("task", "ready", { star_color: "red", starred_at: NOW }),
          { type: "unstar" },
          human,
          ctxFor(),
        ),
    ],
    [
      "restarring with a different colour re-stars it",
      "star",
      () =>
        runRow(
          metaFor("task", "ready", { star_color: "red", starred_at: NOW }),
          { type: "star", color: "blue" },
          human,
          ctxFor(),
        ),
    ],
    [
      "the human unarchives an archived item",
      "unarchive",
      () =>
        runRow(
          metaFor("task", "ready", { archived: true, archived_at: NOW }),
          { type: "unarchive" },
          human,
          ctxFor(),
        ),
    ],
    [
      "dispatch_unblock lifts the blocker",
      "dispatch_unblock",
      () =>
        runRow(
          metaFor("task", "ready", { dispatch_blocked: { reason: "x", at: NOW, by: "daemon", actor: "daemon" } }),
          { type: "dispatch_unblock" },
          daemon,
          ctxFor(),
        ),
    ],
    [
      "dispatch_unpush clears the push flag",
      "dispatch_unpush",
      () =>
        runRow(
          metaFor("task", "ready", { dispatch_push: { at: NOW, by: "human" } }),
          { type: "dispatch_unpush" },
          human,
          ctxFor(),
        ),
    ],
    [
      "a stronger session vets a light-authored draft",
      "vet",
      () =>
        runRow(
          metaFor("task", "draft", { authored_tier: "light" }),
          { type: "vet", verdict: "ok" },
          { ...agent2, tier: "heavy" },
          ctxFor(),
        ),
    ],
    [
      "a same-tier session may not vet a light-authored draft",
      "vet",
      () =>
        runRow(
          metaFor("task", "draft", { authored_tier: "light" }),
          { type: "vet", verdict: "ok" },
          { ...agent2, tier: "light" },
          ctxFor(),
        ),
    ],
    [
      "vet is refused without an authored tier",
      "vet",
      () =>
        runRow(
          metaFor("task", "draft"),
          { type: "vet", verdict: "ok" },
          { ...agent2, tier: "heavy" },
          ctxFor(),
        ),
    ],
    [
      "submit refuses while a must-finding has no state",
      "submit",
      () =>
        runRow(
          inProgress({ findings: [{ text: "fix it", severity: "must" }] }),
          { type: "submit" },
          agent1,
          ctxFor({ claim: heldBy1 }),
        ),
    ],
    [
      "submit accepts answered findings and records their state",
      "submit",
      () =>
        runRow(
          inProgress({ findings: [{ text: "fix it", severity: "must" }, { text: "polish", severity: "should" }] }),
          {
            type: "submit",
            evidence: { finding_states: [{ finding: 1, state: "done" }] },
          },
          agent1,
          ctxFor({ claim: heldBy1 }),
        ),
    ],
    [
      "submit with unverified_reason marks the item",
      "submit",
      () =>
        runRow(
          inProgress(),
          { type: "submit", evidence: { unverified_reason: "no device" } },
          agent1,
          ctxFor({ claim: heldBy1 }),
        ),
    ],
    [
      "submit clears the previous review and gate marks",
      "submit",
      () =>
        runRow(
          inProgress({
            ai_review: { verdict: "issues", reviewed_by: agent2.session, reviewed_at: NOW },
            auto_accept_off: true,
            unverified_reason: "stale",
          }),
          { type: "submit" },
          agent1,
          ctxFor({ claim: heldBy1 }),
        ),
    ],
    [
      "submit records the submitting model",
      "submit",
      () =>
        runRow(
          inProgress(),
          { type: "submit" },
          { ...agent1, model: "swe-2-high" },
          ctxFor({ claim: heldBy1 }),
        ),
    ],
    [
      "the human may submit over an agent's claim",
      "submit",
      () => runRow(inProgress(), { type: "submit" }, human, ctxFor({ claim: heldBy1 })),
    ],
    [
      "the holder withdraws its submission",
      "withdraw",
      () => runRow(inReview(), { type: "withdraw" }, agent1, ctxFor({ claim: heldBy1 })),
    ],
    [
      "another session may not withdraw the holder's submission",
      "withdraw",
      () => runRow(inReview(), { type: "withdraw" }, agent2, ctxFor({ claim: heldBy1 })),
    ],
    [
      "handoff releases the claim and counts an attempt",
      "handoff",
      () =>
        runRow(
          inProgress(),
          { type: "handoff", problem: "stuck", tried: "two approaches", state: "half done", next: "check X" },
          agent1,
          ctxFor({ claim: heldBy1 }),
        ),
    ],
    [
      "handoff at max attempts holds the item",
      "handoff",
      () =>
        runRow(
          inProgress({ attempts: 4 }),
          { type: "handoff", problem: "stuck", tried: "all" },
          agent1,
          ctxFor({ claim: heldBy1 }),
        ),
    ],
    [
      "handoff is agent-only — the human has release",
      "handoff",
      () =>
        runRow(
          inProgress(),
          { type: "handoff", problem: "p", tried: "t" },
          human,
          ctxFor({ claim: heldBy1 }),
        ),
    ],
    [
      "the holder may block its own item from dispatch",
      "dispatch_block",
      () =>
        runRow(
          inProgress(),
          { type: "dispatch_block", reason: "not now" },
          agent1,
          ctxFor({ claim: heldBy1 }),
        ),
    ],
    [
      "another agent may not block the holder's item",
      "dispatch_block",
      () =>
        runRow(
          inProgress(),
          { type: "dispatch_block", reason: "x" },
          agent2,
          ctxFor({ claim: heldBy1 }),
        ),
    ],
    [
      "merge_conflict by the daemon bounces the submission back",
      "merge_conflict",
      () =>
        runRow(
          inReview(),
          { type: "merge_conflict", conflicts: ["a.ts"] },
          daemon,
          ctxFor({ claim: heldBy1 }),
        ),
    ],
    [
      "merge_conflict by an agent is refused",
      "merge_conflict",
      () =>
        runRow(
          inReview(),
          { type: "merge_conflict", conflicts: ["a.ts"] },
          agent2,
          ctxFor({ claim: heldBy1 }),
        ),
    ],
    [
      "complete clears an open question and the claim",
      "complete",
      () =>
        runRow(
          metaFor("task", "waiting", { question: { text: "?", asked_by: agent1.session, asked_at: NOW } }),
          { type: "complete", note: "done by hand" },
          human,
          ctxFor({ claim: heldBy1 }),
        ),
    ],
    [
      "hold from in_review frees the claim",
      "hold",
      () => runRow(inReview(), { type: "hold", reason: "later" }, human, ctxFor({ claim: heldBy1 })),
    ],
    [
      "to_draft from done drops a surviving claim",
      "to_draft",
      () => runRow(metaFor("task", "done"), { type: "to_draft" }, human, ctxFor({ claim: heldBy1 })),
    ],
    [
      "reject --release frees the claim",
      "reject",
      () =>
        runRow(
          inReview(),
          { type: "reject", reason: "wrong path", release: true },
          human,
          ctxFor({ claim: heldBy1 }),
        ),
    ],
    [
      "record_decision is refused on a terminal item",
      "record_decision",
      () =>
        runRow(
          metaFor("task", "done"),
          { type: "record_decision", decisionId: "D-0020", decisionTitle: "x" },
          human,
          ctxFor(),
        ),
    ],
    [
      "process_decision works on a terminal item",
      "process_decision",
      () =>
        runRow(
          metaFor("task", "done"),
          { type: "process_decision", decisionId: "D-0020" },
          human,
          ctxFor(),
        ),
    ],
    [
      "the daemon releases a stale claim",
      "release",
      () => runRow(inProgress(), { type: "release" }, daemon, ctxFor({ claim: heldBy1 })),
    ],
    [
      "source_ready lands an idea ready under its capturer — any actor kind",
      "source_ready",
      () => runRow(metaFor("idea", "draft"), { type: "source_ready" }, agent1, ctxFor()),
    ],
    [
      "source_ready by the daemon lands a discussion ready",
      "source_ready",
      () => runRow(metaFor("discussion", "draft"), { type: "source_ready" }, daemon, ctxFor()),
    ],
    [
      "plan_auto_done finishes an epic for the daemon",
      "plan_auto_done",
      () => runRow(metaFor("epic", "ready"), { type: "plan_auto_done" }, daemon, ctxFor()),
    ],
    [
      "plan_auto_done by the human is refused",
      "plan_auto_done",
      () => runRow(metaFor("epic", "ready"), { type: "plan_auto_done" }, human, ctxFor()),
    ],
    [
      "source_auto_done finishes an idea for the daemon",
      "source_auto_done",
      () => runRow(metaFor("idea", "ready"), { type: "source_auto_done" }, daemon, ctxFor()),
    ],
    [
      "set_tier with reset clears the attempt count",
      "set_tier",
      () =>
        runRow(
          metaFor("task", "ready", { attempts: 3, tier: "heavy" }),
          { type: "set_tier", tier: "standard", reset: true },
          human,
          ctxFor(),
        ),
    ],
    [
      "flag_drop records the request without touching the status",
      "flag_drop",
      () => runRow(inProgress(), { type: "flag_drop", reason: "superseded" }, agent2, ctxFor({ claim: heldBy1 })),
    ],
    [
      "star on an item already starred the same colour is refused",
      "star",
      () =>
        runRow(
          metaFor("task", "ready", { star_color: "red", starred_at: NOW }),
          { type: "star", color: "red" },
          human,
          ctxFor(),
        ),
    ],
    [
      "submit folds what/how/notes and provides into the record",
      "submit",
      () =>
        runRow(
          inProgress(),
          {
            type: "submit",
            evidence: {
              commits: ["repo@abc123"],
              tests: "vitest: 4/4",
              what: "the fix",
              how: "the way",
              notes: "extra",
              provides: ["GET /api/x"],
              extra_touches: ["repo:other/file.ts"],
              extra_touches_reason: "needed by the commit",
              cost: { model: "swe-2-high", tokens_in: 10, tokens_out: 5, usd: 0.01 },
            },
          },
          agent1,
          ctxFor({ claim: heldBy1 }),
        ),
    ],
  ];

describe("context-gated paths", () => {
  it.each(VARIANT_ROWS)("%s", (_name, _action, run) => {
    expect(run()).toMatchSnapshot();
  });
});

describe("coverage: every machine case is in the tables", () => {
  it("every `case \"x\"` in machine.ts has an ACTION_BUILDERS entry and vice versa", () => {
    const src = readFileSync(join(here, "../../src/core/state/machine.ts"), "utf8");
    // TE-0395: two labels spell as pack-derived consts, not literals —
    // resolve identifier labels through the machine's exports.
    const named: Record<string, string> = { REVIEW_ACTION, HOLD_ACTION };
    const cases = [...src.matchAll(/case (?:"([a-z_]+)"|(\w+)):/g)].map(
      (m) => m[1] ?? named[m[2]!],
    );
    expect(new Set(cases).size).toBe(cases.length); // no duplicate cases
    expect(cases.sort()).toEqual(Object.keys(ACTION_BUILDERS).sort());
  });

  // replays the full matrix for every action — real CPU work that doubles
  // under a parallel parity run, so it gets a timeout sized to that
  // (TE-0817: the skill lifecycle rows grew the probe set past 120 s)
  it("every action is exercised as allowed somewhere and refused somewhere", { timeout: 300_000 }, async () => {
    // the two matrices plus the variant rows must show each action both
    // ways; an action that can never succeed (or never fail) points at a
    // table gap or a machine change
    const outcomes = new Map<string, { ok: number; err: number }>();
    const tally = (action: string, line: string) => {
      const o = outcomes.get(action) ?? { ok: 0, err: 0 };
      if (line.includes("✗")) o.err += 1;
      else o.ok += 1;
      outcomes.set(action, o);
    };
    // each matrix replay is a synchronous CPU burst — matrix() yields between
    // item types so the worker's RPC channel stays alive under parallel load
    for (const action of actionNames) {
      for (const line of await matrix(false)(action)) tally(action, line);
      for (const line of await matrix(true)(action)) tally(action, line);
      await tick();
    }
    for (const [, action, run] of VARIANT_ROWS) {
      tally(action, run());
      await tick();
    }
    for (const [action, o] of outcomes) {
      expect(o.err, `${action} never refused`).toBeGreaterThan(0);
      expect(o.ok, `${action} never allowed`).toBeGreaterThan(0);
    }
  });
});

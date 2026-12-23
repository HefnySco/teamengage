import { describe, expect, it } from "vitest";
import type { Actor } from "../model/actor.js";
import { REVIEW_STATUS, type RunItem } from "./selector.js";
import { reviewerConflicts } from "./reviewer-conflicts.js";

const actor = (session: string, model: string, exclude_domains?: string[]): Actor => ({
  kind: "agent",
  session,
  machine: "box",
  role: "reviewer",
  model,
  ...(exclude_domains ? { exclude_domains } : {}),
});

describe("reviewerConflicts domain access", () => {
  it("does not offer a reviewer whose exclude_domains hits the item", () => {
    const item: RunItem = {
      id: "WS-0001",
      status: REVIEW_STATUS,
      title: "WS-0001",
      domains: ["android"],
      submitted_model: "swe-2-flash-medium",
    };
    const conflicts = reviewerConflicts(
      [item],
      [
        {
          command: "claude -p --model claude-sonnet-5-6",
          actor: actor("claude", "claude-sonnet-5-6", ["android"]),
        },
        {
          command: "devin -p --model swe-2-high",
          actor: actor("devin", "swe-2-high"),
        },
      ],
    );

    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].reviewers).toHaveLength(2);
    expect(conflicts[0].reviewers[0].reason).toContain("domain #android excluded by machine.yaml exclude_domains");
    expect(conflicts[0].options.map((option) => option.id)).toEqual(["r2", "human"]);
  });

  it("asks again when the stored selection names a domain-excluded reviewer", () => {
    const item: RunItem = {
      id: "WS-0001",
      status: REVIEW_STATUS,
      title: "WS-0001",
      domains: ["android"],
      submitted_model: "swe-2-flash-medium",
      reviewer_selection: {
        kind: "agent",
        agent: "claude",
        session_agent: "claude-review",
        model: "claude-sonnet-5-6",
        by: "human",
        at: "2026-12-23T00:00:00.000Z",
      },
    };
    const conflicts = reviewerConflicts(
      [item],
      [
        {
          command: "claude -p --model claude-sonnet-5-6",
          actor: actor("claude", "claude-sonnet-5-6", ["android"]),
        },
        {
          command: "devin -p --model swe-2-high",
          actor: actor("devin", "swe-2-high"),
        },
      ],
    );

    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].cause).toContain("the selected reviewer claude — model claude-sonnet-5-6 is permanently refused");
    expect(conflicts[0].cause).toContain("domain #android excluded by machine.yaml exclude_domains");
    expect(conflicts[0].options.map((option) => option.id)).toEqual(["r2", "human"]);
  });

  it("asks again when the selected reviewer has failed twice on the item", () => {
    const item: RunItem = {
      id: "WS-0001",
      status: REVIEW_STATUS,
      title: "WS-0001",
      submitted_model: "gemini-3-pro",
      reviewer_selection: {
        kind: "agent",
        agent: "claude",
        session_agent: "claude-review",
        model: "claude-sonnet-5-6",
        by: "human",
        at: "2026-12-23T00:00:00.000Z",
      },
    };
    const first = "claude -p --model claude-sonnet-5-6";
    const conflicts = reviewerConflicts(
      [item],
      [
        { command: first, actor: actor("claude", "claude-sonnet-5-6") },
        { command: "devin -p --model swe-2-high", actor: actor("devin", "swe-2-high") },
      ],
      undefined,
      (_itemId, command) => (command === first ? 2 : 0),
    );

    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].cause).toContain("the selected reviewer claude — model claude-sonnet-5-6 failed twice on this item");
    expect(conflicts[0].reviewers[0].reason).toContain("failed twice on this item");
  });
});

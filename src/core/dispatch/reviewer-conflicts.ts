import { createHash } from "node:crypto";
import type { Actor } from "../model/actor.js";
import type { ReviewerSelection, Tier } from "../model/item.js";
import { selectionMatchesCommandActor } from "../model/reviewer-selection.js";
import { actorDomainRefusal, reviewerModelRefusal, REVIEW_STATUS, type RunItem } from "./selector.js";

/** One configured reviewer command and its dispatcher down state. */
export interface ReviewerConflictCommand {
  command: string;
  actor: Actor;
  down?: { cause: string; retries: number };
}

/** Why one configured reviewer cannot serve the conflict's items. */
export interface ReviewerConflictRefusal {
  option: string;
  agent: string;
  model?: string;
  command: string;
  label: string;
  reason: string;
}

/** One answer the human may give to a reviewer conflict. */
export interface ReviewerConflictOption {
  id: string;
  kind: "agent" | "human";
  agent?: string;
  model?: string;
  label: string;
}

/**
 * TE-0873: one grouped inbox entry — every item in it has the same coder
 * model and the same refusal set, so one selection applies to all of them.
 */
export interface ReviewerConflict {
  id: string;
  cause: string;
  coder_model?: string;
  item_ids: string[];
  items: Array<{ id: string; title: string }>;
  reviewers: ReviewerConflictRefusal[];
  options: ReviewerConflictOption[];
}

type ConflictRefusal = ReviewerConflictRefusal & { selectable: boolean };

const reviewerLabel = (actor: Actor): string =>
  `${actor.session}${actor.model ? ` — model ${actor.model}` : " — no declared model"}`;

const selectionLabel = (selection: ReviewerSelection): string =>
  `${selection.agent ?? "unknown"}${selection.model ? ` — model ${selection.model}` : " — no declared model"}`;

const conflictId = (key: string): string =>
  `rc-${createHash("sha256").update(key).digest("hex").slice(0, 12)}`;

/**
 * TE-0873: derive the reviewer conflicts the human must answer. A command
 * counts as unavailable only after its first down retry failed — the first
 * failure streak and the initial backoff are the dispatcher's own repair
 * path, never a human question. A reviewer that is both model-refused and
 * down carries both parts in its reason. A live agent selection closes its
 * item's entry only while it names a configured command that is not down
 * after a failed retry; a missing or down selection asks again. A personal
 * selection closes the entry for the current submission. Two failed runs
 * on the item itself exhaust a reviewer for that item; a domain exclusion
 * is permanent, so that reviewer is named in the cause but never offered
 * as an answer admit would refuse.
 */
export function reviewerConflicts(
  items: RunItem[],
  reviewers: ReviewerConflictCommand[],
  reviewModels?: { deep?: string; quick?: string; deep_from_tier: Tier },
  itemFailureCount?: (itemId: string, command: string) => number,
): ReviewerConflict[] {
  if (!reviewers.length) return [];
  const groups = new Map<
    string,
    {
      coder_model?: string;
      selection_problem?: string;
      refusals: ConflictRefusal[];
      items: Array<{ id: string; title: string }>;
    }
  >();

  for (const item of items) {
    if (item.status !== REVIEW_STATUS || item.ai_review) continue;
    const selection = item.reviewer_selection;
    if (selection?.kind === "human") continue;

    let selectedIndex = -1;
    let selectionProblem: string | undefined;
    if (selection) {
      selectedIndex = reviewers.findIndex((reviewer) => selectionMatchesCommandActor(selection, reviewer.actor));
      if (selectedIndex < 0) {
        selectionProblem = `the selected reviewer ${selectionLabel(selection)} is not configured`;
      } else {
        const selected = reviewers[selectedIndex];
        const domainReason = actorDomainRefusal(selected.actor, item);
        const failures = itemFailureCount?.(item.id, selected.command) ?? 0;
        if (domainReason) {
          selectionProblem = `the selected reviewer ${selectionLabel(selection)} is permanently refused — ${domainReason}`;
        } else {
          const down = selected.down;
          if (down && down.retries > 0) {
            selectionProblem = `the selected reviewer ${selectionLabel(selection)} is down after a failed retry`;
          } else if (failures >= 2) {
            selectionProblem = `the selected reviewer ${selectionLabel(selection)} failed twice on this item`;
          }
        }
      }
      if (!selectionProblem) continue;
    }

    const refusals: ConflictRefusal[] = [];
    let available = false;
    for (const [index, reviewer] of reviewers.entries()) {
      const reasons: string[] = [];
      if (selectionProblem && index !== selectedIndex) {
        reasons.push("the human selected another reviewer for this item");
      }
      const domainReason = actorDomainRefusal(reviewer.actor, item);
      if (domainReason) reasons.push(domainReason);
      const modelReason = reviewerModelRefusal(reviewer.actor.model, item, reviewModels);
      if (modelReason) reasons.push(modelReason);
      if (reviewer.down && reviewer.down.retries > 0) {
        reasons.push(`down after a failed retry — ${reviewer.down.cause}`);
      }
      const failures = itemFailureCount?.(item.id, reviewer.command) ?? 0;
      if (failures >= 2) reasons.push("failed twice on this item");
      if (!selectionProblem && !reasons.length) {
        available = true;
        break;
      }
      const label = reviewerLabel(reviewer.actor);
      refusals.push({
        option: `r${index + 1}`,
        agent: reviewer.actor.session,
        ...(reviewer.actor.model ? { model: reviewer.actor.model } : {}),
        command: reviewer.command,
        label,
        reason: reasons.join("; "),
        selectable: !domainReason,
      });
    }
    if (!selectionProblem && (available || refusals.length !== reviewers.length)) continue;

    const key = JSON.stringify({
      coder_model: item.submitted_model ?? null,
      selection_problem: selectionProblem ?? null,
      refusals: refusals.map((r) => [r.agent, r.model ?? null, r.reason]),
    });
    let group = groups.get(key);
    if (!group) {
      group = {
        ...(item.submitted_model ? { coder_model: item.submitted_model } : {}),
        ...(selectionProblem ? { selection_problem: selectionProblem } : {}),
        refusals,
        items: [],
      };
      groups.set(key, group);
    }
    group.items.push({ id: item.id, title: item.title });
  }

  return [...groups.entries()]
    .map(([key, group]) => {
      const itemsInGroup = [...group.items].sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }));
      const cause =
        `coder model ${group.coder_model ?? "undeclared"} — ` +
        [
          ...(group.selection_problem ? [group.selection_problem] : []),
          ...group.refusals.map((r) => `${r.label}: ${r.reason}`),
        ].join("; ");
      return {
        id: conflictId(key),
        cause,
        ...(group.coder_model ? { coder_model: group.coder_model } : {}),
        item_ids: itemsInGroup.map((item) => item.id),
        items: itemsInGroup,
        reviewers: group.refusals.map(({ selectable: _selectable, ...refusal }) => refusal),
        options: [
          ...group.refusals
            .filter((refusal) => refusal.selectable)
            .map((refusal) => ({
              id: refusal.option,
              kind: "agent" as const,
              agent: refusal.agent,
              ...(refusal.model ? { model: refusal.model } : {}),
              label: refusal.label,
            })),
          { id: "human", kind: "human" as const, label: "review personally" },
        ],
      };
    })
    .sort((a, b) => a.id.localeCompare(b.id));
}

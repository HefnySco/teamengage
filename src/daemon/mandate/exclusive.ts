import {
  matchesDispatchFilter,
  parseDispatchFilter,
  type DispatchClause,
  type RunItem,
} from "../../core/dispatch/selector.js";
import type { MandateFixedSlot } from "../../core/mandate/mandate.js";

/** The fixed-steward fields the exclusive-scope planner reads. */
export interface ExclusiveSteward {
  id: string;
  fixed: MandateFixedSlot;
  scope: string;
}

export interface ExclusiveMove {
  item: string;
  from: MandateFixedSlot;
  from_id: string;
  to: MandateFixedSlot;
  to_id: string;
  message: string;
}

export interface ExclusiveRefusal {
  item: string;
  steward: MandateFixedSlot;
  steward_id: string;
  message: string;
}

export interface ExclusiveAmendPlan {
  /** mandate id → final scope after the amend, for every fixed steward */
  scopes: Record<string, string>;
  /** mandate id → final scope, only where it differs from the stored scope */
  changedScopes: Record<string, string>;
  moves: ExclusiveMove[];
  refusals: ExclusiveRefusal[];
}

const upperId = (id: string): string => id.toUpperCase();

/**
 * The exact item id one clause names, or undefined for a pattern. `x` after
 * the first hyphen is a digit wildcard in the selector grammar, so it is a
 * pattern even without `*` or `?`.
 */
function exactClauseId(clause: DispatchClause): string | undefined {
  if (clause.target.kind !== "id") return undefined;
  const raw = clause.target.rawPattern.toUpperCase();
  if (raw.includes("*") || raw.includes("?")) return undefined;
  const hyphen = raw.indexOf("-");
  if (hyphen !== -1) {
    for (let idx = hyphen + 1; idx < raw.length; idx++) {
      if (raw[idx] === "X") return undefined;
    }
  }
  return raw;
}

function exactPositiveIds(scope: string): Set<string> {
  const out = new Set<string>();
  try {
    for (const clause of parseDispatchFilter(scope).clauses) {
      if (clause.negate) continue;
      const id = exactClauseId(clause);
      if (id) out.add(id);
    }
  } catch {
    // the caller validates the amended scope; a bad stored scope simply names no exact id
  }
  return out;
}

function clauseTargetText(clause: DispatchClause): string {
  const target = clause.target;
  switch (target.kind) {
    case "id":
    case "plan":
      return target.rawPattern;
    case "domain":
      return `#${target.domain}`;
    case "batch":
      // TEO-0017: the spec text rebuilds exactly — batch: / batch:seed /
      // batch:grown / batch:B-NNNN round-trip through a scope amend
      return target.membership === "id"
        ? `batch:${target.id}`
        : `batch:${target.membership === "all" ? "" : target.membership}`;
    default:
      return `${target.kind}:${target.name}`;
  }
}

function clauseText(clause: DispatchClause): string {
  const prefix = clause.negate ? "-" : "";
  const plan = clause.target.kind === "plan" ? "plan:" : "";
  const status = clause.status ? `:${clause.status}` : "";
  return `${prefix}${plan}${clauseTargetText(clause)}${status}`;
}

/** The selector in one stable spelling, so machine edits do not duplicate clauses. */
function canonicalScope(scope: string): string {
  const filter = parseDispatchFilter(scope.trim());
  if (filter.clauses.length === 0) return filter.raw;
  return filter.clauses.map(clauseText).join(", ");
}

function negativeExactClause(clause: DispatchClause, id: string): boolean {
  if (!clause.negate || clause.status !== undefined) return false;
  return exactClauseId(clause) === upperId(id);
}

function addNegativeClause(scope: string, id: string): string {
  let filter: ReturnType<typeof parseDispatchFilter>;
  try {
    filter = parseDispatchFilter(scope.trim());
  } catch {
    const base = scope.trim();
    return base ? `${base}, -${id}` : `-${id}`;
  }
  if (filter.clauses.some((clause) => negativeExactClause(clause, id))) {
    return canonicalScope(scope);
  }
  const base = canonicalScope(scope);
  return base ? `${base}, -${id}` : `-${id}`;
}

function removeNegativeClauses(
  scope: string,
  ids: ReadonlySet<string>,
): { scope: string; changed: boolean } {
  let filter: ReturnType<typeof parseDispatchFilter>;
  try {
    filter = parseDispatchFilter(scope.trim());
  } catch {
    return { scope, changed: false };
  }
  const kept: DispatchClause[] = [];
  let changed = false;
  for (const clause of filter.clauses) {
    const exact = exactClauseId(clause);
    if (clause.negate && clause.status === undefined && exact !== undefined && ids.has(exact)) {
      changed = true;
      continue;
    }
    kept.push(clause);
  }
  if (!changed) return { scope, changed: false };
  // an exclusion-only selector means "everything except these"; with the
  // exclusions gone its owner is everything, not the empty off-scope
  if (kept.length === 0) return { scope: "*", changed: true };
  return { scope: kept.map(clauseText).join(", "), changed: true };
}

function coverage(scope: string, itemsById: ReadonlyMap<string, RunItem>): Set<string> {
  const out = new Set<string>();
  if (!scope.trim()) return out;
  let filter: ReturnType<typeof parseDispatchFilter>;
  try {
    filter = parseDispatchFilter(scope.trim());
  } catch {
    return out;
  }
  for (const [key, item] of itemsById) {
    try {
      if (matchesDispatchFilter(filter, item, "work", itemsById)) out.add(key);
    } catch {
      // an item the match cannot read stays outside the mandate match, as in mandateInScope
    }
  }
  return out;
}

function scopeCoversItem(
  scope: string,
  item: RunItem,
  itemsById: ReadonlyMap<string, RunItem>,
): boolean {
  if (!scope.trim()) return false;
  try {
    return matchesDispatchFilter(parseDispatchFilter(scope.trim()), item, "work", itemsById);
  } catch {
    return false;
  }
}

function pushMove(
  moves: ExclusiveMove[],
  item: string,
  from: ExclusiveSteward,
  to: ExclusiveSteward,
): void {
  if (moves.some((m) => m.item === item && m.from_id === from.id && m.to_id === to.id)) return;
  moves.push({
    item,
    from: from.fixed,
    from_id: from.id,
    to: to.fixed,
    to_id: to.id,
    message: `moved ${item} from ${from.fixed} to ${to.fixed}`,
  });
}

/**
 * Plan one fixed steward's scope amend against the other fixed stewards.
 * Exact positive id clauses move their items by adding `-ID` to every other
 * fixed steward that covers them now. When such an id leaves the target
 * scope, only a current owner releases it: the `-ID` clause leaves only the
 * one steward that takes the item back, while the others stay excluded.
 * Every remaining overlap is a refusal: a pattern may not take items silently.
 *
 * The function is pure — ops decides whether to write it (amend) or only
 * report it (dry_run).
 */
export function planExclusiveStewardAmend(input: {
  target: ExclusiveSteward;
  stewards: ExclusiveSteward[];
  scope: string;
  items: RunItem[];
}): ExclusiveAmendPlan {
  const itemsById = new Map<string, RunItem>();
  for (const item of input.items) itemsById.set(upperId(item.id), item);

  const scopes = new Map<string, string>();
  for (const steward of input.stewards) scopes.set(steward.id, steward.scope.trim());
  const originalScopes = new Map(scopes);
  const target = input.stewards.find((m) => m.id === input.target.id) ?? input.target;
  const oldScope = target.scope.trim();
  const newScope = input.scope.trim();
  scopes.set(target.id, newScope);

  const coversNow = (stewardId: string, itemKey: string): boolean => {
    const item = itemsById.get(itemKey);
    return item !== undefined && scopeCoversItem(scopes.get(stewardId) ?? "", item, itemsById);
  };
  const coversBefore = (stewardId: string, itemKey: string): boolean => {
    const item = itemsById.get(itemKey);
    return item !== undefined && scopeCoversItem(originalScopes.get(stewardId) ?? "", item, itemsById);
  };

  const moves: ExclusiveMove[] = [];
  const newExact = exactPositiveIds(newScope);
  for (const key of [...newExact].sort()) {
    const item = itemsById.get(key);
    if (!item || !coversNow(target.id, key)) continue;
    for (const other of input.stewards) {
      if (other.id === target.id) continue;
      if (!coversNow(other.id, key)) continue;
      scopes.set(other.id, addNegativeClause(scopes.get(other.id) ?? "", item.id));
      pushMove(moves, item.id, other, target);
    }
  }

  const oldExact = exactPositiveIds(oldScope);
  const released = [...oldExact].filter((key) => !newExact.has(key)).sort();
  for (const key of released) {
    const item = itemsById.get(key);
    if (!item) continue;
    if (!coversBefore(target.id, key)) continue;
    if (coversNow(target.id, key)) continue;
    if (input.stewards.some((other) => other.id !== target.id && coversNow(other.id, key))) {
      continue;
    }

    const probeSet = new Set([key]);
    const candidates: Array<{ steward: ExclusiveSteward; scope: string }> = [];
    for (const other of input.stewards) {
      if (other.id === target.id) continue;
      const currentScope = scopes.get(other.id) ?? "";
      const stripped = removeNegativeClauses(currentScope, probeSet);
      if (!stripped.changed) continue;
      if (!scopeCoversItem(stripped.scope, item, itemsById)) continue;
      candidates.push({ steward: other, scope: stripped.scope });
    }
    if (!candidates.length) continue;

    const exactCandidates = candidates.filter(({ steward }) =>
      exactPositiveIds(scopes.get(steward.id) ?? "").has(key),
    );
    const chosen = exactCandidates[0] ?? candidates[0];
    scopes.set(chosen.steward.id, chosen.scope);
    if (coversNow(chosen.steward.id, key)) pushMove(moves, item.id, target, chosen.steward);
  }

  const coverages = new Map<string, Set<string>>();
  for (const steward of input.stewards) {
    coverages.set(steward.id, coverage(scopes.get(steward.id) ?? "", itemsById));
  }
  const refusals: ExclusiveRefusal[] = [];
  for (const [key, item] of itemsById) {
    const owners = input.stewards.filter((steward) => coverages.get(steward.id)?.has(key));
    if (owners.length < 2) continue;
    const blamed = owners.filter((owner) => owner.id !== target.id);
    for (const owner of blamed.length ? blamed : owners) {
      refusals.push({
        item: item.id,
        steward: owner.fixed,
        steward_id: owner.id,
        message: `${item.id} is covered by ${owner.fixed}`,
      });
    }
  }

  const finalScopes = Object.fromEntries(scopes);
  const changedScopes: Record<string, string> = {};
  for (const steward of input.stewards) {
    const next = finalScopes[steward.id] ?? "";
    if (next !== steward.scope.trim()) changedScopes[steward.id] = next;
  }
  return {
    scopes: finalScopes,
    changedScopes,
    moves,
    refusals,
  };
}

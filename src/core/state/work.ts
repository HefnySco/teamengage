import {
  conditionHolds,
  expandFrom,
  expandTo,
  initialStatusOf,
  typeSpec,
  type ConditionEvalCtx,
  type Pack,
} from "../pack/load.js";
import { ACTOR_KINDS, type PackRelation, type PackTransition } from "../pack/schema.js";
import type { Actor } from "../model/actor.js";
import { ForbiddenError, InvalidTransitionError, ValidationError } from "../model/errors.js";
import { relationRefs } from "../model/refs.js";
import { SYSTEM_CLOCK, type Clock } from "../clock/clock.js";
import { dateFlagNames, dateFlags } from "../clock/dates.js";

/**
 * A work node — one flat record the pack's type, status, fields and
 * relations describe. The executor is pack-free: every type, status,
 * relation id and rule comes from the Pack it is handed (TE-0475 / K9-2).
 */
export type WorkNode = Record<string, unknown> & {
  id: string;
  type: string;
  status: string;
};

/** Persistence surface a work-node executor writes through. */
export interface WorkNodeStore {
  read(id: string): WorkNode | undefined;
  write(node: WorkNode): void;
  appendRecord?(node: WorkNode, stream: string, record: Record<string, unknown>): void | Promise<void>;
}

/** In-memory store — the executor tests and small tooling use it directly. */
export class MemoryWorkNodeStore implements WorkNodeStore {
  readonly nodes = new Map<string, WorkNode>();
  readonly records: Array<{ node: string; stream: string; record: Record<string, unknown> }> = [];
  read(id: string): WorkNode | undefined {
    const n = this.nodes.get(id);
    return n === undefined ? undefined : { ...n };
  }
  write(node: WorkNode): void {
    this.nodes.set(node.id, { ...node });
  }
  appendRecord(node: WorkNode, stream: string, record: Record<string, unknown>): void {
    this.records.push({ node: node.id, stream, record: { ...record } });
  }
}

export interface WorkNodeActor {
  kind: string;
  session: string;
  machine: string;
  [key: string]: unknown;
}

const kindName = (kind: string) => kind as (typeof ACTOR_KINDS)[number];

function actorRecord(actor: WorkNodeActor): Record<string, unknown> {
  return { ...actor };
}

function gateAllows(gate: string, action: string, actor: WorkNodeActor): void {
  const [agent, human, daemon] = ACTOR_KINDS;
  if (gate === "any") return;
  if (gate === human && actor.kind !== human) {
    throw new ForbiddenError(`${action} is a human-only action`);
  }
  if (gate === agent && actor.kind !== agent) {
    throw new ForbiddenError(`${action} is an agent-only action`);
  }
  if (gate === daemon && actor.kind !== daemon) {
    throw new ForbiddenError(`${action} is a daemon-only action`);
  }
  if (gate === "human_or_daemon" && actor.kind === agent) {
    throw new ForbiddenError(`${action} is a human-only action`);
  }
  if (gate === "agent_or_human" && actor.kind === daemon) {
    throw new ForbiddenError(`daemon cannot ${action}`);
  }
  // holder/reviewer gates need claim and reviewer context the bare work-node
  // executor does not carry. They belong to the claim-owning state machine.
  if (!["any", human, agent, daemon, "human_or_daemon", "agent_or_human"].includes(gate)) {
    throw new ForbiddenError(`gate '${gate}' needs claim context`);
  }
}

function relationSpec(pack: Pack, relation: string): PackRelation {
  const rel = pack.relations?.find((r) => r.id === relation);
  if (!rel) throw new ValidationError(`unknown relation '${relation}'`);
  return rel;
}

function entries(value: unknown): unknown[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? [...value] : [value];
}

function edgeRef(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (value !== null && typeof value === "object" && typeof (value as { to?: unknown }).to === "string") {
    return (value as { to: string }).to;
  }
  return undefined;
}

function edgeCount(value: unknown): number {
  return relationRefs({ x: value } as never, { field: "x" } as never).length;
}

/**
 * Generic work-node effects executor (TE-0475 / K9-2): create nodes,
 * create ordered children, write fields, write relation edge objects,
 * append records and fire pack transitions. It carries no domain
 * vocabulary — every rule it applies is read from the Pack.
 */
export class WorkNodeEffects {
  constructor(
    readonly pack: Pack,
    readonly store: WorkNodeStore,
    readonly clock: Clock = SYSTEM_CLOCK,
  ) {}

  /** Create one node on its type's initial status unless a status is given. */
  createNode(input: {
    type: string;
    id: string;
    fields?: Record<string, unknown>;
    status?: string;
  }): WorkNode {
    const t = typeSpec(this.pack, input.type);
    if (!t) throw new ValidationError(`unknown node type '${input.type}'`);
    if (this.store.read(input.id) !== undefined) throw new ValidationError(`node '${input.id}' already exists`);
    const status = input.status ?? initialStatusOf(this.pack, input.type);
    if (!this.pack.statusIds.includes(status)) throw new ValidationError(`unknown status '${status}'`);
    if (t.statuses !== undefined && !t.statuses.includes(status)) {
      throw new ValidationError(`type '${input.type}' does not use status '${status}'`);
    }
    const node: WorkNode = { id: input.id, type: input.type, status, ...(input.fields ?? {}) };
    this.checkTypeFields(node);
    this.store.write(node);
    return { ...node };
  }

  /** Create children and append their refs to the parent's ordered relation field. */
  createOrderedChildren(
    parent: WorkNode,
    relation: string,
    childType: string,
    children: Array<{ id: string; fields?: Record<string, unknown>; status?: string }>,
  ): WorkNode[] {
    const rel = relationSpec(this.pack, relation);
    if (!rel.ordered || rel.child === undefined) throw new ValidationError(`relation '${relation}' is not an ordered child relation`);
    const made = children.map((child) => this.createNode({ type: childType, ...child }));
    const next: WorkNode = {
      ...parent,
      [rel.field]: [...entries(parent[rel.field]), ...made.map((n) => n.id)],
    };
    this.writeNode(next);
    return made;
  }

  /** Write a field patch after type membership validation, then persist the node. */
  writeFields(node: WorkNode, patch: Record<string, unknown>): WorkNode {
    const next: WorkNode = { ...node, ...patch, id: node.id, type: node.type, status: node.status };
    this.checkTypeFields(next);
    this.writeNode(next);
    return { ...next };
  }

  /** Write one relation edge object; pin instance fields copy off the target node. */
  writeRelationEdge(input: {
    node: WorkNode;
    relation: string;
    to: string;
    instance?: Record<string, unknown>;
    replace?: boolean;
  }): WorkNode {
    const rel = relationSpec(this.pack, input.relation);
    const target = this.store.read(input.to);
    const edge: Record<string, unknown> = { to: input.to, ...(input.instance ?? {}) };
    for (const [name, spec] of Object.entries(rel.instance_fields ?? {})) {
      if (spec.pin === undefined) continue;
      if (target !== undefined) edge[name] = target[spec.pin];
      else if (edge[name] === undefined) throw new ValidationError(`edge target '${input.to}' does not exist`);
    }
    const current = entries(input.node[rel.field]);
    const existing = new Set(current.map(edgeRef).filter((x): x is string => x !== undefined));
    let value: unknown;
    if (rel.cardinality?.max === 1) {
      value = edge;
    } else if (existing.has(input.to)) {
      value = current.map((x) => (edgeRef(x) === input.to ? edge : x));
    } else {
      value = [...current, edge];
      const max = rel.cardinality?.max;
      if (typeof max === "number" && edgeCount(value) > max) {
        throw new ValidationError(`relation '${input.relation}' allows at most ${max} targets`);
      }
    }
    const next: WorkNode = { ...input.node, [rel.field]: value };
    this.writeNode(next);
    return { ...next };
  }

  /** Append one record stream entry through the store. */
  async appendRecord(node: WorkNode, stream: string, record: Record<string, unknown>): Promise<void> {
    if (!this.pack.records?.some((r) => r.id === stream)) throw new ValidationError(`unknown record stream '${stream}'`);
    if (this.store.appendRecord === undefined) throw new ValidationError(`record stream '${stream}' has no store`);
    await this.store.appendRecord(node, stream, { ...record });
  }

  /**
   * Fire a declared transition. `target` chooses one member of a multi-target
   * `to` list; without it a multi-target transition is ambiguous. Declared
   * `when` conditions evaluate through the extended condition context.
   */
  fire(input: {
    node: WorkNode;
    action: string;
    actor: WorkNodeActor;
    target?: string;
    data?: Record<string, unknown>;
  }): WorkNode {
    const row = this.transitionRow(input.node, input.action, input.actor, input.data ?? {});
    if (row === undefined) {
      throw new InvalidTransitionError(
        `cannot ${input.action} while ${input.node.status}`,
        input.node.status,
        input.action,
      );
    }
    const targets = expandTo(row);
    let status = input.node.status;
    if (targets !== null) {
      if (input.target !== undefined) {
        if (!targets.has(input.target)) {
          throw new InvalidTransitionError(
            `${input.action} cannot move ${input.node.status} to ${input.target}`,
            input.node.status,
            input.action,
          );
        }
        status = input.target;
      } else if (targets.size === 1) {
        status = [...targets][0];
      } else {
        throw new InvalidTransitionError(
          `${input.action} reaches several statuses — choose a target`,
          input.node.status,
          input.action,
        );
      }
    }
    const next: WorkNode = { ...input.node, status };
    this.writeNode(next);
    return { ...next };
  }

  /** Probe the admitted path without mutating. */
  admits(node: WorkNode, action: string, actor: WorkNodeActor, data: Record<string, unknown> = {}): boolean {
    try {
      return this.transitionRow(node, action, actor, data) !== undefined;
    } catch {
      return false;
    }
  }

  private transitionRow(
    node: WorkNode,
    action: string,
    actor: WorkNodeActor,
    data: Record<string, unknown>,
  ): PackTransition | undefined {
    const rows = this.pack.transitions.filter(
      (t) =>
        t.action === action &&
        (t.types === undefined || t.types.includes(node.type)) &&
        expandFrom(t.from, this.pack.statusIds, this.pack.terminal).has(node.status),
    );
    for (const row of rows) {
      try {
        gateAllows(row.by, action, actor);
      } catch {
        continue;
      }
      const ctx: ConditionEvalCtx = {
        actor: { ...actorRecord(actor), ...(data.actor as Record<string, unknown> | undefined) },
        machine: actor.machine,
        pack: this.pack,
        node: (id) => this.store.read(id),
      };
      const flags = dateFlagNames(this.pack);
      const derived = flags.size ? dateFlags(this.pack, node, this.clock.now()) : [];
      const ok = (row.when ?? []).every((name) => {
        if (flags.has(name)) return derived.includes(name);
        const spec = this.pack.conditions?.[name];
        if (spec === undefined) return false;
        return conditionHolds(spec, node, ctx);
      });
      if (ok) return row;
    }
    return undefined;
  }

  private writeNode(node: WorkNode): void {
    if (!this.pack.statusIds.includes(node.status)) throw new ValidationError(`unknown status '${node.status}'`);
    this.checkTypeFields(node);
    this.store.write(node);
  }

  private checkTypeFields(node: WorkNode): void {
    const t = typeSpec(this.pack, node.type);
    if (!t) throw new ValidationError(`unknown node type '${node.type}'`);
    if (t.fields === undefined) return;
    const allowed = new Set(["id", "type", ...t.fields]);
    for (const key of Object.keys(node)) {
      if (!allowed.has(key)) throw new ValidationError(`type '${node.type}' does not declare field '${key}'`);
    }
  }
}

/** Actor constructor for callers that hold a kernel Actor already. */
export function workActor(actor: Actor): WorkNodeActor {
  return { ...actor, kind: kindName(actor.kind) };
}

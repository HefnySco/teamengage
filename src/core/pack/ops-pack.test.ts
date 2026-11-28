import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect } from "vitest";
import YAML from "yaml";
import {
  accessRelations,
  leaseRelations,
  loadPack,
  packCandidates,
  validatePack,
  type Pack,
} from "./load.js";
import { metaRef, metaRefs, orderedFields, relationRefs } from "../model/refs.js";
import type { ItemMeta } from "../model/item.js";
import type { Claim } from "../model/claim.js";
import { ForbiddenError } from "../model/errors.js";
import { checkRelationAccess, type Actor, type TransitionCtx } from "../state/machine.js";
import {
  Index,
  leaseAdmission,
  leasePath,
  leaseStateOf,
  type IndexedItem,
  type LeaseRecord,
} from "../index/index.js";
import { JobState, JobStepState } from "../ops/job.js";
import { StepKind } from "../ops/playbook.js";
import { EDGE_KINDS } from "../ops/machine.js";

/**
 * TE-0280 (C1): the ops pack — ops described in the SE-0073 pack form.
 * The pack must load and validate through the same loader the teamengage
 * pack uses, and every '# GAP: <id>' comment in it must have a row in
 * docs/OPS-PACK-FIT.md. The fit report itself is a doc — the test checks
 * the contract, not the prose.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const PACK_PATH = packCandidates("ops").find((p) => p.includes("packs/ops/pack.yaml"))!;
const FIT_PATH = join(HERE, "..", "..", "..", "docs", "OPS-PACK-FIT.md");

const pack: Pack = loadPack(PACK_PATH, "ops");
const packText = readFileSync(PACK_PATH, "utf8");
const fitText = readFileSync(FIT_PATH, "utf8");

/** the '# GAP: <id>' comment ids, in file order, deduplicated */
function gapIds(): string[] {
  return [...new Set([...packText.matchAll(/#\s*GAP:\s*([a-z0-9-]+)/g)].map((m) => m[1]))];
}

describe("the ops pack (TE-0280)", () => {
  it("loads with loadPack() and validates with validatePack()", () => {
    expect(pack.name).toBe("ops");
    const raw = YAML.parse(packText);
    expect(() => validatePack(raw, PACK_PATH)).not.toThrow();
  });

  it("declares the types playbook, job, step and machine", () => {
    const ids = pack.types.map((t) => t.id);
    for (const t of ["playbook", "job", "step", "machine"]) {
      expect(ids, `type ${t}`).toContain(t);
    }
  });

  it("maps every JobState to a pack status on a kernel phase", () => {
    for (const s of JobState.options) {
      const spec = pack.statuses.find((x) => x.id === s);
      expect(spec, `JobState ${s}`).toBeDefined();
      expect(pack.phases).toContain(spec!.phase);
    }
  });

  it("maps every JobStepState to a pack status on a kernel phase", () => {
    for (const s of JobStepState.options) {
      const spec = pack.statuses.find((x) => x.id === s);
      expect(spec, `JobStepState ${s}`).toBeDefined();
      expect(pack.phases).toContain(spec!.phase);
    }
  });

  it("terminal job and step states are terminal statuses", () => {
    for (const s of ["succeeded", "stopped", "aborted", "passed", "skipped"]) {
      expect(pack.terminal.has(s), `status ${s}`).toBe(true);
    }
  });

  it("waiting and failed are flags on in_progress, not phases", () => {
    expect(pack.statuses.find((s) => s.id === "waiting")?.flag).toBe("awaiting");
    expect(pack.statuses.find((s) => s.id === "failed")?.flag).toBe("pauses");
  });

  it("has_steps declares ordered: true — the step list order is relation data (TE-0293)", () => {
    const rel = pack.relations?.find((r) => r.id === "has_steps");
    expect(rel?.ordered).toBe(true);
    expect(orderedFields(pack)).toContain("steps");
  });

  it("metaRefs returns an ordered field's refs in stored order — no sort, no dedupe", () => {
    const field = pack.relations!.find((r) => r.ordered)!.field;
    const meta = { [field]: ["ST-0003", "ST-0001", "ST-0002", "ST-0001"] } as unknown as ItemMeta;
    expect(metaRefs(meta, field)).toEqual(["ST-0003", "ST-0001", "ST-0002", "ST-0001"]);
  });

  it("validatePack refuses ordered on a non-list field", () => {
    const raw = YAML.parse(readFileSync(PACK_PATH, "utf8")) as Record<string, unknown>;
    const rels = raw.relations as Array<Record<string, unknown>>;
    rels.find((r) => r.id === "target_machine")!.ordered = true; // field: machine — a scalar ref
    expect(() => validatePack(raw, PACK_PATH)).toThrow(/ordered.*not a ref list/);
  });

  it("instance_of binds the playbook edge to a pinned sha256 (TE-0292)", () => {
    const rel = pack.relations?.find((r) => r.instance_of);
    expect(rel?.id).toBe("instance_of");
    expect(rel?.instance_of).toBe(true);
    expect(rel?.instance_fields?.sha256).toEqual({ kind: "string", pin: "sha256" });
  });

  it("metaRefs resolves {to, …} edge objects — scalar and list (TE-0292)", () => {
    const meta = {
      playbook: { to: "PB-0007", sha256: "a1b2" },
      steps: [{ to: "ST-0001", note: "x" }, "ST-0002"],
    } as unknown as ItemMeta;
    expect(metaRef(meta, "playbook")).toBe("PB-0007");
    expect(metaRefs(meta, "playbook")).toEqual(["PB-0007"]);
    expect(metaRefs(meta, "steps")).toEqual(["ST-0001", "ST-0002"]);
    expect(metaRefs(meta, "missing")).toEqual([]);
  });

  it("a relation consumer reads edge objects unchanged — the blocking edge (TE-0292)", () => {
    // inject items directly: the teamengage pack's blocking edge is depends_on
    const node = (meta: Record<string, unknown>): IndexedItem => ({
      meta: meta as ItemMeta,
      sections: [],
      artifacts: [],
      checks: [],
      path: `items/GL/${meta.id}.md`,
      blocked: false,
      paused: false,
      blocks: [],
      children: [],
      allocations: [],
      found_here: [],
      ready: false,
      turn: "agent",
    });
    const idx = new Index("<no-plans>");
    idx.items.set("GL-0001", node({ id: "GL-0001", type: "task", title: "a", status: "done" }));
    idx.items.set(
      "GL-0002",
      node({ id: "GL-0002", type: "task", title: "b", status: "ready", depends_on: [{ to: "GL-0001", sha256: "a1b2" }] }),
    );
    idx.items.set(
      "GL-0003",
      node({ id: "GL-0003", type: "task", title: "c", status: "ready", depends_on: [{ to: "GL-0002" }] }),
    );
    idx.setClaim(null); // run derive
    expect(idx.get("GL-0002")!.blocked).toBe(false); // the edge's `to` resolved → done dep satisfies
    expect(idx.get("GL-0002")!.ready).toBe(true);
    expect(idx.get("GL-0003")!.blocked).toBe(true); // GL-0002 is ready — not satisfied
    expect(idx.get("GL-0001")!.blocks).toEqual(["GL-0002"]);
  });

  it("a relation consumer reads edge objects unchanged — the child edge (TE-0292)", () => {
    const node = (meta: Record<string, unknown>): IndexedItem => ({
      meta: meta as ItemMeta,
      sections: [],
      artifacts: [],
      checks: [],
      path: `items/TE/${meta.id}.md`,
      blocked: false,
      paused: false,
      blocks: [],
      children: [],
      allocations: [],
      found_here: [],
      ready: false,
      turn: "agent",
    });
    const idx = new Index("<no-plans>");
    idx.items.set("TE-0001", node({ id: "TE-0001", type: "epic", title: "plan", status: "in_progress" }));
    idx.items.set(
      "GL-0004",
      node({ id: "GL-0004", type: "task", title: "d", status: "ready", parent: { to: "TE-0001" } }),
    );
    idx.setClaim(null);
    expect(idx.get("TE-0001")!.children).toEqual(["GL-0004"]); // the `to` resolves — the roll-up sees the part
    expect(idx.get("TE-0001")!.plan_state).toBe("ready");
  });

  it("validatePack refuses a pin naming an undeclared pack field (TE-0292)", () => {
    const raw = YAML.parse(readFileSync(PACK_PATH, "utf8")) as Record<string, unknown>;
    const rels = raw.relations as Array<Record<string, unknown>>;
    rels.find((r) => r.id === "instance_of")!.instance_fields = {
      sha256: { kind: "string", pin: "nowhere" },
    };
    expect(() => validatePack(raw, PACK_PATH)).toThrow(/pins undeclared field 'nowhere'/);
  });

  it("validatePack refuses instance_fields on a non-ref field (TE-0292)", () => {
    const raw = YAML.parse(readFileSync(PACK_PATH, "utf8")) as Record<string, unknown>;
    const rels = raw.relations as Array<Record<string, unknown>>;
    const rel = rels.find((r) => r.id === "target_machine")!;
    rel.field = "title"; // a string field — not ref-carrying
    rel.instance_fields = { note: { kind: "string" } };
    expect(() => validatePack(raw, PACK_PATH)).toThrow(/instance_fields on non-ref field 'title'/);
  });

  it("validatePack refuses instance_of without exactly one pin instance field (TE-0292)", () => {
    const raw = () =>
      YAML.parse(readFileSync(PACK_PATH, "utf8")) as Record<string, unknown>;
    const rels = (r: Record<string, unknown>) => r.relations as Array<Record<string, unknown>>;
    const noPin = raw();
    rels(noPin).find((r) => r.id === "instance_of")!.instance_fields = { note: { kind: "string" } };
    expect(() => validatePack(noPin, PACK_PATH)).toThrow(/exactly one pin instance field/);
    const twoPins = raw();
    rels(twoPins).find((r) => r.id === "instance_of")!.instance_fields = {
      sha256: { kind: "string", pin: "sha256" },
      version: { kind: "string", pin: "version" },
    };
    expect(() => validatePack(twoPins, PACK_PATH)).toThrow(/exactly one pin instance field/);
  });

  it("declares the four machine edge kinds as relations over `edges`, matched on kind (TE-0294)", () => {
    const expected: Array<[string, string]> = [
      ["deploys_to", "deploy"],
      ["sync_to", "sync"],
      ["shadow_of", "shadow_of"],
      ["talks_to", "talks_to"],
    ];
    for (const [id, kind] of expected) {
      const rel = pack.relations?.find((r) => r.id === id);
      expect(rel, `relation ${id}`).toBeDefined();
      expect(rel?.field).toBe("edges");
      expect(rel?.to).toEqual(["machine"]);
      expect(rel?.match).toEqual({ kind });
      expect(rel?.instance_fields?.kind.values).toEqual([...EDGE_KINDS]);
    }
  });

  it("the relation-scoped read returns only edge objects matching the discriminator (TE-0294)", () => {
    const rel = pack.relations!.find((r) => r.id === "deploys_to")!;
    const meta = {
      edges: [
        { kind: "deploy", to: "MC-0001", repo: "app" },
        { kind: "sync", to: "MC-0002" },
        "MC-0009", // a bare ref never matches
        { kind: "deploy", to: "MC-0003" },
      ],
    } as unknown as ItemMeta;
    expect(relationRefs(meta, rel)).toEqual(["MC-0001", "MC-0003"]);
    // the unfiltered read still returns every object's ref
    expect(metaRefs(meta, "edges")).toEqual(["MC-0001", "MC-0002", "MC-0009", "MC-0003"]);
  });

  it("a relation without match reads every entry in its field (TE-0294)", () => {
    const rel = pack.relations!.find((r) => r.id === "has_steps")!;
    const meta = { steps: ["ST-0001", { to: "ST-0002", x: 1 }] } as unknown as ItemMeta;
    expect(relationRefs(meta, rel)).toEqual(metaRefs(meta, "steps"));
    expect(relationRefs(meta, rel)).toEqual(["ST-0001", "ST-0002"]);
  });

  it("validatePack refuses a match naming an undeclared instance field (TE-0294)", () => {
    const raw = YAML.parse(readFileSync(PACK_PATH, "utf8")) as Record<string, unknown>;
    const rels = raw.relations as Array<Record<string, unknown>>;
    rels.find((r) => r.id === "deploys_to")!.match = { nowhere: "deploy" };
    expect(() => validatePack(raw, PACK_PATH)).toThrow(/matches on undeclared instance field 'nowhere'/);
  });

  it("validatePack refuses match on a field that is not an object list (TE-0294)", () => {
    const raw = YAML.parse(readFileSync(PACK_PATH, "utf8")) as Record<string, unknown>;
    const rels = raw.relations as Array<Record<string, unknown>>;
    const rel = rels.find((r) => r.id === "target_machine")!; // field: machine — a scalar ref
    rel.match = { kind: "deploy" };
    rel.instance_fields = { kind: { kind: "string" } };
    expect(() => validatePack(raw, PACK_PATH)).toThrow(/match but field 'machine' is not an object list/);
  });

  it("validatePack refuses a match value outside the instance field's values (TE-0294)", () => {
    const raw = YAML.parse(readFileSync(PACK_PATH, "utf8")) as Record<string, unknown>;
    const rels = raw.relations as Array<Record<string, unknown>>;
    rels.find((r) => r.id === "deploys_to")!.match = { kind: "deploys" };
    expect(() => validatePack(raw, PACK_PATH)).toThrow(/matches on 'deploys' — not a 'kind' value/);
  });

  it("locks declares the lease relation property (TE-0295)", () => {
    const rel = pack.relations?.find((r) => r.id === "locks");
    expect(rel?.lease).toEqual({
      exclusive: true,
      held_by: ["running", "waiting", "failed"],
      paths: "ops/locks/{target}.yaml",
    });
    // the allocates stand-in is out — a lease is a stored record, not a
    // claim allocation
    expect(rel?.allocates).toBeUndefined();
    expect(leaseRelations(pack).map((l) => l.relation.id)).toEqual(["locks"]);
    expect(leasePath(rel!.lease!, "cloud")).toBe("ops/locks/cloud.yaml");
  });

  it("a lease is live on record + held_by status + unexpired; exclusive refuses a second take (TE-0295)", () => {
    const spec = pack.relations!.find((r) => r.id === "locks")!.lease!;
    const record: LeaseRecord = {
      target: "cloud",
      holder: "laptop-0007",
      machine: "laptop",
      ts: new Date().toISOString(),
    };
    const holder = (status: string) => ({ meta: { status } as unknown as ItemMeta });
    // record present + holder on a held_by status → live
    expect(leaseStateOf(spec, record, holder("running"))).toBe("live");
    expect(leaseStateOf(spec, record, holder("waiting"))).toBe("live");
    expect(leaseStateOf(spec, record, holder("failed"))).toBe("live");
    // no record → no lease
    expect(leaseStateOf(spec, undefined, holder("running"))).toBe("none");
    // exclusive: a second lease write on the live target is refused
    const busy = leaseAdmission(spec, "cloud", record, holder("running"));
    expect(busy.ok).toBe(false);
    expect(busy.reason).toContain("laptop-0007");
    // a dead lease is free to take; a non-exclusive spec never refuses
    expect(leaseAdmission(spec, "cloud", record, holder("succeeded")).ok).toBe(true);
    expect(leaseAdmission({ ...spec, exclusive: false }, "cloud", record, holder("running")).ok).toBe(true);
  });

  it("the holder leaving held_by releases the lease; an expired lease is dead (TE-0295)", () => {
    const spec = pack.relations!.find((r) => r.id === "locks")!.lease!;
    const record: LeaseRecord = {
      target: "cloud",
      holder: "laptop-0007",
      machine: "laptop",
      ts: new Date().toISOString(),
    };
    const holder = (status: string) => ({ meta: { status } as unknown as ItemMeta });
    // a terminal job releases the record; a gone holder frees it too
    expect(leaseStateOf(spec, record, holder("succeeded"))).toBe("released");
    expect(leaseStateOf(spec, record, holder("aborted"))).toBe("released");
    expect(leaseStateOf(spec, record, undefined)).toBe("released");
    // expiry: record ts + the holder's TTL field — the stale record is dead
    const expiring = { ...spec, expires: { field: "lease_ttl" } };
    const now = Date.now();
    const stale = {
      ...record,
      ts: new Date(now - 2 * 3_600_000).toISOString(),
    };
    const ttlHolder = (ttl: string) => ({
      meta: { status: "running", lease_ttl: ttl } as unknown as ItemMeta,
    });
    expect(leaseStateOf(expiring, stale, ttlHolder("1h"), now)).toBe("expired");
    expect(leaseStateOf(expiring, stale, ttlHolder("1h"), now)).not.toBe("live");
    // inside the TTL the lease stays live; no readable TTL cannot expire it
    expect(leaseStateOf(expiring, record, ttlHolder("1h"), now)).toBe("live");
    expect(leaseStateOf(expiring, stale, { meta: { status: "running" } as unknown as ItemMeta }, now)).toBe("live");
  });

  it("validatePack refuses held_by statuses the pack does not declare (TE-0295)", () => {
    const raw = YAML.parse(readFileSync(PACK_PATH, "utf8")) as Record<string, unknown>;
    const rels = raw.relations as Array<Record<string, unknown>>;
    (rels.find((r) => r.id === "locks")!.lease as Record<string, unknown>).held_by = [
      "running",
      "nowhere",
    ];
    expect(() => validatePack(raw, PACK_PATH)).toThrow(/held by undeclared status 'nowhere'/);
  });

  it("validatePack refuses lease on a record path without {target} and expires on an undeclared field (TE-0295)", () => {
    const parse = () =>
      YAML.parse(readFileSync(PACK_PATH, "utf8")) as Record<string, unknown>;
    const rels = (r: Record<string, unknown>) => r.relations as Array<Record<string, unknown>>;
    const noTarget = parse();
    (rels(noTarget).find((r) => r.id === "locks")!.lease as Record<string, unknown>).paths =
      "ops/locks/lock.yaml";
    expect(() => validatePack(noTarget, PACK_PATH)).toThrow(/no \{target\} placeholder/);
    const badField = parse();
    (rels(badField).find((r) => r.id === "locks")!.lease as Record<string, unknown>).expires = {
      field: "nowhere",
    };
    expect(() => validatePack(badField, PACK_PATH)).toThrow(/expires on undeclared field 'nowhere'/);
  });

  it("locks declares access: {write: agent_or_human} (TE-0297)", () => {
    const rel = pack.relations?.find((r) => r.id === "locks");
    expect(rel?.access).toEqual({ write: "agent_or_human" });
    expect(accessRelations(pack).map((a) => a.relation.id)).toEqual(["locks"]);
  });

  it("an add needs access.write; a drop needs access.remove — default the write gate (TE-0297)", () => {
    const rel = pack.relations!.find((r) => r.id === "locks")!;
    const ctx: TransitionCtx = { now: new Date().toISOString() };
    const actor = (kind: Actor["kind"], session = kind): Actor => ({ kind, session, machine: "dt" });
    const job = (target?: string) =>
      ({ id: "JB-0001", type: "job", status: "running", ...(target ? { target } : {}) }) as unknown as ItemMeta;
    // an add: the daemon is outside agent_or_human — refused; agent and human pass
    expect(() => checkRelationAccess(rel, job(), job("cloud"), actor("daemon"), ctx)).toThrow(ForbiddenError);
    expect(() => checkRelationAccess(rel, job(), job("cloud"), actor("agent", "a@dt#1"), ctx)).not.toThrow();
    expect(() => checkRelationAccess(rel, job(), job("cloud"), actor("human"), ctx)).not.toThrow();
    // a drop: remove defaults to the write gate — the daemon is refused again
    expect(() => checkRelationAccess(rel, job("cloud"), job(), actor("daemon"), ctx)).toThrow(ForbiddenError);
    expect(() => checkRelationAccess(rel, job("cloud"), job(), actor("agent", "a@dt#1"), ctx)).not.toThrow();
    // a declared remove gate splits the directions — drops are daemon-only
    const split = {
      ...rel,
      access: { write: "agent_or_human" as const, remove: "daemon" as const },
    };
    expect(() => checkRelationAccess(split, job("cloud"), job(), actor("agent", "a@dt#1"), ctx)).toThrow(ForbiddenError);
    expect(() => checkRelationAccess(split, job("cloud"), job(), actor("daemon"), ctx)).not.toThrow();
    // kernel-driven removal — a lease release, a claim end — passes no actor
    expect(() => checkRelationAccess(split, job("cloud"), job(), null, ctx)).not.toThrow();
  });

  it("holder gates on a relation read the node's claim like transition gates (TE-0297)", () => {
    const held = {
      ...pack.relations!.find((r) => r.id === "locks")!,
      access: { write: "holder" as const },
    };
    const claim = {
      item: "JB-0001",
      holder: "agent@dt#aa",
      actor: "agent",
      machine: "dt",
      targets: [],
      claimed_at: "2026-01-01",
      last_seen: "2026-01-01",
    } as Claim;
    const ctx: TransitionCtx = { now: new Date().toISOString(), claim };
    const job = (target?: string) =>
      ({ id: "JB-0001", type: "job", status: "running", ...(target ? { target } : {}) }) as unknown as ItemMeta;
    const holder = { kind: "agent", session: "agent@dt#aa", machine: "dt" } as Actor;
    const intruder = { kind: "agent", session: "agent@dt#bb", machine: "dt" } as Actor;
    // the holder writes; another agent is refused with the holder's name
    expect(() => checkRelationAccess(held, job(), job("cloud"), holder, ctx)).not.toThrow();
    expect(() => checkRelationAccess(held, job(), job("cloud"), intruder, ctx)).toThrow(/held by agent@dt#aa/);
    // no claim on the node — the gate refuses like a transition's holder gate
    expect(() => checkRelationAccess(held, job(), job("cloud"), holder, { now: ctx.now })).toThrow(/not claimed/);
    // the human passes a holder gate while a claim exists — same as transitions
    expect(
      () => checkRelationAccess(held, job(), job("cloud"), { kind: "human", session: "human", machine: "dt" }, ctx),
    ).not.toThrow();
  });

  it("validatePack refuses an access gate outside GATES (TE-0297)", () => {
    const raw = YAML.parse(readFileSync(PACK_PATH, "utf8")) as Record<string, unknown>;
    const rels = raw.relations as Array<Record<string, unknown>>;
    rels.find((r) => r.id === "locks")!.access = { write: "nobody" };
    expect(() => validatePack(raw, PACK_PATH)).toThrow(/access\.write/);
  });

  it("carries no '# GAP: gap-lease' comment (TE-0295)", () => {
    expect(gapIds()).not.toContain("gap-lease");
  });

  it("keeps the step kinds and the machine edge kinds as field values", () => {
    for (const k of StepKind.options) {
      expect(pack.fields.kind.values, `step kind ${k}`).toContain(k);
    }
    expect(pack.fields.edges.items).toBe("object");
    // the edge kinds are the kind instance field's values — see the
    // deploys_to/sync_to/shadow_of/talks_to relations (match)
    for (const k of EDGE_KINDS) expect(fitText).toContain(k);
  });

  it("every '# GAP:' comment in pack.yaml has a row in OPS-PACK-FIT.md", () => {
    const gaps = gapIds();
    expect(gaps.length).toBeGreaterThan(0);
    for (const g of gaps) {
      expect(fitText, `gap ${g} named in the fit report`).toContain(g);
    }
  });

  it("the fit report ends with a verdict line", () => {
    expect(/verdict:/i.test(fitText)).toBe(true);
  });
});

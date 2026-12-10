import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect } from "vitest";
import YAML from "yaml";
import {
  actionLabel,
  edgeObservedSpec,
  loadPack,
  packCandidates,
  validatePack,
  validateRegistry,
  type Pack,
} from "./load.js";

/**
 * TE-0323: the fit packs — the App-layer design (docs/KERNEL.md 'The App
 * layer') tested on paper against four pack shapes: the planned apps
 * pack plus imagined PMO, lawyer and personal packs, all fixtures under
 * test/fixtures/fit-packs/. Only this test loads them, never the runtime.
 *
 * Where the schema has no construct a fixture carries a '# GAP: <id>'
 * marker — a real key on one line (its syntax is the proposal) or a
 * comment quoting the intended YAML. Each pack must pass validatePack
 * once its GAP lines are left out, and docs/APP-PACK-FIT.md must list
 * every gap id the fixtures use.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(HERE, "..", "..", "..", "test", "fixtures", "fit-packs");
const FIT_PATH = join(HERE, "..", "..", "..", "docs", "APP-PACK-FIT.md");
const STRATEGY_PATH = join(
  HERE,
  "..",
  "..",
  "..",
  "demos",
  "strategy",
  "packs",
  "strategy",
  "pack.yaml",
);
const STRATEGY_FIT_PATH = join(HERE, "..", "..", "..", "docs", "STRATEGY-PACK-FIT.md");
const FOCUS_PATH = join(
  HERE,
  "..",
  "..",
  "..",
  "demos",
  "focus",
  "packs",
  "focus",
  "pack.yaml",
);
const FOCUS_WS_PATH = join(HERE, "..", "..", "..", "demos", "focus", "workspace.yaml");

/** a pack.yaml text with every '# GAP:' line removed */
function stripGaps(text: string): string {
  return text
    .split("\n")
    .filter((l) => !/#\s*GAP:/.test(l))
    .join("\n");
}

/** the '# GAP: <id>' ids a fixture names, in file order, deduplicated */
function gapIds(text: string): string[] {
  return [...new Set([...text.matchAll(/#\s*GAP:\s*([A-Za-z0-9-]+)/g)].map((m) => m[1]))];
}

function loadFixture(file: string): { pack: Pack; text: string; path: string } {
  const path = join(FIXTURES, file);
  const text = readFileSync(path, "utf8");
  return { pack: validatePack(YAML.parse(stripGaps(text)), path), text, path };
}

function loadStrategyPack(): { pack: Pack; text: string; path: string } {
  const text = readFileSync(STRATEGY_PATH, "utf8");
  return {
    pack: validatePack(YAML.parse(stripGaps(text)), STRATEGY_PATH),
    text,
    path: STRATEGY_PATH,
  };
}

function loadFocusPack(): { pack: Pack; text: string; path: string } {
  const text = readFileSync(FOCUS_PATH, "utf8");
  return {
    pack: validatePack(YAML.parse(stripGaps(text)), FOCUS_PATH),
    text,
    path: FOCUS_PATH,
  };
}

const files = readdirSync(FIXTURES)
  .filter((f) => f.endsWith(".pack.yaml"))
  .sort();

describe("the fit packs (TE-0323)", () => {
  it("ships the planned apps pack plus the three imagined packs", () => {
    expect(files).toEqual([
      "apps.pack.yaml",
      "lawyer.pack.yaml",
      "personal.pack.yaml",
      "pmo.pack.yaml",
    ]);
  });

  for (const file of files) {
    it(`${file} passes validatePack once its GAP lines are left out`, () => {
      const { pack } = loadFixture(file);
      expect(pack.name).toBe(file.replace(/\.pack\.yaml$/, ""));
    });
  }

  it("every '# GAP: <id>' in the fixtures has a row in docs/APP-PACK-FIT.md", () => {
    const fitText = readFileSync(FIT_PATH, "utf8");
    for (const file of files) {
      for (const id of gapIds(readFileSync(join(FIXTURES, file), "utf8"))) {
        expect(fitText, `${file}: ${id}`).toContain(id);
      }
    }
  });

  it("each imagined pack carries a guideline type — proposed/active/superseded, a files glob and an inherited check", () => {
    for (const file of ["pmo.pack.yaml", "lawyer.pack.yaml", "personal.pack.yaml"]) {
      const { pack } = loadFixture(file);
      const rawText = readFileSync(join(FIXTURES, file), "utf8");
      const g = pack.types.find((t) => t.id === "guideline");
      expect(g, `${file}: guideline type`).toBeDefined();
      expect(g?.claimable).toBe(false);
      expect(g?.statuses).toEqual(["proposed", "active", "superseded"]);
      expect(g?.initial).toBe("proposed");
      expect(g?.fields).toContain("applies_to");
      expect(g?.fields).toContain("check");
      expect(g?.fields).toContain("review_question");
      expect(rawText, `${file}: guidelines document glob`).toContain(".guideline.md");
      expect(rawText, `${file}: an example guideline node`).toContain("Example node");
    }
  });

  it("the landed TE-0526 construct: every fit pack declares folder sets with descriptive fields only", () => {
    for (const file of files) {
      const { pack } = loadFixture(file);
      expect(pack.folder_sets?.length, `${file}: folder_sets`).toBeGreaterThan(0);
      for (const set of pack.folder_sets ?? []) {
        expect(set.accepts.length).toBeGreaterThan(0);
        for (const field of Object.values(set.fields ?? {})) {
          expect(["text", "tag", "color", "icon", "order"]).toContain(field.kind);
        }
      }
    }
  });

  it("the landed K-a constructs: pmo and lawyer declare observed instance fields (TE-0326)", () => {
    const pmo = loadFixture("pmo.pack.yaml").pack;
    expect(edgeObservedSpec(pmo, "deployed_at", "rag")?.max_age).toBe("30d");
    expect(edgeObservedSpec(pmo, "deployed_at", "kpi")?.max_age).toBe("30d");
    const lawyer = loadFixture("lawyer.pack.yaml").pack;
    expect(edgeObservedSpec(lawyer, "filed_in", "filing_status")?.max_age).toBe("14d");
  });

  it("the landed K-b and K-c constructs survive stripGaps on the pmo pack (TE-0497)", () => {
    const pmo = loadFixture("pmo.pack.yaml").pack;
    expect(pmo.types.find((t) => t.id === "asset")?.keys).toEqual(["id", "code", "aliases"]);
    expect(pmo.types.find((t) => t.id === "site")?.keys).toEqual(["id", "name"]);
    const appliesTo = pmo.relations?.find((r) => r.id === "applies_to");
    expect(appliesTo?.instance_fields?.paths).toBeDefined();
    const deployedAt = pmo.relations?.find((r) => r.id === "deployed_at");
    expect(deployedAt?.context).toEqual({ show: ["rag", "kpi"], on: ["brief"] });
  });

  it("the landed G1 constructs: date fields declare a drives block (TE-0398)", () => {
    const pmo = loadFixture("pmo.pack.yaml").pack;
    expect(pmo.fields.deadline?.drives?.flags).toEqual({
      due_soon: { offset: "-7d", attention: true },
      overdue: "0d",
    });
    expect(pmo.fields.milestones?.drives?.member).toBe("due");
    const lawyer = loadFixture("lawyer.pack.yaml").pack;
    expect(lawyer.fields.limitation_date?.drives?.flags).toEqual({
      limitation_near: "-60d",
      limitation_passed: "0d",
    });
    const personal = loadFixture("personal.pack.yaml").pack;
    expect(personal.fields.expires?.drives?.recur).toBe("365d");
  });

  it("the landed TE-0477 construct: an observed max age can read a node's duration field", () => {
    const pmo = loadFixture("pmo.pack.yaml").pack;
    expect(pmo.observed?.asset_health?.max_age_field).toBe("review_every");
    expect(pmo.observed?.asset_health?.max_age).toBeUndefined();
    expect(pmo.fields.review_every?.kind).toBe("string");
  });

  it("the landed G3 constructs: pmo's kpi and personal's observed declare a bounded history (TE-0399)", () => {
    const pmo = loadFixture("pmo.pack.yaml").pack;
    expect(edgeObservedSpec(pmo, "deployed_at", "kpi")?.history).toEqual({ keep: 12 });
    const personal = loadFixture("personal.pack.yaml").pack;
    expect(personal.observed?.mileage?.history).toEqual({ keep: 12 });
    expect(personal.observed?.warranty_state?.history).toEqual({ keep_for: "365d" });
  });

  it("the landed TE-0419 construct: personal declares a pack-owned node field", () => {
    const personal = loadFixture("personal.pack.yaml").pack;
    expect(personal.node_fields?.nickname).toEqual({ kind: "string", optional: true });
    // merged into the field map — the asset's field set may name it
    expect(personal.fields.nickname).toBeDefined();
    expect(personal.types.find((t) => t.id === "asset")?.fields).toContain("nickname");
  });

  it("the landed TE-0421 construct: pmo declares agent action labels", () => {
    const pmo = loadFixture("pmo.pack.yaml").pack;
    expect(pmo.ui?.actions).toEqual({ start: "launch", gate: "weigh", pass_gate: "pass" });
    expect(actionLabel(pmo, "start")).toBe("launch");
    expect(actionLabel(pmo, "cancel")).toBe("cancel");
  });

  it("the landed TE-0506 constructs: localized display strings", () => {
    const pmo = loadFixture("pmo.pack.yaml").pack;
    expect(pmo.meta?.title).toEqual({ en: "PMO", ar: "مكتب إدارة المشاريع" });
    expect(pmo.statuses.find((s) => s.id === "proposed")?.display?.label).toEqual({ en: "proposed", ar: "مقترح" });
    expect(pmo.types.find((t) => t.id === "asset")?.display?.label).toEqual({ en: "asset", ar: "أصل" });
    expect(pmo.fields.title?.label).toEqual({ en: "title", ar: "العنوان" });
    const ui = pmo.transitions.find((t) => t.action === "start")?.ui;
    expect((Array.isArray(ui) ? ui[0] : ui)?.label).toEqual({ en: "start", ar: "ابدأ" });
  });

  it("the landed TE-0422 construct: pmo's project declares its node sections", () => {
    const pmo = loadFixture("pmo.pack.yaml").pack;
    expect(pmo.types.find((t) => t.id === "project")?.sections).toEqual(["Charter", "Risks"]);
    // a type with no list keeps the kernel's own section set
    expect(pmo.types.find((t) => t.id === "site")?.sections).toBeUndefined();
  });

  it("the landed TE-0456 construct: pmo declares an automatic daemon cancel on overdue", () => {
    const pmo = loadFixture("pmo.pack.yaml").pack;
    const row = pmo.transitions.find((t) => t.action === "cancel" && t.auto === true);
    expect(row).toMatchObject({ by: "daemon", when: ["overdue"], auto: true });
  });

  it("the landed TE-0474 constructs: YAML documents, workspace collections and validation rules", () => {
    const pmo = loadFixture("pmo.pack.yaml").pack;
    const runbook = pmo.types.find((t) => t.id === "runbook");
    expect(runbook?.document).toEqual({
      form: "yaml",
      id: "name",
      sha256: "sha256",
      path: "runbooks/{name}.runbook.yaml",
    });
    expect(runbook?.validate?.[0].rule).toBe("required_member");
    const environment = pmo.types.find((t) => t.id === "environment");
    expect(environment?.workspace_collection).toEqual({ key: "environments" });
    // TE-0475 / K9-2: writable document paths, holder-field leases and the
    // extended condition subjects are pack schema constructs too
    const reserve = pmo.relations?.find((r) => r.id === "reserves_site");
    expect(reserve?.lease).toMatchObject({
      holder_field: "project",
      paths: "pmo/locks/{target}/{holder}.yaml",
    });
    expect(pmo.conditions?.own_writer_machine).toEqual({ writer_machine: true });
    expect(pmo.conditions?.actor_is_human?.actor).toMatchObject({ field: "kind", equals: "human" });
    expect(pmo.conditions?.first_gate_in_force?.across).toMatchObject({
      relation: "gates",
      field: "release_version",
    });
    expect(environment?.reusable).toBe(true);
  });


  it("the landed TE-0520 construct: the strategy demo ships a pack-scoped skill", () => {
    const skill = join(dirname(STRATEGY_PATH), "skills", "strategy-ingest", "SKILL.md");
    expect(existsSync(skill)).toBe(true);
    expect(readFileSync(FIT_PATH, "utf8")).toContain("pack-scoped skills");
    expect(readFileSync(join(FIXTURES, "README.md"), "utf8")).toContain("pack-scoped skill");
  });

  it("the strategy pack passes validatePack once its GAP lines are left out", () => {
    const { pack } = loadStrategyPack();
    expect(pack.name).toBe("strategy");
    expect(validateRegistry([pack]).get("strategy")).toBeDefined();
  });

  it("the strategy pack models the org layer, the goal tree, the KPI data and the unit gate", () => {
    const { pack } = loadStrategyPack();
    for (const type of [
      "cycle",
      "pillar",
      "strategic_goal",
      "goal",
      "kpi",
      "initiative",
      "checkin",
      "org_unit",
      "person",
      "guideline",
    ]) {
      expect(
        pack.types.find((t) => t.id === type),
        type,
      ).toBeDefined();
    }
    expect(pack.types.find((t) => t.id === "pillar")?.container).toBe(true);
    expect(pack.fields.weight?.kind).toBe("number");
    expect(pack.fields.owner?.kind).toBe("string");
    expect(pack.fields.target_value?.kind).toBe("number");
    expect(pack.fields.unit?.kind).toBe("ref");
    expect(pack.fields.executor?.values).toEqual(["agent", "human"]);
    expect(pack.observed?.kpi_value?.history).toEqual({ keep: 12 });

    const partOf = pack.relations?.find((r) => r.id === "part_of");
    expect(partOf).toMatchObject({
      field: "parent",
      child: "container",
      rolls_up: true,
      pauses: true,
    });
    expect(partOf?.shape).toMatchObject({
      pillar: ["cycle"],
      strategic_goal: ["pillar"],
      goal: ["strategic_goal"],
      kpi: ["goal", "strategic_goal"],
      initiative: ["goal"],
      checkin: ["goal", "kpi", "initiative"],
    });
    expect(partOf?.rollup).toEqual({ weight: "weight" });
    const unit = pack.relations?.find((r) => r.id === "accountable_unit");
    expect(unit).toMatchObject({ field: "unit", inherits_down: "part_of" });
    const contributes = pack.relations?.find((r) => r.id === "contributes_to");
    expect(contributes?.instance_fields?.weight).toBeDefined();
    const appliesTo = pack.relations?.find((r) => r.id === "applies_to");
    expect(appliesTo?.inherits).toEqual(["check", "review_question"]);
    const governedBy = pack.relations?.find((r) => r.id === "governed_by");
    expect(governedBy?.writes).toEqual({ at: "in_progress", from_inherits: "applies_to" });

    const kpi = pack.types.find((t) => t.id === "kpi");
    expect(kpi?.spawns).toEqual({
      on: "checkin_due",
      template: "checkin_template",
      memory: "last_checkin_spawn_at",
    });
    expect(pack.fields.next_checkin?.drives?.recur).toEqual({ field: "cadence" });
    expect(pack.fields.ends_on?.drives?.flags).toEqual({
      closing_soon: { offset: "-14d", attention: true },
      cycle_overdue: "0d",
    });

    expect(pack.types.find((t) => t.id === "initiative")?.sections).toEqual(["Plan", "Outcome"]);
    expect(pack.types.find((t) => t.id === "checkin")?.sections).toEqual(["Results", "Learnings"]);
    expect(pack.records?.find((r) => r.id === "checkin_entry")?.storage).toEqual({
      kind: "section",
      section: "Check-in entries",
    });

    const approvals = pack.transitions.filter(
      (t) => t.action === "approve_plan" && t.to === "active",
    );
    expect(approvals.some((t) => t.by === "human" && t.types?.includes("cycle"))).toBe(true);
    const unitApproval = approvals.find((t) => t.by === "unit_approver");
    expect(unitApproval?.types).toEqual(expect.arrayContaining(["goal", "kpi"]));
    expect(
      pack.transitions.some(
        (t) => t.action === "approve_plan" && t.by === "human" && t.types?.includes("initiative") && t.to === "open",
      ),
    ).toBe(true);

    const views = pack.views?.map((v) => v.id) ?? [];
    expect(views).toEqual(
      expect.arrayContaining(["strategy", "org", "initiatives", "people", "scorecard"]),
    );
  });

  it("every '# GAP: <id>' in the strategy pack has a row in docs/STRATEGY-PACK-FIT.md", () => {
    const fitText = readFileSync(STRATEGY_FIT_PATH, "utf8");
    for (const id of gapIds(readFileSync(STRATEGY_PATH, "utf8"))) {
      expect(fitText, `strategy: ${id}`).toContain(id);
    }
  });

  it("the focus demo pack passes validatePack and declares the Focus lifecycle", () => {
    const { pack } = loadFocusPack();
    expect(pack.name).toBe("focus");
    expect(validateRegistry([pack]).get("focus")).toBeDefined();
    // TE-0629: the tagline is the plain string "Focus" — one word in every UI
    expect(pack.meta?.tagline).toBe("Focus");
    // no in_review anywhere — the human reviews their own work
    expect(pack.statuses.map((s) => s.id)).toEqual([
      "draft",
      "ready",
      "in_progress",
      "waiting",
      "done",
      "dropped",
    ]);
    expect(pack.phases).not.toContain("in_review");
    expect(pack.statuses.find((s) => s.id === "waiting")?.flag).toBe("awaiting");
    // every status sits on exactly one turn list — all of them the human's
    expect(pack.turn.human).toEqual(pack.statuses.map((s) => s.id));
    expect(pack.turn.agent).toEqual([]);
    for (const id of ["item", "note", "person"]) {
      expect(pack.types.find((t) => t.id === id), id).toBeDefined();
    }
    // TE-0695: the person card — a document node `for`/`about_person`
    // strings resolve against through its keys (name, aliases, email)
    const person = pack.types.find((t) => t.id === "person")!;
    expect(person.claimable).toBe(false);
    expect(person.files).toBe("people/*.person.md");
    expect(person.keys).toEqual(["id", "name", "keys"]);
    expect(person.fields).toEqual(
      expect.arrayContaining(["name", "keys", "relation", "weight"]),
    );
    expect(person.required).toEqual(["id", "name"]);
    // both person edges are key-resolved references carrying the owe facets
    const rel = (id: string) => pack.relations?.find((r) => r.id === id);
    expect(rel("for")).toMatchObject({
      field: "for",
      to: ["person"],
      resolve: "keys",
      effect: "none",
      reverse: { id: "they_owe_me", label: "They owe me" },
    });
    expect(rel("about_person")).toMatchObject({
      field: "about_person",
      to: ["person"],
      resolve: "keys",
      effect: "none",
      reverse: { id: "i_owe_them", label: "I owe them" },
    });
    // the person vocabulary lives in node_fields — relation is the enum
    // the task fixes, weight defaults to 3
    expect(pack.node_fields?.relation?.values).toEqual([
      "manager",
      "colleague",
      "customer",
      "friend",
      "family",
      "other",
    ]);
    expect(pack.node_fields?.weight).toMatchObject({ kind: "int", min: 1, max: 5, default: 3 });
    expect(pack.node_fields?.about_person?.kind).toBe("string");
    // TE-0647: Focus is the workspace's only pack — the task/schedule
    // compatibility shells are gone and the files carry their own spellings
    expect(pack.types.find((t) => t.id === "task")).toBeUndefined();
    expect(pack.types.find((t) => t.id === "schedule")).toBeUndefined();
    // TE-0648: the routine type is gone — a repeating item carries `repeat`
    expect(pack.types.find((t) => t.id === "routine")).toBeUndefined();
    expect(pack.types.find((t) => t.id === "item")?.claimable).toBe(true);
    expect(pack.types.find((t) => t.id === "note")?.claimable).toBe(false);
    // the item type repeats — a finished `repeat` item spawns its successor
    expect(pack.types.find((t) => t.id === "item")?.repeats).toEqual({
      field: "repeat",
      move: ["start_on", "due"],
      memory: "repeated_at",
    });
    // the TE-0628/TE-0648 next-pick order for Focus
    expect(pack.now).toEqual([
      "priority",
      "start_on",
      "overdue",
      "due_today",
      "waiting_on_me_oldest",
      "fits_minutes",
      "parked_started",
      "age",
    ]);
    // TE-0629 review fix: the view filter is equality-only and the spec
    // has no sort — today and waiting name pack screens that compute the
    // date math and the age order themselves; by_role stays a board
    const view = (id: string) => pack.views?.find((v) => v.id === id);
    expect(view("today")?.screen).toBe("screens/today.js");
    expect(view("today")?.kit).toBe(1);
    expect(view("waiting")?.screen).toBe("screens/waiting.js");
    expect(view("waiting")?.kit).toBe(1);
    expect(view("by_role")?.screen).toBeUndefined();
  });

  it("the focus pack lets the human walk an item through every status", () => {
    const { pack } = loadFocusPack();
    // TE-0647: the files carry the document type spellings now — `item` is
    // the only work type the rows name
    const rows = pack.transitions.filter((t) => t.types?.includes("item"));
    const lands = (action: string, to: string | undefined) =>
      rows.some((t) => t.action === action && (to === undefined || t.to === to));
    // inbox → to do → doing → waiting → done, plus dropped and the way back
    expect(lands("approve_plan", "ready")).toBe(true);
    expect(lands("claim", "in_progress")).toBe(true);
    expect(lands("release", "ready")).toBe(true);
    expect(lands("ask", "waiting")).toBe(true);
    expect(lands("answer", "in_progress")).toBe(true);
    expect(lands("complete", "done")).toBe(true);
    expect(lands("drop", "dropped")).toBe(true);
    expect(lands("to_draft", "draft")).toBe(true);
    expect(lands("undrop", "draft")).toBe(true);
    // no row passes through in_review and none is agent-gated — the human
    // is the only actor, so every item row's gate admits a human call
    for (const t of rows) {
      expect(t.by, `${t.action}`).not.toBe("agent");
      expect(t.by, `${t.action}`).not.toBe("daemon");
    }
    // TE-0647: the one daemon seat — the spawn sweep approves a
    // `maturity: ready` template itself (the PMO checkup precedent)
    const approve = rows.find((t) => t.action === "approve_plan");
    expect(approve?.by).toBe("human_or_daemon");
  });

  it("the focus demo workspace stands alone — focus is its only pack", () => {
    const ws = YAML.parse(readFileSync(FOCUS_WS_PATH, "utf8")) as Record<string, unknown>;
    expect(ws.packs).toEqual(["focus"]);
    expect(ws.name).toBe("demo_focus");
  });

  it("the apps pack's cross-pack edges resolve in the registry with teamengage and ops", () => {
    const apps = loadFixture("apps.pack.yaml").pack;
    const teamengage = loadPack(
      packCandidates("teamengage").find((p) => p.includes("packs/teamengage/pack.yaml")),
      "teamengage",
    );
    const ops = loadPack(
      packCandidates("ops").find((p) => p.includes("packs/ops/pack.yaml")),
      "ops",
    );
    const registry = validateRegistry([apps, teamengage, ops]);
    expect(registry.get("apps")).toBeDefined();
    expect(registry.get("teamengage")).toBeDefined();
    expect(registry.get("ops")).toBeDefined();
  });
});

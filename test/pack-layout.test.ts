import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { DaemonCtx, WorkspaceRuntime } from "../src/daemon/server/context.js";
import type { WorkspaceOps as WorkspaceOpsT } from "../src/daemon/api/ops.js";
import { daemonApi } from "../src/cli/client.js";

/**
 * TE-0662: a pack type's `layout:` — header chips, a strip band and
 * foldable sections for the type's fields, each entry carrying a widget
 * and tone rules. The loader refuses bad placements; GET
 * /api/items/<id> serves the resolved layout as `layout` with the
 * stored values, the matched tone and the editable flag, plus `rest`
 * for the Fields panel.
 *
 * The fixture is the shipped teamengage pack plus node_fields and a
 * `layout:` on `task` shaped on the epic's Focus sample (header
 * priority/due/size, strip a start→end range and repeat, sections plan
 * and memory). The sample's strip range reads start_on and due, but the
 * sample also places due in the header — the loader refuses a field
 * placed twice, so the fixture's range reads start_on and review_by
 * instead and keeps every other sample element. TE_PACK_PATH binds the
 * fixture before the model modules load (same pattern as
 * editable-fields.test.ts).
 */

const here = dirname(fileURLToPath(import.meta.url));

function item(plansDir: string, id: string, type: string, title: string, fields: Record<string, unknown> = {}) {
  const prefix = id.split("-")[0];
  mkdirSync(join(plansDir, "items", prefix), { recursive: true });
  const extra = Object.entries(fields)
    .map(([k, v]) => `${k}: ${typeof v === "string" ? JSON.stringify(v) : JSON.stringify(v)}`)
    .join("\n");
  writeFileSync(
    join(plansDir, "items", prefix, `${id}.md`),
    `---\nid: ${id}\ntype: ${type}\ntitle: ${title}\nstatus: ready\nversion: 1\n${extra}\n---\n\n## Summary\nx\n`,
  );
}

let home: string;
let plansDir: string;
let wsr: WorkspaceRuntime;
let _ops: WorkspaceOpsT;
let ctx: DaemonCtx;
let daemon: { close: () => Promise<void> };
interface FixtureEntry {
  field?: string;
  fields?: string[];
  block?: string;
  widget?: string;
  label?: unknown;
  icon?: string;
  hide_empty?: boolean;
  span?: number;
  relative?: boolean;
  tone?: Record<string, string>;
}
interface FixtureSection {
  id: string;
  label?: unknown;
  hint?: unknown;
  open?: boolean;
  columns?: number;
  show_when?: { status: string[] };
  hide_empty?: boolean;
  fields: (string | FixtureEntry)[];
}
interface FixturePack {
  name: string;
  fields: Record<string, Record<string, unknown>>;
  node_fields?: Record<string, Record<string, unknown>>;
  types: {
    id: string;
    fields?: string[];
    editable?: string[];
    layout?: {
      header?: (string | FixtureEntry)[];
      strip?: (string | FixtureEntry)[];
      blocks?: string[];
      body?: { tabs?: string[] };
      deps?: { gate?: boolean };
      agent_fold?: string[];
      sections?: (string | FixtureSection)[];
    };
  }[];
  [key: string]: unknown;
}
let packRaw: FixturePack;
let packPath: string;

/** the epic sample's layout, with the due-in-header / due-in-range
 *  collision resolved toward review_by (see the file header) */
function sampleLayout() {
  return {
    header: [
      { field: "priority", widget: "chip", tone: { now: "danger", soon: "warning", later: "muted" } },
      { field: "due", widget: "date", relative: true, tone: { overdue: "danger", today: "warning" } },
      { field: "size", widget: "chip", icon: "clock", hide_empty: true },
    ],
    strip: [
      { fields: ["start_on", "review_by"], widget: "range", label: { en: "when", ar: "متى" } },
      { field: "repeat", widget: "text", icon: "repeat", hide_empty: true },
    ],
    sections: [
      {
        id: "plan",
        label: { en: "Plan", ar: "الخطة" },
        open: true,
        columns: 2,
        show_when: { status: ["ready", "in_progress", "waiting"] },
        fields: ["for", { field: "role", widget: "chip" }, { field: "context", widget: "markdown", span: 2 }],
      },
      {
        id: "roles",
        hide_empty: true,
        fields: [{ field: "design_profiles", widget: "tags", hide_empty: true }],
      },
      {
        id: "memory",
        fields: [{ field: "remembered", widget: "tags", hide_empty: true }],
      },
    ],
  };
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-layout-"));
  const root = join(home, "ws");
  plansDir = join(root, ".teamengage");
  mkdirSync(plansDir, { recursive: true });
  mkdirSync(join(root, "packs", "fixture"), { recursive: true });
  writeFileSync(join(plansDir, "workspace.yaml"), "name: ws\nprefix: WS\npacks: [fixture]\n");

  const shipped = join(here, "..", "src", "packs", "teamengage", "pack.yaml");
  packRaw = YAML.parse(readFileSync(shipped, "utf8")) as FixturePack;
  packRaw.name = "fixture";
  // the Focus sample's priority is an enum (now/soon/later); the Forge
  // pack's int priority is re-declared for the fixture
  packRaw.fields.priority = { kind: "enum", values: ["now", "soon", "later"], optional: true, default: "soon" };
  packRaw.node_fields = {
    ...(packRaw.node_fields ?? {}),
    for: { kind: "string", optional: true, label: { en: "for", ar: "لـ" } },
    role: { kind: "enum", values: ["support", "analyst", "ba", "answers"], optional: true },
    size: { kind: "enum", values: ["5m", "30m", "2h"], optional: true },
    due: { kind: "date", optional: true },
    start_on: { kind: "date", optional: true },
    review_by: { kind: "date", optional: true },
    repeat: { kind: "string", optional: true },
    context: { kind: "string", optional: true },
    remembered: { kind: "array", items: "string", optional: true },
    // TE-0846: the apps pack's design_profiles shape — an App's selected
    // design roles, drawn as tags in the item layout
    design_profiles: { kind: "array", items: "string", optional: true },
    estimate: { kind: "int", optional: true },
  };
  for (const t of packRaw.types) {
    if (t.id === "task") {
      t.fields = [
        ...(t.fields ?? []),
        "for",
        "role",
        "size",
        "due",
        "start_on",
        "review_by",
        "repeat",
        "context",
        "remembered",
        "design_profiles",
        "estimate",
      ];
      t.editable = ["start_on", "due", "priority", "repeat", "context", "estimate"];
      t.layout = sampleLayout();
    }
    // TE-0665: a kernel-block layout — the acceptance sample, on `bug`
    if (t.id === "bug") {
      t.layout = {
        blocks: ["deps", "body"],
        body: { tabs: ["simple"] },
        deps: { gate: false },
        sections: ["notes", "history"],
        agent_fold: [],
      };
    }
  }
  packPath = join(root, "packs", "fixture", "pack.yaml");
  writeFileSync(packPath, YAML.stringify(packRaw));
  mkdirSync(join(root, "packs", "fixture", "screens"), { recursive: true });
  copyFileSync(
    join(here, "..", "src", "packs", "teamengage", "screens", "plans.js"),
    join(root, "packs", "fixture", "screens", "plans.js"),
  );

  // the FakeClock sits on 2026-12-08 — due 2026-12-05 is overdue, due
  // 2026-12-08 is today, due 2026-12-20 is future
  item(plansDir, "WS-0001", "task", "layout target", {
    priority: "now",
    due: "2026-12-05",
    size: "30m",
    start_on: "2026-12-01",
    review_by: "2026-12-20",
    repeat: "7d",
    for: "me",
    role: "ba",
    context: "PC",
    remembered: ["a", "b"],
    design_profiles: ["database", "web", "middleware"],
    estimate: 3,
  });
  item(plansDir, "WS-0002", "epic", "no layout");
  item(plansDir, "WS-0003", "task", "draft sparse");
  item(plansDir, "WS-0004", "task", "due today", { due: "2026-12-08", design_profiles: ["web"] });
  item(plansDir, "WS-0005", "bug", "block layout");

  // WS-0003 sits on draft — write it after the helper's ready default
  const sparse = join(plansDir, "items", "WS", "WS-0003.md");
  writeFileSync(
    sparse,
    readFileSync(sparse, "utf8").replace("status: ready", "status: draft"),
  );

  execFileSync("git", ["init", "-b", "main"], { cwd: plansDir });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plansDir });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plansDir });
  execFileSync("git", ["add", "-A"], { cwd: plansDir });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plansDir });

  process.env.TE_PACK_PATH = packPath;
  vi.resetModules();
  const [{ resolveWorkspace }, { PlansStore }, { SessionRegistry }, { WorkspaceOps }, { FakeClock }, { EventBus }, { registerApiRoutes }, { startDaemon }] =
    await Promise.all([
      import("../src/core/config/config.js"),
      import("../src/daemon/store/store.js"),
      import("../src/daemon/sessions/sessions.js"),
      import("../src/daemon/api/ops.js"),
      import("../src/core/clock/clock.js"),
      import("../src/daemon/api/events.js"),
      import("../src/daemon/api/api.js"),
      import("../src/daemon/server/server.js"),
    ]);
  const ws = resolveWorkspace(root, { home });
  const clock = new FakeClock("2026-12-08T00:00:00.000Z");
  const store = new PlansStore(ws, "test", clock);
  await store.init();
  wsr = { ws, store };
  const sessions = new SessionRegistry("test", undefined, clock);
  _ops = new WorkspaceOps(wsr, sessions, undefined, home, clock);
  ctx = { home, machine: "test", workspaces: new Map([["ws", wsr]]), sessions, bus: new EventBus() };
  daemon = await startDaemon({ home, register: (app) => registerApiRoutes(app, ctx) });
}, 30_000);

afterAll(async () => {
  await daemon?.close();
  delete process.env.TE_PACK_PATH;
  vi.resetModules();
  rmSync(home, { recursive: true, force: true });
});

describe("pack loader layout: validation (TE-0662)", () => {
  it("the epic-sample layout loads; the same pack without layout loads unchanged", async () => {
    const { validatePack } = await import("../src/core/pack/load.js");
    const withLayout = validatePack(structuredClone(packRaw), packPath);
    const task = withLayout.types.find((t) => t.id === "task");
    expect(task?.layout?.header).toHaveLength(3);
    const without = structuredClone(packRaw);
    for (const t of without.types) if (t.id === "task") delete t.layout;
    const plain = validatePack(without, packPath);
    expect(plain.types.find((t) => t.id === "task")?.layout).toBeUndefined();
  });

  it("refuses each bad placement with a reason naming the type and the field or section", async () => {
    const { validatePack } = await import("../src/core/pack/load.js");
    const mutate = (fn: (t: FixturePack["types"][number]) => void) => {
      const bad = structuredClone(packRaw);
      for (const t of bad.types) if (t.id === "task") fn(t);
      return bad;
    };
    // a field outside the pack fields map
    expect(() =>
      validatePack(mutate((t) => (t.layout = { header: [{ field: "nosuch" }] })), packPath),
    ).toThrow(/type 'task'.*'nosuch'/s);
    // a widget that does not fit the kind — date on an enum
    expect(() =>
      validatePack(mutate((t) => (t.layout = { header: [{ field: "role", widget: "date" }] })), packPath),
    ).toThrow(/type 'task'.*widget 'date'.*'role'/s);
    // a tone key outside the enum values
    expect(() =>
      validatePack(
        mutate((t) => (t.layout = { header: [{ field: "priority", widget: "chip", tone: { bogus: "danger" } }] })),
        packPath,
      ),
    ).toThrow(/type 'task'.*'priority'.*'bogus'/s);
    // a tone key that is not a date key on a date field
    expect(() =>
      validatePack(
        mutate((t) => (t.layout = { header: [{ field: "due", widget: "date", tone: { now: "danger" } }] })),
        packPath,
      ),
    ).toThrow(/type 'task'.*'due'.*'now'/s);
    // a field placed two times
    expect(() =>
      validatePack(mutate((t) => (t.layout = { header: ["priority", { field: "priority" }] })), packPath),
    ).toThrow(/type 'task'.*'priority'.*twice/s);
    // a duplicate section id
    expect(() =>
      validatePack(
        mutate((t) =>
          (t.layout = {
            sections: [
              { id: "plan", fields: ["for"] },
              { id: "plan", fields: ["role"] },
            ],
          }),
        ),
        packPath,
      ),
    ).toThrow(/type 'task'.*section 'plan'.*twice/s);
    // a show_when status the type does not declare
    expect(() =>
      validatePack(
        mutate((t) =>
          (t.layout = {
            sections: [{ id: "plan", show_when: { status: ["bogus_status"] }, fields: ["for"] }],
          }),
        ),
        packPath,
      ),
    ).toThrow(/type 'task'.*section 'plan'.*'bogus_status'/s);
    // a section id that clashes with a kernel section name
    expect(() =>
      validatePack(mutate((t) => (t.layout = { sections: [{ id: "notes", fields: ["for"] }] })), packPath),
    ).toThrow(/type 'task'.*section 'notes'.*kernel/s);
  });

  it("TE-0665: a kernel-block layout loads; bad block placements are refused naming the type", async () => {
    const { validatePack } = await import("../src/core/pack/load.js");
    const mutate = (fn: (t: FixturePack["types"][number]) => void) => {
      const bad = structuredClone(packRaw);
      for (const t of bad.types) if (t.id === "task") fn(t);
      return bad;
    };
    // the acceptance sample — blocks, one body tab, the deps gate off,
    // kernel section blocks and no agent fold
    expect(() =>
      validatePack(
        mutate(
          (t) =>
            (t.layout = {
              blocks: ["deps", "body"],
              body: { tabs: ["simple"] },
              deps: { gate: false },
              sections: ["notes", "history"],
              agent_fold: [],
            }),
        ),
        packPath,
      ),
    ).not.toThrow();
    // a {block} entry in header and strip places each kernel block once
    expect(() =>
      validatePack(
        mutate((t) => (t.layout = { header: [{ block: "claim" }], strip: [{ block: "deps" }] })),
        packPath,
      ),
    ).not.toThrow();
    // an unknown block name
    expect(() =>
      validatePack(mutate((t) => (t.layout = { blocks: ["bogus"] })), packPath),
    ).toThrow(/type 'task'.*block 'bogus'.*not a known block/s);
    // a block placed two times — header entry and blocks list
    expect(() =>
      validatePack(
        mutate((t) => (t.layout = { header: [{ block: "deps" }], blocks: ["deps"] })),
        packPath,
      ),
    ).toThrow(/type 'task'.*block 'deps'.*twice/s);
    // a section string that is a block but not a kernel section block
    expect(() =>
      validatePack(mutate((t) => (t.layout = { sections: ["deps"] })), packPath),
    ).toThrow(/type 'task'.*section 'deps'.*kernel section block/s);
    // an unknown body tab
    expect(() =>
      validatePack(mutate((t) => (t.layout = { body: { tabs: ["foo"] } })), packPath),
    ).toThrow(/type 'task'.*body tab 'foo'.*not a known tab/s);
    // an agent_fold entry that is not placed
    expect(() =>
      validatePack(mutate((t) => (t.layout = { agent_fold: ["thoughts"] })), packPath),
    ).toThrow(/type 'task'.*agent_fold block 'thoughts'.*not placed/s);
  });
});

interface LayoutEntry {
  name: string;
  fields?: string[];
  kind: string;
  label?: unknown;
  values?: string[];
  value?: unknown;
  widget?: string;
  tone?: string;
  tone_key?: string;
  editable?: boolean;
  icon?: string;
  span?: number;
  relative?: boolean;
}
type LayoutSectionView = { id: string; fields: LayoutEntry[]; [k: string]: unknown };
interface LayoutView {
  header: LayoutEntry[];
  strip: LayoutEntry[];
  blocks: string[];
  body: { tabs: string[] };
  deps: { gate: boolean };
  agent_fold: string[];
  sections: (LayoutSectionView | string)[];
  rest: { name: string }[];
}

describe("GET /api/items/<id> layout (TE-0662)", () => {
  it("returns the resolved layout: header chips, strip, sections, rest — and editable_fields as before", async () => {
    const b = (await daemonApi("GET", "/api/items/WS-0001", undefined, home)) as {
      editable_fields: { name: string }[];
      layout: LayoutView;
    };
    expect(b.editable_fields.map((f) => f.name)).toEqual([
      "start_on",
      "due",
      "priority",
      "repeat",
      "context",
      "estimate",
    ]);
    const layout = b.layout;
    expect(layout).not.toBeNull();

    const priority = layout.header.find((e) => e.name === "priority");
    expect(priority).toMatchObject({
      kind: "enum",
      value: "now",
      widget: "chip",
      tone: "danger",
      tone_key: "now",
      editable: true,
    });
    expect(priority?.values).toEqual(["now", "soon", "later"]);

    const due = layout.header.find((e) => e.name === "due");
    expect(due).toMatchObject({ kind: "date", value: "2026-12-05", widget: "date", relative: true, editable: true });
    // 2026-12-05 is before the fixed clock day 2026-12-08 → overdue → danger
    expect(due?.tone).toBe("danger");
    expect(due?.tone_key).toBe("overdue");

    const range = layout.strip.find((e) => e.widget === "range");
    expect(range?.fields).toEqual(["start_on", "review_by"]);
    expect(range?.value).toEqual(["2026-12-01", "2026-12-20"]);
    expect(range?.label).toEqual({ en: "when", ar: "متى" });

    const plan = layout.sections.find((s): s is LayoutSectionView => typeof s !== "string" && s.id === "plan");
    expect(plan).toBeDefined();
    expect(plan?.fields.map((f) => f.name)).toEqual(["for", "role", "context"]);
    const context = plan?.fields.find((f) => f.name === "context");
    expect(context).toMatchObject({ widget: "markdown", span: 2, editable: true });
    const role = plan?.fields.find((f) => f.name === "role");
    expect(role?.editable).toBe(false);

    // TE-0846: the roles section draws every selected design profile
    const roles = layout.sections.find(
      (s): s is LayoutSectionView => typeof s !== "string" && s.id === "roles",
    );
    expect(roles?.fields).toHaveLength(1);
    expect(roles?.fields[0]).toMatchObject({
      name: "design_profiles",
      widget: "tags",
      value: ["database", "web", "middleware"],
    });

    // rest lists the editable fields no layout entry places — estimate
    expect(layout.rest.map((f) => f.name)).toEqual(["estimate"]);
  });

  it("a date entry with tone {overdue: danger, today: warning} answers danger before today and warning on it", async () => {
    const before = (await daemonApi("GET", "/api/items/WS-0001", undefined, home)) as { layout: LayoutView };
    const dueBefore = before.layout.header.find((e) => e.name === "due");
    expect(dueBefore?.tone).toBe("danger");
    expect(dueBefore?.tone_key).toBe("overdue");

    const today = (await daemonApi("GET", "/api/items/WS-0004", undefined, home)) as { layout: LayoutView };
    const dueToday = today.layout.header.find((e) => e.name === "due");
    expect(dueToday?.value).toBe("2026-12-08");
    expect(dueToday?.tone).toBe("warning");
    expect(dueToday?.tone_key).toBe("today");

    // TE-0846: one selected role still shows — the section is not empty-only noise
    const rolesToday = today.layout.sections.find(
      (s): s is LayoutSectionView => typeof s !== "string" && s.id === "roles",
    );
    expect(rolesToday?.fields[0]?.value).toEqual(["web"]);
  });

  it("a section whose show_when misses the status is left out; hide_empty entries with no value are left out", async () => {
    const b = (await daemonApi("GET", "/api/items/WS-0003", undefined, home)) as { layout: LayoutView };
    // draft is not in plan's show_when [ready, in_progress, waiting]
    expect(b.layout.sections.map((s) => (typeof s === "string" ? s : s.id))).toEqual(["memory"]);
    // size, repeat and remembered carry hide_empty and no value → gone
    expect(b.layout.header.map((e) => e.name)).toEqual(["priority", "due"]);
    expect(b.layout.strip.map((e) => e.widget)).toEqual(["range"]);
    const memory = b.layout.sections.find((s): s is LayoutSectionView => typeof s !== "string");
    expect(memory?.fields).toEqual([]);
  });

  it("a type with no layout returns the default item-page layout", async () => {
    const b = (await daemonApi("GET", "/api/items/WS-0002", undefined, home)) as {
      layout: LayoutView;
      editable_fields: unknown[];
    };
    expect(b.layout.header).toEqual([{ block: "dispatch_badge" }]);
    expect(b.layout.strip).toEqual([]);
    expect(b.layout.blocks).toEqual(["review", "deps", "body", "claim"]);
    expect(b.layout.body).toEqual({
      tabs: ["simple", "technical", "walkthrough", "evidence"],
    });
    expect(b.layout.deps).toEqual({ gate: true });
    expect(b.layout.sections).toEqual(["dependencies", "notes", "thoughts", "history"]);
    expect(b.layout.agent_fold).toEqual(["deps", "body", "thoughts", "history"]);
    expect(b.layout.rest).toEqual([]);
    expect(b.editable_fields).toEqual([]);
  });

  it("a type with a kernel-block layout returns its blocks, tabs, gate, sections and agent_fold", async () => {
    const b = (await daemonApi("GET", "/api/items/WS-0005", undefined, home)) as { layout: LayoutView };
    const layout = b.layout;
    expect(layout.blocks).toEqual(["deps", "body"]);
    expect(layout.body).toEqual({ tabs: ["simple"] });
    expect(layout.deps).toEqual({ gate: false });
    expect(layout.sections).toEqual(["notes", "history"]);
    expect(layout.agent_fold).toEqual([]);
    // the undeclared header inherits the default dispatch badge
    expect(layout.header).toEqual([{ block: "dispatch_badge" }]);
  });
});

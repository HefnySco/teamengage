import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import YAML from "yaml";
import { loadUnits, unitFindings } from "../src/core/ops/unit.js";
import { loadMachines } from "../src/core/ops/machine.js";
import { loadApps } from "../src/core/ops/apps.js";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { startDaemon, type DaemonHandle } from "../src/daemon/server/server.js";
import type { DaemonCtx } from "../src/daemon/server/context.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { EventBus } from "../src/daemon/api/events.js";
import { registerApiRoutes } from "../src/daemon/api/api.js";
import { loadPack } from "../src/core/pack/load.js";
import { relationContextLines, type ContextEnv } from "../src/core/pack/context.js";
import type { IndexedItem } from "../src/core/index/index.js";
import type { ItemMeta } from "../src/core/model/item.js";

const here = dirname(fileURLToPath(import.meta.url));
const appJs = readFileSync(join(here, "../web/app.js"), "utf8");

/**
 * TE-0657 — units/*.unit.md: one drone/rover/boat/plane/sitl vehicle with
 * a DroneEngage identity, a machine/App companion, modules, peripherals
 * and rules. The ops pack's declared rules do the semantic checks;
 * unitFindings supplies the document nodes plus the machine and App
 * nodes the companion rules resolve against.
 */

const doc = (fm: Record<string, unknown>, body = "") => `---\n${YAML.stringify(fm)}---\n${body}`;

function unitDoc(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "DRONE-01",
    title: "drone_cairo",
    kind: "drone",
    de: { unit_id: "drone_cairo", group_id: "andruav" },
    companion: "cloud",
    modules: [{ name: "de_comm", on: true }],
    peripherals: [{ name: "IMX500 camera" }],
    rules: ["never power two boards on the same bus"],
    ...over,
  };
}

describe("unit documents (TE-0657)", () => {
  let root: string;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "te-units-"));
    mkdirSync(join(root, "machines"), { recursive: true });
    mkdirSync(join(root, "apps"), { recursive: true });
    mkdirSync(join(root, "units"), { recursive: true });
    writeFileSync(
      join(root, "machines", "cloud.machine.md"),
      doc({ id: "cloud", host: "cloud.local", kind: "vps" }),
    );
    writeFileSync(
      join(root, "machines", "edge.machine.md"),
      doc({ id: "edge", host: "edge.local" }),
    );
    writeFileSync(
      join(root, "apps", "andruav_android_app.app.md"),
      "---\nid: andruav_android_app\ntitle: Andruav Android App\nstatus: active\nkind: module\n---\n\nthe phone app\n",
    );
    // the clean unit — parses with defaults for the absent lists
    writeFileSync(join(root, "units", "DRONE-01.unit.md"), doc(unitDoc(), "free notes\n"));
    // same de.unit_id, still active — the identity collision
    writeFileSync(
      join(root, "units", "DRONE-02.unit.md"),
      doc(unitDoc({ id: "DRONE-02", companion: "andruav_android_app" })),
    );
    // same de.unit_id but grounded — outside the active-only checks
    writeFileSync(
      join(root, "units", "ROVER-01.unit.md"),
      doc(unitDoc({ id: "ROVER-01", kind: "rover", status: "grounded", companion: "edge" })),
    );
    // active, same machine companion as DRONE-01 — the shared-machine collision
    writeFileSync(
      join(root, "units", "BOAT-01.unit.md"),
      doc(unitDoc({ id: "BOAT-01", kind: "boat", de: { unit_id: "boat_one" }, companion: "cloud" })),
    );
    // active, companion names no machine or App
    writeFileSync(
      join(root, "units", "PLANE-01.unit.md"),
      doc(unitDoc({ id: "PLANE-01", kind: "plane", de: { unit_id: "plane_one" }, companion: "ghost" })),
    );
    // active, secret-looking text in de.account and an undeclared de key
    writeFileSync(
      join(root, "units", "SITL-01.unit.md"),
      doc(
        unitDoc({
          id: "SITL-01",
          kind: "sitl",
          de: { unit_id: "sitl_one", account: "password: hunter2", bogus: "x" },
          companion: "edge",
        }),
      ),
    );
    // bad kind and a status outside the list
    writeFileSync(
      join(root, "units", "SUB-01.unit.md"),
      doc(unitDoc({ id: "SUB-01", kind: "submarine", status: "flying", de: { unit_id: "sub_one" }, companion: "edge" })),
    );
    // retired, shares de.unit_id and the cloud companion — no findings
    writeFileSync(
      join(root, "units", "OLD-01.unit.md"),
      doc(unitDoc({ id: "OLD-01", kind: "drone", status: "retired", de: { unit_id: "drone_cairo" }, companion: "cloud" })),
    );
    // the bare minimum — modules/peripherals/rules default to empty lists
    writeFileSync(
      join(root, "units", "MIN-01.unit.md"),
      doc({ id: "MIN-01", kind: "sitl", de: { unit_id: "min_one" }, companion: "edge" }),
    );
    // a doc that does not parse — missing the required de object
    writeFileSync(join(root, "units", "BAD-01.unit.md"), doc({ id: "BAD-01", kind: "drone" }));
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const findings = () => unitFindings(root, loadUnits(root), loadMachines(root), loadApps(root));

  it("loads a unit doc — id keeps its item-ref shape, lists default empty", () => {
    const loaded = loadUnits(root);
    const drone = loaded.find((l) => l.unit?.id === "DRONE-01")?.unit;
    expect(drone).toBeDefined();
    expect(drone!.id).toBe("DRONE-01"); // no kebab fold — uses: stores it verbatim
    expect(drone!.de.unit_id).toBe("drone_cairo");
    expect(drone!.modules).toEqual([{ name: "de_comm", on: true }]);
    const bare = loaded.find((l) => l.unit?.id === "MIN-01")?.unit;
    expect(bare!.modules).toEqual([]);
    expect(bare!.peripherals).toEqual([]);
    expect(bare!.rules).toEqual([]);
    expect(loaded.find((l) => l.file.endsWith("BAD-01.unit.md"))?.error).toBeTruthy();
  });

  it("reports the active-only identity and companion collisions", () => {
    const f = findings();
    const byItem = (id: string) => f.filter((x) => x.item === id).map((x) => x.message);

    // two active units share drone_cairo — the grounded and retired
    // units carrying the same id stay out of the check
    expect(byItem("DRONE-02").join("\n")).toContain("de.unit_id 'drone_cairo'");
    expect(byItem("ROVER-01").join("\n")).not.toContain("drone_cairo");
    expect(byItem("OLD-01")).toEqual([]);

    // BOAT-01 and DRONE-01 are both active on companion cloud — exactly
    // one collision finding, on the second node the scan meets
    const companionHits = f.filter((x) => x.message.includes("companion machine 'cloud'"));
    expect(companionHits).toHaveLength(1);
    expect(["DRONE-01", "BOAT-01"]).toContain(companionHits[0]!.item);
    // DRONE-02's companion is an App — no machine collision for it
    expect(byItem("DRONE-02").join("\n")).not.toContain("companion machine");

    // PLANE-01 names no machine or App
    expect(byItem("PLANE-01").join("\n")).toContain("not a machine or App node id");

    // SITL-01: secret-looking account text and an undeclared de key
    const sitl = byItem("SITL-01").join("\n");
    expect(sitl).toContain("de.account holds secret text");
    expect(sitl).toContain("de field 'bogus' is not allowed");

    // SUB-01: kind and status outside their lists
    const sub = byItem("SUB-01").join("\n");
    expect(sub).toContain("kind 'submarine'");
    expect(sub).toContain("status 'flying'");

    // the unparseable doc reports once, as a parse error
    expect(f.filter((x) => x.path?.endsWith("BAD-01.unit.md"))).toHaveLength(1);
    expect(f.filter((x) => x.kind === "ops_unit")).toHaveLength(f.length);
  });
});

describe("ops units API + UI wiring (TE-0657)", () => {
  let home: string;
  let daemon: DaemonHandle;
  let api: (path: string, init?: RequestInit) => Promise<Response>;

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "te-ops-units-"));
    const root = join(home, "ws");
    const plans = join(root, ".teamengage");
    mkdirSync(join(plans, "items", "WS"), { recursive: true });
    writeFileSync(join(plans, "workspace.yaml"), `name: ws\nprefix: WS\n`);
    mkdirSync(join(root, "machines"), { recursive: true });
    mkdirSync(join(root, "units"), { recursive: true });
    writeFileSync(
      join(root, "machines", "cloud.machine.md"),
      doc({ id: "cloud", title: "Cloud VPS", host: "cloud.local" }),
    );
    writeFileSync(
      join(root, "units", "DRONE-01.unit.md"),
      doc(unitDoc({ de: { unit_id: "drone_cairo", group_id: "g1", server: "cloud.ardupilot.org" } }), "notes here\n"),
    );
    for (const a of [
      ["init", "-b", "main"],
      ["config", "user.email", "t@t"],
      ["config", "user.name", "t"],
      ["add", "-A"],
      ["commit", "-m", "init"],
    ]) execFileSync("git", a, { cwd: plans });

    const ws = resolveWorkspace(root, { home });
    const store = new PlansStore(ws, "test");
    await store.init();
    const ctx: DaemonCtx = {
      home,
      machine: "test",
      workspaces: new Map([["ws", { ws, store }]]),
      sessions: new SessionRegistry("test"),
      bus: new EventBus(),
    };
    daemon = await startDaemon({ home, register: (app) => registerApiRoutes(app, ctx) });
    api = (path, init = {}) => fetch(`${daemon.url}${path}`, { ...init, headers: { authorization: `Bearer ${daemon.token}`, ...(init.headers ?? {}) } });
  }, 30_000);

  afterAll(async () => {
    await daemon.close();
    rmSync(home, { recursive: true, force: true });
  });

  it("GET /api/ops/units lists units with the companion resolved", async () => {
    const res = await api("/api/ops/units");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { units: Record<string, unknown>[]; errors: unknown[] };
    expect(body.errors).toEqual([]);
    expect(body.units).toHaveLength(1);
    expect(body.units[0]).toMatchObject({
      id: "DRONE-01",
      kind: "drone",
      companion: "cloud",
      companion_name: "Cloud VPS",
      companion_kind: "machine",
      file: "units/DRONE-01.unit.md",
    });
    expect((body.units[0].de as Record<string, string>).unit_id).toBe("drone_cairo");
  });

  it("GET /api/ops/units/:id returns the record and its notes", async () => {
    const res = await api("/api/ops/units/DRONE-01");
    expect(res.status).toBe(200);
    const u = (await res.json()) as Record<string, unknown>;
    expect(u.id).toBe("DRONE-01");
    expect(u.notes).toBe("notes here");
    expect(u.companion_name).toBe("Cloud VPS");
    const missing = await api("/api/ops/units/NOPE-9");
    expect(missing.status).toBe(404);
  });

  it("adds the units tab, routes and cards to the ops screen", () => {
    expect(appJs).toContain('["units", "#/ops/units", "units"]');
    expect(appJs).toContain('if (sub === "units") return seg[2] ? html`<${OpsUnit} id=${decodeURIComponent(seg[2])} />` : html`<${OpsUnits} />`;');
    expect(appJs).toContain('useApi("/api/ops/units")');
    expect(appJs).toContain("ops-app-card");
    expect(appJs).toContain("UNIT_STATUS_BADGE");
  });
});

describe("uses: context on brief and claim (TE-0657)", () => {
  const node = (meta: Record<string, unknown>, pack: string): IndexedItem => ({
    meta: meta as ItemMeta,
    pack,
    sections: [],
    artifacts: [],
    checks: [],
    path: `items/${meta.id}.md`,
    blocked: false,
    paused: false,
    blocks: [],
    children: [],
    allocations: [],
    found_here: [],
    ready: false,
    turn: "agent",
  });

  it("prints the unit's kind, status, companion, de.unit_id, firmware and modules", () => {
    const plansDir = mkdtempSync(join(tmpdir(), "te-unit-ctx-"));
    try {
      const teamengage = loadPack("src/packs/teamengage/pack.yaml", "teamengage");
      const ops = loadPack("src/packs/ops/pack.yaml", "ops");
      const env: ContextEnv = {
        packs: new Map([
          ["teamengage", teamengage],
          ["ops", ops],
        ]),
        primary: "teamengage",
        plansDir,
        workspace: "ws",
        machine: "desk",
      };
      // the task names the unit in uses: — the unit node is the ops
      // document the units/*.unit.md file indexes
      const task = node(
        { id: "WS-0001", type: "task", title: "fly the survey", status: "in_progress", uses: ["DRONE-01"] },
        "teamengage",
      );
      const unit = node(
        {
          id: "DRONE-01",
          type: "unit",
          title: "drone_cairo",
          status: "active",
          kind: "drone",
          de: { unit_id: "drone_cairo", group_id: "andruav" },
          fc: { board: "cubeorange", firmware: "4.5.0" },
          companion: "cloud",
          modules: [{ name: "de_comm", on: true }],
        },
        "ops",
      );
      const index = new Map([
        [task.meta.id, task],
        [unit.meta.id, unit],
      ]);
      for (const surface of ["brief", "claim"] as const) {
        const lines = relationContextLines(env, index, task, surface);
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain("uses DRONE-01");
        expect(lines[0]).toContain('title="drone_cairo"');
        expect(lines[0]).toContain('status="active"');
        expect(lines[0]).toContain('kind="drone"');
        expect(lines[0]).toContain('de.unit_id="drone_cairo"');
        expect(lines[0]).toContain('fc.firmware="4.5.0"');
        expect(lines[0]).toContain('companion="cloud"');
        expect(lines[0]).toContain('modules=[{"name":"de_comm","on":true}]');
      }
    } finally {
      rmSync(plansDir, { recursive: true, force: true });
    }
  });
});

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadMachines, machineFindings } from "./machine.js";
import { appendTrans, loadTrans } from "./trans.js";
import { Index } from "../index/index.js";

/**
 * TE-0670 / GLOBAL-WORKSPACE §3: a `machine_merge: true` project reads
 * machines/<id>.machine.md as an overlay over the superglobal base.
 * Fixture: one fake home whose registry holds the superglobal workspace
 * and two merge projects; the superglobal workspace holds the shared
 * machine facts, each project holds only its overlay fields.
 */

let home: string;
let sgRoot: string;
let projA: string;
let projB: string;
let envHome: string | undefined;

const fm = (fields: Record<string, unknown>) =>
  `---\n${Object.entries(fields)
    .map(([k, v]) => `${k}: ${typeof v === "object" ? JSON.stringify(v) : v}`)
    .join("\n")}\n---\n`;

const writeMachine = (root: string, name: string, fields: Record<string, unknown>, body = "") => {
  mkdirSync(join(root, "machines"), { recursive: true });
  writeFileSync(join(root, "machines", name), fm(fields) + body);
};

const writeWorkspace = (root: string, yaml: string, atRoot = false) => {
  const dir = atRoot ? root : join(root, ".teamengage");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "workspace.yaml"), yaml);
};

const projectYaml = (name: string, prefix: string, merge: boolean) =>
  `name: ${name}\nprefix: ${prefix}\nmachine_merge: ${merge}\npacks: [ops]\nsync: manual\n`;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "te-merge-home-"));
  sgRoot = join(home, "superglobal");
  projA = join(home, "proj-a");
  projB = join(home, "proj-b");
  writeWorkspace(sgRoot, "name: superglobal\nprefix: SGL\nplans: .\nsync: manual\npacks: [ops]\n", true);
  writeWorkspace(projA, projectYaml("proj-a", "PA", true));
  writeWorkspace(projB, projectYaml("proj-b", "PB", true));
  mkdirSync(join(home, ".teamengage"), { recursive: true });
  writeFileSync(
    join(home, ".teamengage", "workspaces.yaml"),
    `workspaces:\n  superglobal:\n    root: ${sgRoot}\n    superglobal: true\n  proj-a:\n    root: ${projA}\n  proj-b:\n    root: ${projB}\n`,
  );
  envHome = process.env.TEAMENGAGE_HOME;
  process.env.TEAMENGAGE_HOME = home;
});

afterEach(() => {
  if (envHome === undefined) delete process.env.TEAMENGAGE_HOME;
  else process.env.TEAMENGAGE_HOME = envHome;
  rmSync(home, { recursive: true, force: true });
});

const machineOf = (root: string, id: string) =>
  loadMachines(root, { home }).find((l) => l.machine?.id === id)?.machine;

describe("superglobal machine merge (TE-0670)", () => {
  it("a global base plus a project overlay returns one node with host, ssh and apps", () => {
    writeMachine(sgRoot, "rpi5.machine.md", {
      id: "rpi5",
      title: "Pi 5",
      host: "rpi5.local",
      ssh: { user: "pi", key: "~/.ssh/rpi5" },
      tier: "test",
    });
    writeMachine(projA, "rpi5.machine.md", {
      id: "rpi5",
      apps: [{ name: "de_tasks", port: 4747 }],
      folders: [{ path: "/home/pi/Tasks" }],
      edges: [{ kind: "deploy", to: "rpi5/de_tasks" }],
      rules: ["never reboot during flights"],
    });
    const loaded = loadMachines(projA, { home });
    expect(loaded.filter((l) => l.machine?.id === "rpi5")).toHaveLength(1);
    const m = machineOf(projA, "rpi5")!;
    expect(m.host).toBe("rpi5.local");
    expect(m.ssh.user).toBe("pi");
    expect(m.tier).toBe("test");
    expect(m.apps.map((a) => a.name)).toEqual(["de_tasks"]);
    expect(m.folders[0].path).toBe("/home/pi/Tasks");
    expect(m.edges.map((e) => `${e.kind}:${e.to}`)).toEqual(["deploy:rpi5/de_tasks"]);
    expect(m.rules).toContain("never reboot during flights");
  });

  it("a base-only machine shows in a second project with host and ssh and no apps", () => {
    writeMachine(sgRoot, "rpi5.machine.md", {
      id: "rpi5",
      host: "rpi5.local",
      ssh: { user: "pi" },
    });
    writeMachine(projA, "rpi5.machine.md", { id: "rpi5", apps: [{ name: "de_tasks" }] });
    const m = machineOf(projB, "rpi5")!;
    expect(m).toBeDefined();
    expect(m.host).toBe("rpi5.local");
    expect(m.ssh.user).toBe("pi");
    expect(m.apps).toEqual([]);
  });

  it("an overlay with no base and an overlay that sets host are validate findings", () => {
    writeMachine(sgRoot, "desk.machine.md", { id: "desk", host: "desk.local", tier: "dev" });
    writeMachine(projA, "ghost.machine.md", { id: "ghost", apps: [{ name: "x" }] });
    writeMachine(projA, "desk.machine.md", { id: "desk", host: "evil.local", tier: "prod" });
    const findings = machineFindings(loadMachines(projA, { home }));
    const noBase = findings.find(
      (f) => f.kind === "ops_machine_overlay" && f.path === "machines/ghost.machine.md",
    );
    expect(noBase?.severity).toBe("error");
    expect(noBase?.message).toContain("no superglobal machine");
    const badField = findings.find(
      (f) => f.kind === "ops_machine_overlay" && f.path === "machines/desk.machine.md",
    );
    expect(badField?.severity).toBe("warning");
    expect(badField?.message).toContain("'host' is a superglobal field");
    // the ignored host never merges — the base value wins; tier is an allowed override
    const m = machineOf(projA, "desk")!;
    expect(m.host).toBe("desk.local");
    expect(m.tier).toBe("prod");
  });

  it("a project without machine_merge keeps self-contained machines", () => {
    writeWorkspace(projB, projectYaml("proj-b", "PB", false));
    writeMachine(projB, "local.machine.md", { id: "local", host: "local.local", apps: [{ name: "a" }] });
    writeMachine(sgRoot, "rpi5.machine.md", { id: "rpi5", host: "rpi5.local" });
    const m = machineOf(projB, "local")!;
    expect(m.host).toBe("local.local");
    expect(m.apps.map((a) => a.name)).toEqual(["a"]);
    expect(machineOf(projB, "rpi5")).toBeUndefined();
  });

  it("machine-to-machine edges come only from the base; overlay sync edges warn and drop", () => {
    writeMachine(sgRoot, "laptop.machine.md", {
      id: "laptop",
      host: "laptop.local",
      edges: [{ kind: "sync", to: "github-origin-local" }],
    });
    writeMachine(sgRoot, "github.machine.md", { id: "github", host: "github.local" });
    writeMachine(projA, "laptop.machine.md", {
      id: "laptop",
      edges: [
        { kind: "deploy", to: "laptop/app1" },
        { kind: "sync", to: "other" },
      ],
    });
    const m = machineOf(projA, "laptop")!;
    expect(m.edges.map((e) => `${e.kind}:${e.to}`)).toEqual([
      "sync:github-origin-local",
      "deploy:laptop/app1",
    ]);
    const findings = machineFindings(loadMachines(projA, { home }));
    expect(
      findings.some(
        (f) =>
          f.kind === "ops_machine_overlay" &&
          f.path === "machines/laptop.machine.md" &&
          f.message.includes("superglobal edge"),
      ),
    ).toBe(true);
  });

  it("rules concatenate base-first with duplicates dropped", () => {
    writeMachine(sgRoot, "rpi5.machine.md", { id: "rpi5", host: "h", rules: ["base rule", "shared"] });
    writeMachine(projA, "rpi5.machine.md", { id: "rpi5", rules: ["shared", "project rule"] });
    expect(machineOf(projA, "rpi5")!.rules).toEqual(["base rule", "shared", "project rule"]);
  });

  it("the Index holds merged nodes — a base-only machine is a node with no apps", async () => {
    writeMachine(sgRoot, "rpi5.machine.md", { id: "rpi5", host: "rpi5.local", ssh: { user: "pi" } });
    writeMachine(sgRoot, "cloud.machine.md", { id: "cloud", host: "cloud.local" });
    writeMachine(projA, "rpi5.machine.md", { id: "rpi5", apps: [{ name: "de_tasks" }] });
    const idx = await Index.load(join(projA, ".teamengage"));
    const rpi5 = idx.items.get("rpi5");
    expect(rpi5).toBeDefined();
    expect(rpi5!.meta.host).toBe("rpi5.local");
    expect((rpi5!.meta.apps as { name: string }[]).map((a) => a.name)).toEqual(["de_tasks"]);
    const cloud = idx.items.get("cloud");
    expect(cloud).toBeDefined();
    expect(cloud!.meta.host).toBe("cloud.local");
    expect(cloud!.meta.apps ?? []).toEqual([]);
    const idxB = await Index.load(join(projB, ".teamengage"));
    const rpi5b = idxB.items.get("rpi5");
    expect(rpi5b!.meta.host).toBe("rpi5.local");
    expect(rpi5b!.meta.apps ?? []).toEqual([]);
  });

  it("4e: ad hoc trans lines go to the superglobal file, job lines stay in the project", () => {
    writeMachine(sgRoot, "rpi5.machine.md", { id: "rpi5", host: "rpi5.local" });
    appendTrans(projA, "rpi5", { kind: "adhoc", actor: "desk", text: "moved the case" });
    appendTrans(projA, "rpi5", { kind: "job", actor: "desk", job: "desk-0001", text: "deploy on t — succeeded" });
    const sgFile = join(sgRoot, "machines", "rpi5.machine.trans.md");
    const pjFile = join(projA, "machines", "rpi5.machine.trans.md");
    expect(loadTrans(projA, "rpi5").map((e) => e.kind).sort()).toEqual(["adhoc", "job"]);
    expect(existsSync(sgFile)).toBe(true);
    expect(existsSync(pjFile)).toBe(true);
    expect(readFileSync(sgFile, "utf8")).toContain("moved the case");
    expect(readFileSync(pjFile, "utf8")).toContain("deploy on t");
    const entries = loadTrans(projA, "rpi5");
    expect(entries.find((e) => e.kind === "adhoc")!.scope).toBe("superglobal");
    expect(entries.find((e) => e.kind === "job")!.scope).toBe("proj-a");
  });
});

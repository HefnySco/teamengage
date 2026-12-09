import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadMachineConfig,
  loadRegistry,
  loadWorkspaceConfig,
  projectEntries,
  resolveWorkspace,
  resolveWorkspaceByName,
  expandTilde,
  findPlansDir,
  resolveRepoDirs,
  superglobalEntries,
  superglobalEntry,
} from "./config.js";
import { NotFoundError, ValidationError } from "../model/errors.js";

let home: string;
let root: string;
let plans: string;

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "te-home-"));
  root = join(home, "de_code");
  plans = join(root, ".teamengage");
  mkdirSync(plans, { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    `name: droneengage
prefix: DE
sync: manual
projects:
  global: { prefix: GL }
  mp: { prefix: MP }
resources:
  mavlink: { kind: git, path: droneengage_mavlink, base: master }
  outside: { kind: git, path: ~/other/repo, base: main }
  rpi: { kind: ssh, host: pi@rpi.local, path: /home/pi/de }
  docs: { kind: folder, path: ../shared_docs }
links:
  mcp: ~/code/mcp
`,
  );
  mkdirSync(join(home, ".teamengage"), { recursive: true });
  writeFileSync(join(home, ".teamengage", "machine.yaml"), "name: laptop\n");
  writeFileSync(
    join(home, ".teamengage", "workspaces.yaml"),
    `workspaces:
  droneengage:
    root: ${root}
    overrides:
      mavlink: { path: /mnt/bigdisk/mavlink }
`,
  );
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("machine + registry", () => {
  it("loads machine.yaml", () => {
    expect(loadMachineConfig(home).name).toBe("laptop");
  });
  it("loads registry", () => {
    expect(loadRegistry(home).workspaces.droneengage.root).toBe(root);
  });
  it("expandTilde uses given home", () => {
    expect(expandTilde("~/x/y", home)).toBe(join(home, "x/y"));
    expect(expandTilde("/abs/p", home)).toBe("/abs/p");
  });
});

describe("resolveWorkspace", () => {
  it("resolves absolute paths for every local resource", () => {
    const ws = resolveWorkspace(root, { home });
    expect(ws.root).toBe(root);
    expect(ws.plansDir).toBe(plans);
    expect(ws.resources.get("mavlink")?.path).toBe("/mnt/bigdisk/mavlink"); // override wins
    expect(ws.resources.get("outside")?.path).toBe(join(home, "other/repo")); // ~ expanded
    expect(ws.resources.get("docs")?.path).toBe(join(home, "shared_docs")); // relative to root
    expect(ws.resources.get("rpi")?.path).toBe("/home/pi/de"); // ssh untouched
  });
  it("maps prefixes to projects", () => {
    const ws = resolveWorkspace(root, { home });
    expect(ws.prefixToProject.get("DE")).toBeNull();
    expect(ws.prefixToProject.get("GL")).toBe("global");
    expect(ws.prefixToProject.get("MP")).toBe("mp");
  });
  it("rejects duplicate prefixes", () => {
    writeFileSync(
      join(plans, "workspace.yaml"),
      "name: x\nprefix: GL\nprojects:\n  global: { prefix: GL }\n",
    );
    expect(() => resolveWorkspace(root, { home })).toThrow(ValidationError);
  });
  it("rejects unknown resource kind via schema", () => {
    writeFileSync(
      join(plans, "workspace.yaml"),
      "name: x\nprefix: X\nresources:\n  bad: { kind: ftp, path: y }\n",
    );
    expect(() => resolveWorkspace(root, { home })).toThrow(ValidationError);
  });
  it("finds a plans dir that is not .teamengage", () => {
    const alt = mkdtempSync(join(tmpdir(), "te-ws-"));
    mkdirSync(join(alt, "Tasks"), { recursive: true });
    writeFileSync(join(alt, "Tasks", "workspace.yaml"), "name: a\nprefix: A\nplans: Tasks\n");
    const ws = resolveWorkspace(alt, { home });
    expect(ws.plansDir).toBe(join(alt, "Tasks"));
    rmSync(alt, { recursive: true, force: true });
  });
  it("throws NotFound when no plans repo exists", () => {
    const empty = mkdtempSync(join(tmpdir(), "te-empty-"));
    expect(() => findPlansDir(empty)).toThrow(NotFoundError);
    rmSync(empty, { recursive: true, force: true });
  });
});

describe("plans at the workspace root", () => {
  it("a repo holding only plans can keep workspace.yaml at its root; overlay may not", () => {
    const root = mkdtempSync(join(tmpdir(), "te-rootplans-"));
    try {
      writeFileSync(join(root, "workspace.yaml"), "name: p\nprefix: TE\nplans: .\n");
      expect(findPlansDir(root)).toBe(root);
      const ws = resolveWorkspace(root, { home: root });
      expect(ws.plansDir).toBe(ws.root);
      writeFileSync(join(root, "workspace.yaml"), "name: p\nprefix: TE\nmode: overlay\n");
      expect(() => resolveWorkspace(root, { home: root })).toThrow(/keep the plans in \.teamengage/);
      // .teamengage/ still wins when both exist
      mkdirSync(join(root, ".teamengage"));
      writeFileSync(join(root, ".teamengage", "workspace.yaml"), "name: q\nprefix: TE\n");
      expect(findPlansDir(root)).toBe(join(root, ".teamengage"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("superglobal registry (TE-0669)", () => {
  let h: string;
  let sgRoot: string;
  let pjRoot: string;

  const writeRegistry = (body: string) => {
    mkdirSync(join(h, ".teamengage"), { recursive: true });
    writeFileSync(join(h, ".teamengage", "workspaces.yaml"), body);
  };
  const mkWorkspace = (dir: string, plansYaml: string, plansAtRoot = false) => {
    if (plansAtRoot) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "workspace.yaml"), plansYaml);
    } else {
      mkdirSync(join(dir, ".teamengage"), { recursive: true });
      writeFileSync(join(dir, ".teamengage", "workspace.yaml"), plansYaml);
    }
  };

  beforeAll(() => {
    h = mkdtempSync(join(tmpdir(), "te-sg-home-"));
    sgRoot = join(h, "superglobal");
    pjRoot = join(h, "proj");
    mkWorkspace(sgRoot, "name: superglobal\nprefix: SGL\nplans: .\nsync: manual\n", true);
    mkWorkspace(pjRoot, "name: proj\nprefix: PJ\nsync: manual\n");
  });
  afterAll(() => rmSync(h, { recursive: true, force: true }));

  it("G2 helpers split project entries from the one superglobal entry", () => {
    writeRegistry(`workspaces:\n  superglobal:\n    root: ${sgRoot}\n    superglobal: true\n  proj:\n    root: ${pjRoot}\n`);
    const reg = loadRegistry(h);
    expect(projectEntries(reg).map(([n]) => n)).toEqual(["proj"]);
    expect(superglobalEntries(reg).map(([n]) => n)).toEqual(["superglobal"]);
    expect(superglobalEntry(reg)?.[0]).toBe("superglobal");
  });

  it("accepts superGlobal: true and converts the key to lowercase", () => {
    writeRegistry(`workspaces:\n  SuperGlobal:\n    root: ${sgRoot}\n    superGlobal: true\n`);
    const reg = loadRegistry(h);
    expect(reg.workspaces.SuperGlobal.superglobal).toBe(true);
    expect(superglobalEntry(reg)?.[0]).toBe("SuperGlobal");
  });

  it("refuses two superglobal entries at superglobalEntry()", () => {
    writeRegistry(
      `workspaces:\n  a:\n    root: ${sgRoot}\n    superglobal: true\n  b:\n    root: ${pjRoot}\n    superglobal: true\n`,
    );
    expect(() => superglobalEntry(loadRegistry(h))).toThrow(ValidationError);
    expect(() => superglobalEntry(loadRegistry(h))).toThrow(/two superglobal workspaces registered \(a, b\)/);
  });

  it("resolveWorkspaceByName finds the superglobal entry in any case", () => {
    writeRegistry(`workspaces:\n  superglobal:\n    root: ${sgRoot}\n    superglobal: true\n  proj:\n    root: ${pjRoot}\n`);
    const ws = resolveWorkspaceByName("SuperGlobal", { home: h });
    expect(ws.root).toBe(sgRoot);
    expect(ws.superGlobal).toBe(true);
    expect(resolveWorkspaceByName("proj", { home: h }).superGlobal).toBe(false);
  });

  it("machine_merge defaults to false on a project workspace", () => {
    writeRegistry(`workspaces:\n  proj:\n    root: ${pjRoot}\n`);
    expect(loadWorkspaceConfig(join(pjRoot, ".teamengage")).machine_merge).toBe(false);
  });
});

describe("resolveRepoDirs", () => {
  it("a repos: entry with ~ resolves against the home dir (TE-0196)", () => {
    const wsroot = mkdtempSync(join(tmpdir(), "te-repos-"));
    try {
      const wplans = join(wsroot, ".teamengage");
      mkdirSync(wplans, { recursive: true });
      const tildeRepo = join(home, "out_gits", "mcp", "teamengage");
      mkdirSync(tildeRepo, { recursive: true });
      writeFileSync(
        join(wplans, "workspace.yaml"),
        "name: r\nprefix: R\nrepos: ['~/out_gits/mcp/teamengage']\n",
      );
      const ws = resolveWorkspace(wsroot, { home });
      expect(resolveRepoDirs(ws, home).get("teamengage")).toBe(tildeRepo);
    } finally {
      rmSync(wsroot, { recursive: true, force: true });
    }
  });
});

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, utimesSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import YAML from "yaml";
import { loadMachines } from "./machine.js";
import { loadEnvs } from "./env.js";
import { loadPlaybooks } from "./playbook.js";

/**
 * TE-0549 — the ops document loaders are cached on the tree's mtime+size:
 * findings() asks for machines, envs and playbooks on every inbox
 * request, so an unchanged tree must not pay the YAML parse again,
 * while an edit, add or delete shows at the next call.
 */

let root: string;
let tick = 1_760_000_000_000;

/** writeFileSync plus an explicit mtime bump — same-size edits stay visible to the cache. */
const write = (file: string, content: string) => {
  writeFileSync(file, content);
  tick += 5_000;
  const at = new Date(tick);
  utimesSync(file, at, at);
};

const doc = (fm: Record<string, unknown>, body = "") =>
  `---\n${YAML.stringify(fm)}---\n${body}`;

const playbook = (title: string) =>
  YAML.stringify({
    name: "deploy",
    title,
    steps: [{ id: "build", kind: "cmd", run: "npm run build" }],
  });

const machine = (host: string) => doc({ id: "edge", host });
const env = (title: string) => doc({ id: "home", title, machines: [{ id: "edge" }] });

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "te-doccache-"));
  for (const d of ["ops", "machines", "envs"]) mkdirSync(join(root, d), { recursive: true });
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("ops document cache (TE-0549)", () => {
  it("a second load on an unchanged tree returns the cached result — no re-parse", () => {
    write(join(root, "ops", "deploy.playbook.yaml"), playbook("Deploy"));
    write(join(root, "machines", "edge.machine.md"), machine("edge.local"));
    write(join(root, "envs", "home.env.md"), env("Home"));

    // identity proves the cache hit — a re-parse would build fresh objects
    expect(loadPlaybooks(root)).toBe(loadPlaybooks(root));
    expect(loadMachines(root)).toBe(loadMachines(root));
    expect(loadEnvs(root)).toBe(loadEnvs(root));
    expect(loadMachines(root)[0].machine!.host).toBe("edge.local");
  });

  it("an edit to a playbook, machine or env file shows at the next call", () => {
    write(join(root, "ops", "deploy.playbook.yaml"), playbook("Deploy v2"));
    expect(loadPlaybooks(root)[0].playbook!.title).toBe("Deploy v2");

    write(join(root, "machines", "edge.machine.md"), machine("edge-2.local"));
    expect(loadMachines(root)[0].machine!.host).toBe("edge-2.local");

    write(join(root, "envs", "home.env.md"), env("Home v2"));
    expect(loadEnvs(root)[0].env!.title).toBe("Home v2");
  });

  it("a .machine.local override edit shows at the next call", () => {
    write(join(root, "machines", "edge.machine.local"), "host: overridden.local\n");
    expect(loadMachines(root)[0].machine!.host).toBe("overridden.local");
    unlinkSync(join(root, "machines", "edge.machine.local"));
    expect(loadMachines(root)[0].machine!.host).toBe("edge-2.local");
  });

  it("a deleted playbook file disappears at the next call", () => {
    const file = join(root, "ops", "deploy.playbook.yaml");
    expect(loadPlaybooks(root).some((p) => p.file === "ops/deploy.playbook.yaml")).toBe(true);
    rmSync(file);
    expect(loadPlaybooks(root).some((p) => p.file === "ops/deploy.playbook.yaml")).toBe(false);
  });
});

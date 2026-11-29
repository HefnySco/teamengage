import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import YAML from "yaml";
import { Playbook } from "./playbook.js";
import { JobStore, jobPlaybook } from "./job.js";
import { EventLog } from "../events/log.js";
import { loadApps } from "./apps.js";

/**
 * TE-0332 — tool-App hooks: a playbook names Apps through `hooks:` with
 * phase prebuild/postbuild; the job expands each to an ordinary cmd step
 * at start (prebuild first, postbuild last) and pins the App's run spec
 * in its frozen step_specs, so a later App edit does not change the
 * running job.
 */

let root: string;
let teDir: string;
let store: JobStore;

const writeApp = (name: string, frontmatter: Record<string, unknown>) => {
  const p = join(root, "apps", `${name}.app.md`);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, `---\n${YAML.stringify(frontmatter)}---\n`);
};

const writePb = (playbook: unknown, name = "deploy") => {
  mkdirSync(join(root, "ops"), { recursive: true });
  writeFileSync(join(root, "ops", `${name}.playbook.yaml`), YAML.stringify(playbook));
};

const hookedPb = (over: Record<string, unknown> = {}) =>
  Playbook.parse({
    name: "deploy",
    steps: [{ id: "build", kind: "cmd", run: "make" }],
    hooks: [
      { to: "lint", phase: "prebuild" },
      { to: "report", phase: "postbuild" },
    ],
    ...over,
  });

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "te-apps-"));
  teDir = join(root, ".teamengage");
  store = new JobStore(root, teDir, "laptop", {
    events: new EventLog(join(teDir, "events"), "laptop"),
  });
  writeApp("lint", {
    id: "lint",
    title: "Lint rules",
    kind: "tool",
    run: "make lint",
    args: ["--strict"],
    cwd: "lib",
  });
  writeApp("report", { title: "Smoke report", kind: "script", run: "./report.sh" });
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("loadApps", () => {
  it("reads each apps/*.app.md — frontmatter id, else the basename", () => {
    const apps = loadApps(root);
    const lint = apps.find((a) => a.file === "apps/lint.app.md")!;
    expect(lint.id).toBe("lint");
    expect(lint.run).toBe("make lint");
    expect(lint.args).toEqual(["--strict"]);
    expect(lint.cwd).toBe("lib");
    // report has no frontmatter id — the file basename is the node id
    expect(apps.find((a) => a.file === "apps/report.app.md")!.id).toBe("report");
  });
});

describe("hook expansion at job start", () => {
  it("one prebuild and one postbuild hook make the job's first and last steps", async () => {
    const playbook = hookedPb({ version_from: "build" });
    writePb(playbook);
    let job = await store.start(playbook, { by: "tester" });
    expect(job.steps.map((s) => s.id)).toEqual(["prebuild-lint", "build", "postbuild-report"]);
    expect(job.status).toBe("running");

    // the expanded specs carry the App's run spec — cmd kind, args joined, App cwd kept
    const specs = job.step_specs!;
    expect(specs[0]).toMatchObject({
      id: "prebuild-lint",
      kind: "cmd",
      run: "make lint --strict",
      cwd: "lib",
    });
    expect(specs[2]).toMatchObject({ id: "postbuild-report", kind: "cmd", run: "./report.sh" });
    // jobPlaybook serves the frozen list; version_from survives on a run job
    const effective = jobPlaybook(job, playbook);
    expect(effective.steps.map((s) => s.id)).toEqual([
      "prebuild-lint",
      "build",
      "postbuild-report",
    ]);
    expect(effective.version_from).toBe("build");

    // an expanded step takes results like any other — the cursor walks it
    job = await store.stepResult(
      job,
      playbook,
      "prebuild-lint",
      { exit_code: 0, output: "ok" },
      "tester",
    );
    expect(job.cursor).toBe(1);
    job = await store.stepResult(
      job,
      playbook,
      "build",
      { exit_code: 0, output: "v1\n" },
      "tester",
    );
    job = await store.stepResult(job, playbook, "postbuild-report", { exit_code: 0 }, "tester");
    expect(job.status).toBe("succeeded");
    expect(job.version).toBe("v1");
  });

  it("pins the App's run spec — an App edit after job start does not change the step", async () => {
    const playbook = hookedPb();
    writePb(playbook);
    const job = await store.start(playbook, { by: "tester" });
    // the App doc changes after the start — the pinned spec must not
    writeApp("lint", { id: "lint", title: "Lint rules", kind: "tool", run: "make lint-v2" });
    const loaded = store.load(job.id)!;
    expect(loaded.step_specs![0].run).toBe("make lint --strict");
    expect(jobPlaybook(loaded, playbook).steps[0].run).toBe("make lint --strict");
    // restore for the other tests
    writeApp("lint", {
      id: "lint",
      title: "Lint rules",
      kind: "tool",
      run: "make lint",
      args: ["--strict"],
      cwd: "lib",
    });
  });

  it("refuses a hook to an App with no run — the error names the App", async () => {
    writeApp("empty", { id: "empty", title: "Docs only", kind: "tool" });
    const playbook = hookedPb({ hooks: [{ to: "empty", phase: "prebuild" }] });
    writePb(playbook, "empty-hook");
    await expect(
      store.start({ ...playbook, name: "empty-hook" }, { by: "tester" }),
    ).rejects.toThrow(/app 'empty' has no run/);
  });

  it("refuses a hook naming an App that does not exist", async () => {
    const playbook = hookedPb({ hooks: [{ to: "ghost", phase: "postbuild" }] });
    writePb(playbook, "ghost-hook");
    await expect(
      store.start({ ...playbook, name: "ghost-hook" }, { by: "tester" }),
    ).rejects.toThrow(/unknown app 'ghost'/);
  });

  it("a playbook with no hooks keeps its own steps — no step_specs", async () => {
    const playbook = Playbook.parse({
      name: "plain",
      steps: [{ id: "build", kind: "cmd", run: "make" }],
    });
    writePb(playbook, "plain");
    const job = await store.start(playbook, { by: "tester" });
    expect(job.step_specs).toBeUndefined();
    expect(job.steps.map((s) => s.id)).toEqual(["build"]);
  });
});

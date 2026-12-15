import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { resolveWorkspace } from "../src/core/config/config.js";
import {
  promptRouteFocus,
  sessionRouteContext,
  type PromptRouteMemory,
} from "../src/core/guard/guard.js";
import type { RouteWorkspace } from "../src/core/route/route.js";

/**
 * TE-0792: SessionStart routes the cwd to one workspace/App focus line,
 * UserPromptSubmit routes the first prompt (and later App switches) once
 * per session. Fixture workspaces mirror test/route.test.ts.
 */

let home: string;
let base: string;

const appDoc = (id: string, extra = "") =>
  `---\nid: ${id}\ntitle: ${id}\nstatus: active\nkind: module\n${extra}---\n\nthe app\n`;

function makeWorkspace(root: string, yaml: string, apps: Record<string, string> = {}): void {
  const plans = join(root, ".teamengage");
  mkdirSync(plans, { recursive: true });
  writeFileSync(join(plans, "workspace.yaml"), yaml);
  mkdirSync(join(root, "apps"), { recursive: true });
  for (const [id, doc] of Object.entries(apps)) {
    writeFileSync(join(root, "apps", `${id}.app.md`), doc);
  }
  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });
}

const DE_TASKS_YAML = `name: de_tasks
prefix: DE
plans: .teamengage
mode: overlay
packs: [teamengage, ops, apps]
projects:
  mavlink: { prefix: MV }
repos:
  - ../repos/*
domains:
  mavlink: { keywords: [de_mavlink, ardupilot, failsafe] }
`;

const TE_OS_YAML = `name: teamengage_os
prefix: TEO
plans: .teamengage
mode: overlay
packs: [teamengage, ops, apps]
projects:
  teamengage: { prefix: TE }
repos:
  - ../code/mcp/teamengage
domains:
  teamengage: { keywords: [teamengage] }
`;

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "te-gr-home-"));
  base = mkdtempSync(join(tmpdir(), "te-gr-"));
  mkdirSync(join(home, ".teamengage"), { recursive: true });
  writeFileSync(
    join(home, ".teamengage", "workspaces.yaml"),
    `workspaces:\n  de_tasks: { root: ${join(base, "de_tasks")} }\n  teamengage_os: { root: ${join(base, "teamengage_os")} }\n`,
  );
  mkdirSync(join(base, "repos", "droneengage_mavlink"), { recursive: true });
  mkdirSync(join(base, "repos", "droneengage_studio"), { recursive: true });
  mkdirSync(join(base, "code", "mcp", "teamengage"), { recursive: true });
  makeWorkspace(join(base, "de_tasks"), DE_TASKS_YAML, {
    droneengage_mavlink: appDoc(
      "droneengage_mavlink",
      "repo: droneengage_mavlink\naliases: [de_mavlink, de_mavlink_sim]\n",
    ),
    droneengage_studio: appDoc(
      "droneengage_studio",
      "repo: droneengage_studio\nskill: de-sim-expert\n",
    ),
  });
  makeWorkspace(join(base, "teamengage_os"), TE_OS_YAML, {
    teamengage: appDoc("teamengage", "repo: teamengage\naliases: [te, teamengaged]\n"),
  });
});

afterAll(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(base, { recursive: true, force: true });
});

function targets(): RouteWorkspace[] {
  return ["de_tasks", "teamengage_os"].map((name) => ({
    name,
    ws: resolveWorkspace(join(base, name), { home }),
  }));
}

describe("sessionRouteContext (TE-0792)", () => {
  it("a cwd inside an App's repo prints the focus line and only that workspace", () => {
    const ctx = sessionRouteContext({
      cwd: join(base, "repos", "droneengage_mavlink", "src"),
      targets: targets(),
      rules: "RULES",
      home,
    });
    expect(ctx).toContain("focus: de_tasks / droneengage_mavlink\n");
    expect(ctx).toContain("TeamEngage coordinates work here: de_tasks");
    expect(ctx).not.toContain("teamengage_os");
    expect(ctx).toContain("RULES");
  });

  it("the App's skill joins the focus line when the record names one", () => {
    const ctx = sessionRouteContext({
      cwd: join(base, "repos", "droneengage_studio"),
      targets: targets(),
      rules: "RULES",
      home,
    });
    expect(ctx).toContain("focus: de_tasks / droneengage_studio, skill de-sim-expert");
  });

  it("a parent cwd with no repo match lists the candidates and the ask line", () => {
    const ctx = sessionRouteContext({
      cwd: base,
      targets: targets(),
      rules: "RULES",
      home,
    });
    expect(ctx).toContain("ask the human which one before you start.");
    expect(ctx).toContain("de_tasks");
    expect(ctx).toContain("teamengage_os");
  });

  it("a cwd outside every workspace prints nothing", () => {
    const ctx = sessionRouteContext({
      cwd: "/nonexistent-te-gr",
      targets: targets(),
      rules: "RULES",
      home,
    });
    expect(ctx).toBeNull();
  });
});

describe("promptRouteFocus (TE-0792)", () => {
  const mem = (): PromptRouteMemory => ({ prompts: 0, announced: [] });

  it("the first prompt naming an App prints the focus line once", () => {
    const m = mem();
    const cwd = base;
    const first = promptRouteFocus({
      text: "fix the de_mavlink failsafe",
      cwd,
      targets: targets(),
      home,
      memory: m,
    });
    expect(first).toBe("focus: de_tasks / droneengage_mavlink");
    const second = promptRouteFocus({
      text: "fix the de_mavlink failsafe",
      cwd,
      targets: targets(),
      home,
      memory: m,
    });
    expect(second).toBeNull();
    expect(m.prompts).toBe(2);
  });

  it("a later prompt naming a different App prints its focus line", () => {
    const m = mem();
    promptRouteFocus({
      text: "fix the de_mavlink failsafe",
      cwd: base,
      targets: targets(),
      home,
      memory: m,
    });
    const next = promptRouteFocus({
      text: "now check droneengage_studio",
      cwd: base,
      targets: targets(),
      home,
      memory: m,
    });
    expect(next).toBe("focus: de_tasks / droneengage_studio, skill de-sim-expert");
  });

  it("a prompt naming no App prints nothing", () => {
    const m = mem();
    const line = promptRouteFocus({
      text: "hello there",
      cwd: base,
      targets: targets(),
      home,
      memory: m,
    });
    expect(line).toBeNull();
    expect(m.prompts).toBe(1);
  });
});

/** The built CLI exactly as Claude Code runs it: hook JSON on stdin. */
describe("te guard routing end-to-end (dist)", () => {
  const cli = resolve("dist/cli/main.js");
  const guard = (input: unknown, env: Record<string, string> = {}) => {
    const r = spawnSync("node", [cli, "guard"], {
      input: JSON.stringify(input),
      env: { ...process.env, TEAMENGAGE_HOME: home, TE_PORT: "9", ...env },
      encoding: "utf8",
    });
    return { code: r.status, out: r.stdout ? JSON.parse(r.stdout) : null, raw: r.stdout };
  };

  it("SessionStart in an App repo prints the focus line and one workspace", () => {
    const s = guard({
      hook_event_name: "SessionStart",
      cwd: join(base, "repos", "droneengage_mavlink"),
    });
    const ctx = s.out.hookSpecificOutput.additionalContext as string;
    expect(ctx).toContain("focus: de_tasks / droneengage_mavlink");
    expect(ctx).not.toContain("teamengage_os");
  });

  it("SessionStart on the parent dir lists candidates and the ask line", () => {
    const s = guard({ hook_event_name: "SessionStart", cwd: base });
    const ctx = s.out.hookSpecificOutput.additionalContext as string;
    expect(ctx).toContain("ask the human which one before you start.");
    expect(ctx).toContain("de_tasks");
    expect(ctx).toContain("teamengage_os");
  });

  it("UserPromptSubmit prints the focus line once per session per App", () => {
    const p1 = guard({
      hook_event_name: "UserPromptSubmit",
      session_id: "sess-a",
      cwd: base,
      prompt: "fix the de_mavlink failsafe",
    });
    expect(p1.out.hookSpecificOutput.additionalContext).toBe(
      "focus: de_tasks / droneengage_mavlink",
    );
    // same App again — nothing new
    const p2 = guard({
      hook_event_name: "UserPromptSubmit",
      session_id: "sess-a",
      cwd: base,
      prompt: "and the de_mavlink failsafe again",
    });
    expect(p2.out).toBeNull();
    // a different App in the same session prints its own line
    const p4 = guard({
      hook_event_name: "UserPromptSubmit",
      session_id: "sess-a",
      cwd: base,
      prompt: "now check droneengage_studio",
    });
    expect(p4.out.hookSpecificOutput.additionalContext).toBe(
      "focus: de_tasks / droneengage_studio, skill de-sim-expert",
    );
  });

  it("TE_GUARD=off turns the hook off for every event", () => {
    for (const input of [
      { hook_event_name: "SessionStart", cwd: base },
      {
        hook_event_name: "UserPromptSubmit",
        session_id: "sess-off",
        cwd: base,
        prompt: "fix the de_mavlink failsafe",
      },
    ]) {
      const r = guard(input, { TE_GUARD: "off" });
      expect(r.code).toBe(0);
      expect(r.raw).toBe("");
    }
  });
});

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { WorkspaceOps } from "../src/daemon/api/ops.js";
import { FakeClock } from "../src/core/clock/clock.js";
import type { WorkspaceRuntime } from "../src/daemon/server/context.js";
import { contextEnvFor, relationContextLines } from "../src/core/pack/context.js";

/**
 * TE-0785: an App names the persona skill an agent loads — the optional
 * `skill` field on the apps-pack app type. brief, claim and start print
 * `skill: <name> — load it before you start` per resolved App (start
 * inlines both surfaces through the same relationContextLines), the
 * name matches a workspace skill case-insensitively and prints the
 * skill's own case, the App page's persona section shows it, and
 * `te validate` flags a name no skills/<name>/SKILL.md node answers.
 * Fixture workspace: overlay mode, `packs: [teamengage, apps]`, four
 * Apps and two workspace skills.
 */

let home: string;
let plans: string;
let root: string;
let ops: WorkspaceOps;

function item(id: string, status: string, type = "task", extra = "", body = "## Summary\nx\n") {
  const prefix = id.split("-")[0];
  mkdirSync(join(plans, "items", prefix), { recursive: true });
  writeFileSync(
    join(plans, "items", prefix, `${id}.md`),
    `---\nid: ${id}\ntype: ${type}\ntitle: ${id}\nstatus: ${status}\nversion: 1\n${extra}---\n\n${body}`,
  );
}

function doc(rel: string, text: string) {
  const abs = join(root, rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, text);
}

function appDoc(id: string, repo: string, skillLine = "") {
  return (
    `---\nid: ${id}\ntitle: ${id}\nstatus: active\nkind: module\nrepo: ${repo}\n${skillLine}` +
    "---\n\nthe app\n"
  );
}

function skillDoc(name: string, description: string, status = "done"): string {
  return `---\nname: ${name}\ndescription: ${description}\nstatus: ${status}\n---\n# ${name}\n\nBody text.\n`;
}

const LINES = (surface: "brief" | "claim", id: string) => {
  const env = contextEnvFor(ops.wsr, home);
  return relationContextLines(env, ops.index.items, ops.index.get(id)!, surface);
};

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-app-skill-"));
  root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "claims"), { recursive: true });
  mkdirSync(join(plans, "decisions"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: WS\nmode: overlay\ncommit: false\npacks: [teamengage, apps]\n",
  );

  // the persona skills — workspace SKILL.md documents (TE-0746/TE-0753);
  // TE-0817: only a done skill is active — the two in-use skills carry
  // status: done, the third stays a draft
  doc("skills/de-cpp-engineer/SKILL.md", skillDoc("de-cpp-engineer", "The DroneEngage C++ module engineer."));
  doc("skills/de-simulator-expert/SKILL.md", skillDoc("de-simulator-expert", "The DroneEngage studio expert."));
  doc("skills/de-draft-skill/SKILL.md", skillDoc("de-draft-skill", "A skill still in draft.", "draft"));

  // Apps: one with a skill, one with a wrong-case skill (converts, never
  // refuses), one naming no skill node (validate flags it), one plain
  doc("apps/cool.app.md", appDoc("app-cool", "droneengage_cool", "skill: de-cpp-engineer\n"));
  doc("apps/case.app.md", appDoc("app-case", "droneengage_case", "skill: DE-CPP-ENGINEER\n"));
  doc("apps/bad.app.md", appDoc("app-bad", "droneengage_bad", "skill: no-such-skill\n"));
  doc("apps/plain.app.md", appDoc("app-plain", "droneengage_plain"));
  doc("apps/second.app.md", appDoc("app-second", "droneengage_second", "skill: de-simulator-expert\n"));
  doc("apps/draft.app.md", appDoc("app-draft", "droneengage_draft", "skill: de-draft-skill\n"));

  // tasks — one App each, one on two Apps, one on the skill-less App
  item("WS-0001", "ready", "task", "", "## Summary\nx\n\n**Touches:** droneengage_cool: src/**\n");
  item(
    "WS-0002",
    "ready",
    "task",
    "",
    "## Summary\nx\n\n**Touches:** droneengage_cool: src/**; droneengage_second: sim/**\n",
  );
  item("WS-0003", "ready", "task", "", "## Summary\nx\n\n**Touches:** droneengage_plain: src/**\n");
  item("WS-0004", "ready", "task", "", "## Summary\nx\n\n**Touches:** droneengage_case: src/**\n");
  item("WS-0005", "ready", "task", "", "## Summary\nx\n\n**Touches:** droneengage_bad: src/**\n");
  item("WS-0006", "ready", "task", "", "## Summary\nx\n\n**Touches:** droneengage_draft: src/**\n");
  item("WS-0007", "ready", "task", "", "## Summary\nx\n\n**Touches:** droneengage_draft: src/**\n");

  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });

  const ws = resolveWorkspace(root, { home });
  const clock = new FakeClock();
  const store = new PlansStore(ws, "test", clock);
  await store.init();
  const wsr: WorkspaceRuntime = { ws, store };
  const sessions = new SessionRegistry("test", undefined, clock);
  ops = new WorkspaceOps(wsr, sessions, undefined, home, clock);
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("the skill line on brief and claim (TE-0785)", () => {
  it("prints 'skill: <name> — load it before you start' per resolved App", () => {
    for (const surface of ["brief", "claim"] as const) {
      const lines = LINES(surface, "WS-0001");
      expect(lines).toContain("skill: de-cpp-engineer — load it before you start");
    }
  });

  it("a task on two Apps with two skills prints both lines", () => {
    const skills = LINES("brief", "WS-0002").filter((l) => l.startsWith("skill: "));
    expect(skills).toEqual([
      "skill: de-cpp-engineer — load it before you start",
      "skill: de-simulator-expert — load it before you start",
    ]);
  });

  it("an App with no skill prints no skill line", () => {
    expect(LINES("brief", "WS-0003").some((l) => l.startsWith("skill: "))).toBe(false);
    expect(LINES("claim", "WS-0003").some((l) => l.startsWith("skill: "))).toBe(false);
  });

  it("a wrong-case skill name converts to the skill's own case", () => {
    expect(LINES("brief", "WS-0004")).toContain(
      "skill: de-cpp-engineer — load it before you start",
    );
  });

  it("TE-0817: a draft skill prints no skill line — on brief or claim", () => {
    for (const surface of ["brief", "claim"] as const) {
      expect(LINES(surface, "WS-0006").some((l) => l.startsWith("skill: "))).toBe(false);
      expect(LINES(surface, "WS-0007").some((l) => l.startsWith("skill: "))).toBe(false);
    }
  });
});

describe("the App page shows the skill (TE-0785)", () => {
  it("layoutOf resolves the persona section with the skill value", () => {
    const app = ops.index.get("app-cool")!;
    const layout = ops.layoutOf(app);
    const persona = (layout.sections as { id: string; fields: { name: string; value: unknown }[] }[]).find(
      (s) => typeof s === "object" && s.id === "persona",
    );
    expect(persona).toBeDefined();
    expect(persona!.fields[0]!.name).toBe("skill");
    expect(persona!.fields[0]!.value).toBe("de-cpp-engineer");
  });

  it("an App with no skill drops the empty persona section", () => {
    const app = ops.index.get("app-plain")!;
    const layout = ops.layoutOf(app);
    const ids = (layout.sections as unknown[]).map((s) =>
      typeof s === "object" && s !== null ? (s as { id?: string }).id : s,
    );
    expect(ids).not.toContain("persona");
  });
});

describe("te validate flags an unknown skill name (TE-0785)", () => {
  it("flags app-bad's no-such-skill and nothing else", async () => {
    // ops.findings() is the assembleFindings path GET /api/findings reads —
    // validate() alone never reaches the live feed
    const findings = (await ops.findings()).filter(
      (f) => f.kind === "unresolved_ref" && f.message.includes("skill"),
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]!.item).toBe("app-bad");
    expect(findings[0]!.message).toContain("no-such-skill");
  });
});

describe("te validate flags a skill that is not done (TE-0817)", () => {
  it("one warning names the App, the skill and its state — not one per task", async () => {
    const findings = (await ops.findings()).filter((f) => f.kind === "workspace_skill");
    expect(findings).toHaveLength(1);
    expect(findings[0]!.item).toBe("app-draft");
    expect(findings[0]!.message).toContain("de-draft-skill");
    expect(findings[0]!.message).toContain("draft");
    // the warning lives on the App — the two tasks naming it add none
    expect(findings.filter((f) => f.item === "WS-0006" || f.item === "WS-0007")).toEqual([]);
  });
});

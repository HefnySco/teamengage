import { describe, it, expect, beforeAll, afterAll } from "vitest";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import YAML from "yaml";
import {
  OPENER_SKILL_LIMIT,
  generatedOpenerSources,
  generatedSkillsRoot,
  openerSkillFor,
  openerSkillName,
  renderOpenerSkill,
  setOpenerHeld,
  syncAllGeneratedOpeners,
  syncGeneratedOpener,
  type OpenerFacts,
} from "./generated.js";
import { skillsCmd } from "../../cli/commands/skills.js";

/**
 * TE-0824: the generated workspace opener skill — rendered facts, atomic
 * writes, agent-home links, the human's hold switch, name collisions and
 * the unregister GC, all against temporary homes.
 */

let base: string;

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "te-opener-"));
});

afterAll(() => rmSync(base, { recursive: true, force: true }));

let seq = 0;
function tmpDir(prefix: string): string {
  return mkdtempSync(join(base, `${prefix}-${seq++}-`));
}

function makeHome(): string {
  const home = join(tmpDir("home"), "home");
  mkdirSync(join(home, ".claude"), { recursive: true }); // one installed agent dir is enough
  return home;
}

function makeWs(name: string, packs = "teamengage, apps, ops"): { wsRoot: string; plansDir: string } {
  const wsRoot = tmpDir("ws");
  const plansDir = join(wsRoot, ".teamengage");
  mkdirSync(plansDir, { recursive: true });
  writeFileSync(
    join(plansDir, "workspace.yaml"),
    `name: ${name}\nprefix: ${name.slice(0, 2).toUpperCase()}\nplans: .teamengage\npacks: [${packs}]\n`,
  );
  return { wsRoot, plansDir };
}

function writeApp(wsRoot: string, id: string, extra = ""): void {
  const p = join(wsRoot, "apps", `${id}.app.md`);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(
    p,
    `---\nid: ${id}\ntitle: ${id} title\nkind: module\naliases: [${id}-alias]\ndomains: [${id}-dom]${extra}\n---\n\n## Notes\n${id} notes\n`,
  );
}

function skillFile(home: string, skill: string): string {
  return join(generatedSkillsRoot(home), skill, "SKILL.md");
}

function frontmatter(text: string): Record<string, unknown> {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  expect(m, "SKILL.md has a frontmatter block").not.toBeNull();
  return YAML.parse(m![1]) as Record<string, unknown>;
}

describe("renderOpenerSkill", () => {
  const facts = (over: Partial<OpenerFacts> = {}): OpenerFacts => ({
    workspace: "ws1",
    skill: "te-ws1",
    fallback: false,
    taskFolder: "/tasks/ws1",
    apps: [
      { id: "de_comm", title: "Comm", aliases: ["comm"], domains: ["link"], file: "apps/de_comm.app.md" },
      { id: "de_cam", title: "Cam", aliases: [], domains: [], file: "apps/de_cam.app.md" },
    ],
    machines: [{ id: "box1", title: "Box", host: "box.local", tier: "dev" }],
    ...over,
  });

  it("lists every active App with id, title, aliases and domains in a stable order", () => {
    const text = renderOpenerSkill(facts());
    const fm = frontmatter(text);
    expect(fm.name).toBe("te-ws1");
    expect(typeof fm.description).toBe("string");
    expect(text).toContain("- `de_cam` — Cam — aliases: - — domains: -");
    expect(text).toContain("- `de_comm` — Comm — aliases: comm — domains: link");
    expect(text.indexOf("de_cam")).toBeLessThan(text.indexOf("de_comm"));
    expect(text).toContain("`/te-ws1 <app name> fix the map`");
    expect(text).toContain("http://127.0.0.1:4747/agent/hello");
    expect(text).toContain("query?type=app");
    expect(text).toContain("does not approve a task, a deploy or\n  a restart");
  });

  it("frontmatter parses with quotes, colons and line breaks in the facts", () => {
    const weird = facts({
      workspace: 'ws "quoted": name',
      skill: "te-ws-quotes",
      taskFolder: "/tasks/ws\nwith-break",
    });
    const fm = frontmatter(renderOpenerSkill(weird));
    expect(fm.name).toBe("te-ws-quotes");
    expect(String(fm.description)).toContain('ws "quoted": name');
  });

  it("above the size limit every App id stays, extra text drops and the file says so", () => {
    const apps = Array.from({ length: 80 }, (_, i) => ({
      id: `app-${String(i).padStart(3, "0")}`,
      title: `App number ${i} with a long descriptive title`,
      aliases: [`alias-${i}-one`, `alias-${i}-two`, `alias-${i}-three`],
      domains: [`domain-${i}-alpha`, `domain-${i}-beta`, `domain-${i}-gamma`, `domain-${i}-delta`],
      file: `apps/app-${i}.app.md`,
    }));
    const text = renderOpenerSkill(facts({ apps }));
    for (const a of apps) expect(text).toContain(`\`${a.id}\``);
    expect(text.length).toBeLessThanOrEqual(OPENER_SKILL_LIMIT + 2_000); // frontmatter slack
    expect(text).toContain("size limit");
    expect(text).not.toContain("## Machines");
    // the fixed instructions survive the trim
    expect(text).toContain("query?type=app");
    expect(text).toContain("## 4. Do the request");
  });
});

describe("syncGeneratedOpener", () => {
  it("renders the skill, links it into the installed agent dirs and records state", async () => {
    const home = makeHome();
    const { wsRoot, plansDir } = makeWs("ws1");
    writeApp(wsRoot, "de_comm");
    writeApp(wsRoot, "de_cam");
    mkdirSync(join(wsRoot, "machines"), { recursive: true });
    writeFileSync(
      join(wsRoot, "machines", "box1.machine.md"),
      "---\nid: box1\ntitle: Box One\nhost: box.local\ntier: dev\n---\n\nnotes\n",
    );

    const res = await syncGeneratedOpener({ home, name: "ws1", root: wsRoot, plansDir });
    expect(res.skill).toBe("te-ws1");
    expect(res.changed).toBe(true);
    expect(res.notes.some((n) => n.startsWith("linked "))).toBe(true);

    const file = skillFile(home, "te-ws1");
    expect(existsSync(file)).toBe(true);
    const text = readFileSync(file, "utf8");
    expect(text).toContain("- `de_cam`");
    expect(text).toContain("- `de_comm`");
    expect(text).toContain("aliases: de_comm-alias");
    expect(text).toContain("domains: de_comm-dom");
    expect(text).toContain("- `box1` — Box One — box.local — dev");

    // the link into the one installed agent dir
    const link = join(home, ".claude", "skills", "te-ws1");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(realpathSync(link)).toBe(realpathSync(join(generatedSkillsRoot(home), "te-ws1")));

    // state records workspace → skill
    expect(openerSkillFor("ws1", home)).toEqual({ name: "te-ws1", held: false });
  });

  it("a workspace without the apps pack still gets a skill that says it has no Apps", async () => {
    const home = makeHome();
    const { wsRoot, plansDir } = makeWs("plain", "teamengage");
    const res = await syncGeneratedOpener({ home, name: "plain", root: wsRoot, plansDir });
    expect(res.skill).toBe("te-plain");
    const text = readFileSync(skillFile(home, "te-plain"), "utf8");
    expect(text).toContain("does not load an apps pack");
    expect(text).toContain("## 1. Connect and get the live App list");
  });

  it("equal content causes no write", async () => {
    const home = makeHome();
    const { wsRoot, plansDir } = makeWs("idem");
    writeApp(wsRoot, "de_comm");
    await syncGeneratedOpener({ home, name: "idem", root: wsRoot, plansDir });
    const file = skillFile(home, "te-idem");
    const before = statSync(file).mtimeMs;
    const res = await syncGeneratedOpener({ home, name: "idem", root: wsRoot, plansDir });
    expect(res.changed).toBe(false);
    expect(statSync(file).mtimeMs).toBe(before);
  });

  it("an App file change re-renders the file (add, change, remove)", async () => {
    const home = makeHome();
    const { wsRoot, plansDir } = makeWs("live");
    writeApp(wsRoot, "de_comm");
    await syncGeneratedOpener({ home, name: "live", root: wsRoot, plansDir });
    const file = skillFile(home, "te-live");
    expect(readFileSync(file, "utf8")).not.toContain("de_cam");

    writeApp(wsRoot, "de_cam");
    await syncGeneratedOpener({ home, name: "live", root: wsRoot, plansDir });
    expect(readFileSync(file, "utf8")).toContain("de_cam");

    writeFileSync(join(wsRoot, "apps", "de_cam.app.md"), readFileSync(join(wsRoot, "apps", "de_cam.app.md"), "utf8").replace("de_cam title", "Cam New"));
    await syncGeneratedOpener({ home, name: "live", root: wsRoot, plansDir });
    expect(readFileSync(file, "utf8")).toContain("Cam New");

    rmSync(join(wsRoot, "apps", "de_cam.app.md"));
    await syncGeneratedOpener({ home, name: "live", root: wsRoot, plansDir });
    const text = readFileSync(file, "utf8");
    expect(text).not.toContain("de_cam");
    expect(text).toContain("de_comm");
  });

  it("a workspace named like a shipped skill gets te-ws-<name> and a note for the human", async () => {
    const home = makeHome();
    const { wsRoot, plansDir } = makeWs("plan");
    const res = await syncGeneratedOpener({ home, name: "plan", root: wsRoot, plansDir });
    expect(res.skill).toBe("te-ws-plan");
    expect(res.notes.some((n) => n.includes("collides with a shipped skill"))).toBe(true);
    expect(existsSync(skillFile(home, "te-ws-plan"))).toBe(true);
    // the kernel te-plan is never touched — it is not ours to write
    expect(existsSync(join(generatedSkillsRoot(home), "te-plan"))).toBe(false);
  });

  it("a real folder or foreign link with the same name is never changed", async () => {
    const home = makeHome();
    const agentDir = join(home, ".claude", "skills");
    // a real folder squatting on the generated name
    mkdirSync(join(agentDir, "te-squat"), { recursive: true });
    writeFileSync(join(agentDir, "te-squat", "SKILL.md"), "human copy\n");
    const { wsRoot, plansDir } = makeWs("squat");
    const res = await syncGeneratedOpener({ home, name: "squat", root: wsRoot, plansDir });
    expect(res.notes.some((n) => n.startsWith(`kept ${join(agentDir, "te-squat")}`))).toBe(true);
    expect(readFileSync(join(agentDir, "te-squat", "SKILL.md"), "utf8")).toBe("human copy\n");
    expect(lstatSync(join(agentDir, "te-squat")).isDirectory()).toBe(true);

    // a foreign symlink is kept too
    const foreign = tmpDir("foreign");
    symlinkSync(foreign, join(agentDir, "te-foreign"), "dir");
    const ws2 = makeWs("foreign");
    await syncGeneratedOpener({ home, name: "foreign", root: ws2.wsRoot, plansDir: ws2.plansDir });
    expect(lstatSync(join(agentDir, "te-foreign")).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(agentDir, "te-foreign"))).toBe(foreign);
  });

  it("the human's hold removes the links and no render brings them back", async () => {
    const home = makeHome();
    const { wsRoot, plansDir } = makeWs("held");
    await syncGeneratedOpener({ home, name: "held", root: wsRoot, plansDir });
    const link = join(home, ".claude", "skills", "te-held");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);

    const held = await setOpenerHeld(home, "te-held", true);
    expect(held.ok).toBe(true);
    expect(held.notes.some((n) => n.startsWith("held 'te-held'"))).toBe(true);
    expect(existsSync(link)).toBe(false);
    // the file stays current — only the links go away
    expect(existsSync(skillFile(home, "te-held"))).toBe(true);

    // a re-render (daemon restart path) keeps the links off
    const res = await syncGeneratedOpener({ home, name: "held", root: wsRoot, plansDir });
    expect(res.held).toBe(true);
    expect(existsSync(link)).toBe(false);
    expect(openerSkillFor("held", home)).toEqual({ name: "te-held", held: true });

    const on = await setOpenerHeld(home, "te-held", false);
    expect(on.ok).toBe(true);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
  });

  it("setOpenerHeld refuses a name that is not a generated skill", async () => {
    const home = makeHome();
    const res = await setOpenerHeld(home, "te-work", true);
    expect(res.ok).toBe(false);
  });

  it("syncAll renders every workspace and GC removes only the unregistered one's folder and links", async () => {
    const home = makeHome();
    const a = makeWs("alpha");
    const b = makeWs("beta");
    writeApp(a.wsRoot, "app_a");
    writeApp(b.wsRoot, "app_b");
    await syncAllGeneratedOpeners({
      home,
      workspaces: [
        { name: "alpha", root: a.wsRoot, plansDir: a.plansDir },
        { name: "beta", root: b.wsRoot, plansDir: b.plansDir },
      ],
      registeredNames: ["alpha", "beta", "gone"],
    });
    expect(existsSync(skillFile(home, "te-alpha"))).toBe(true);
    expect(existsSync(skillFile(home, "te-beta"))).toBe(true);

    // 'gone' was never rendered — simulate its leftovers by hand
    const goneDir = join(generatedSkillsRoot(home), "te-gone");
    mkdirSync(goneDir, { recursive: true });
    writeFileSync(join(goneDir, "SKILL.md"), "stale\n");
    symlinkSync(goneDir, join(home, ".claude", "skills", "te-gone"), "dir");

    const res = await syncAllGeneratedOpeners({
      home,
      workspaces: [{ name: "alpha", root: a.wsRoot, plansDir: a.plansDir }],
      registeredNames: ["alpha"],
    });
    expect(existsSync(goneDir)).toBe(false);
    expect(existsSync(join(home, ".claude", "skills", "te-gone"))).toBe(false);
    expect(existsSync(skillFile(home, "te-alpha"))).toBe(true);
    expect(res.notes.some((n) => n.includes("te-gone"))).toBe(true);
  });

  it("more than 50 Apps shows none missing", async () => {
    const home = makeHome();
    const { wsRoot, plansDir } = makeWs("many");
    for (let i = 0; i < 60; i++) writeApp(wsRoot, `app_${String(i).padStart(3, "0")}`);
    await syncGeneratedOpener({ home, name: "many", root: wsRoot, plansDir });
    const text = readFileSync(skillFile(home, "te-many"), "utf8");
    for (let i = 0; i < 60; i++) {
      expect(text).toContain(`app_${String(i).padStart(3, "0")}`);
    }
  });
});

describe("openerSkillName", () => {
  it("prefers te-<ws>, falls back to te-ws-<ws> on a shipped-name collision", () => {
    expect(openerSkillName("de_tasks", new Set())).toEqual({ name: "te-de_tasks", fallback: false });
    expect(openerSkillName("plan", new Set(["te-plan"]))).toEqual({ name: "te-ws-plan", fallback: true });
    expect(openerSkillName("plan", new Set(["te-plan", "te-ws-plan"]))).toEqual({
      name: "te-ws-plan-2",
      fallback: true,
    });
  });
});

describe("generatedOpenerSources", () => {
  it("lists the generated folders with their workspace and hold state", async () => {
    const home = makeHome();
    const { wsRoot, plansDir } = makeWs("listed");
    await syncGeneratedOpener({ home, name: "listed", root: wsRoot, plansDir });
    await setOpenerHeld(home, "te-listed", true);
    const sources = generatedOpenerSources(home);
    const mine = sources.find((s) => s.skill === "te-listed");
    expect(mine).toMatchObject({ kind: "generated", workspace: "listed", active: false });
  });
});

describe("te skills with generated openers", () => {
  const repoSkills = join(dirname(new URL(import.meta.url).pathname), "..", "..", "..", "skills");

  function registryHome(): { home: string; wsRoot: string; plansDir: string } {
    const home = makeHome();
    const { wsRoot, plansDir } = makeWs("regws");
    writeApp(wsRoot, "reg_app");
    mkdirSync(join(home, ".teamengage"), { recursive: true });
    writeFileSync(
      join(home, ".teamengage", "workspaces.yaml"),
      `workspaces:\n  regws:\n    root: ${wsRoot}\n`,
    );
    return { home, wsRoot, plansDir };
  }

  it("--install renders and links the generated skill; --check sees it; --uninstall removes the link", async () => {
    const { home } = registryHome();
    expect(await skillsCmd(["--install"], home, repoSkills)).toBe(0);
    const link = join(home, ".claude", "skills", "te-regws");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readFileSync(skillFile(home, "te-regws"), "utf8")).toContain("reg_app");

    expect(await skillsCmd(["--check"], home, repoSkills)).toBe(0);

    expect(await skillsCmd(["--uninstall"], home, repoSkills)).toBe(0);
    expect(existsSync(link)).toBe(false);
    // the generated file itself stays — it is data, not a link
    expect(existsSync(skillFile(home, "te-regws"))).toBe(true);
  });

  it("--hold and --activate drive the human-only switch", async () => {
    const { home } = registryHome();
    await skillsCmd(["--install"], home, repoSkills);
    const link = join(home, ".claude", "skills", "te-regws");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);

    expect(await skillsCmd(["--hold", "te-regws"], home, repoSkills)).toBe(0);
    expect(existsSync(link)).toBe(false);
    // a later install does not bring the links back
    expect(await skillsCmd(["--install"], home, repoSkills)).toBe(0);
    expect(existsSync(link)).toBe(false);

    expect(await skillsCmd(["--activate", "te-regws"], home, repoSkills)).toBe(0);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
  });
});

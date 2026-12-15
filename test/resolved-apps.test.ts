import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { Index } from "../src/core/index/index.js";
import { contextEnvFor, relationContextLines } from "../src/core/pack/context.js";

/**
 * TE-0763 — a container's Apps are derived from its children: an epic or
 * feature usually stores `Touches: TBD`, so `resolved_apps` unions the
 * Apps its own key-resolved links resolve to with every descendant's —
 * children recursively, plus the plans a delivery edge names. Derived at
 * index time only: no item file changes. Brief and claim print each
 * derived App's K-c context lines. Fixture workspace:
 * `packs: [teamengage, apps]`, four Apps, an epic forest, a sub-plan and
 * a feature with one delivering plan.
 */

let home: string;
let plans: string;
let root: string;

function item(id: string, type: string, status: string, extra = "", body = "## Summary\nx\n") {
  const prefix = id.split("-")[0];
  mkdirSync(join(plans, "items", prefix), { recursive: true });
  writeFileSync(
    join(plans, "items", prefix, `${id}.md`),
    `---\nid: ${id}\ntype: ${type}\ntitle: ${id}\nstatus: ${status}\nversion: 1\n${extra}---\n\n${body}`,
  );
}

function app(id: string, repo: string) {
  const abs = join(root, "apps", `${id}.app.md`);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(
    abs,
    `---\nid: ${id}\ntitle: ${id}\nstatus: active\nkind: module\nrepo: ${repo}\n---\n\nthe app\n`,
  );
}

const touches = (entries: string) => `## Summary\nx\n\n**Touches:** ${entries}\n`;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-ra-"));
  root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "claims"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: WS\npacks: [teamengage, apps]\nresources:\n  self: { kind: git, path: ., worktree: false }\n",
  );

  app("de_comm", "de_comm");
  app("droneengage_mavlink", "droneengage_mavlink");
  app("thirdapp", "thirdrepo");
  app("ownapp", "ownrepo");

  // EP-0100: the acceptance shape — TBD Touches, two children, two Apps
  item("EP-0100", "epic", "ready", "", touches("TBD"));
  item("WS-0101", "task", "ready", "parent: EP-0100\n", touches("de_comm: src/**"));
  item("WS-0102", "task", "ready", "parent: EP-0100\n", touches("droneengage_mavlink: src/**"));

  // EP-0001 → EP-0002 → tasks: a grandchild's App reaches the top epic,
  // and the sub-plan's own Touches entries join the set
  item("EP-0001", "epic", "ready", "", touches("TBD"));
  item(
    "EP-0002",
    "epic",
    "ready",
    "parent: EP-0001\n",
    touches("ownrepo: src/**"),
  );
  item("WS-0001", "task", "ready", "parent: EP-0001\n", touches("de_comm: src/**"));
  item("WS-0002", "task", "ready", "parent: EP-0002\n", touches("droneengage_mavlink: src/**"));
  item("WS-0003", "task", "ready", "parent: EP-0002\n", touches("thirdrepo: src/**"));

  // FE-0001: a feature inherits the Apps of the plan that delivers it
  item("FE-0001", "feature", "ready");
  item("EP-0200", "epic", "ready", "feature: FE-0001\n", touches("TBD"));
  item("WS-0201", "task", "ready", "parent: EP-0200\n", touches("de_comm: src/**"));

  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

async function load() {
  return Index.load(plans);
}

describe("resolved_apps — a container's Apps come from its children (TE-0763)", () => {
  it("an epic with Touches TBD and two children gets their Apps", async () => {
    const idx = await load();
    expect(idx.get("EP-0100")!.resolved_apps).toEqual(["de_comm", "droneengage_mavlink"]);
  });

  it("a grandchild's App reaches the top epic; the sub-plan's own Touches join the set", async () => {
    const idx = await load();
    expect(idx.get("EP-0002")!.resolved_apps).toEqual([
      "droneengage_mavlink",
      "ownapp",
      "thirdapp",
    ]);
    expect(idx.get("EP-0001")!.resolved_apps).toEqual([
      "de_comm",
      "droneengage_mavlink",
      "ownapp",
      "thirdapp",
    ].sort());
    expect(idx.get("EP-0001")!.resolved_apps).toContain("thirdapp");
  });

  it("a leaf resolves only its own Apps", async () => {
    const idx = await load();
    expect(idx.get("WS-0003")!.resolved_apps).toEqual(["thirdapp"]);
    expect(idx.get("WS-0101")!.resolved_apps).toEqual(["de_comm"]);
  });

  it("a feature inherits the Apps of the plans that deliver it", async () => {
    const idx = await load();
    expect(idx.get("FE-0001")!.resolved_apps).toEqual(["de_comm"]);
  });

  it("computing the field changes no item file", async () => {
    const file = join(plans, "items", "EP", "EP-0100.md");
    const before = readFileSync(file, "utf8");
    await load();
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(before).not.toContain("resolved_apps");
  });

  it("the epic brief prints the App context lines for each derived App", async () => {
    const idx = await load();
    const env = contextEnvFor({ ws: { plansDir: plans, name: "ws" }, store: { machine: "test" } });
    const lines = relationContextLines(env, idx.items, idx.get("EP-0100")!, "brief");
    const touchesLines = lines.filter((l) => l.startsWith("touches "));
    expect(touchesLines.some((l) => l.startsWith("touches de_comm "))).toBe(true);
    expect(touchesLines.some((l) => l.startsWith("touches droneengage_mavlink "))).toBe(true);
    // the claim surface prints the same derived lines
    const claimLines = relationContextLines(env, idx.items, idx.get("EP-0100")!, "claim");
    expect(claimLines.filter((l) => l.startsWith("touches ")).length).toBe(touchesLines.length);
  });

  it("the sub-plan's brief shows its own plus its children's Apps once", async () => {
    const idx = await load();
    const env = contextEnvFor({ ws: { plansDir: plans, name: "ws" }, store: { machine: "test" } });
    const lines = relationContextLines(env, idx.items, idx.get("EP-0002")!, "brief");
    const ids = lines.filter((l) => l.startsWith("touches ")).map((l) => l.split(" ")[1]);
    expect(ids.sort()).toEqual(["droneengage_mavlink", "ownapp", "thirdapp"]);
  });
});

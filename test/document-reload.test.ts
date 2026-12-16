import { describe, it, expect, beforeAll, afterAll } from "vitest";
import {
  mkdtempSync,
  rmSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace, type LoadedWorkspace } from "../src/core/config/config.js";
import { PlansWatcher } from "../src/daemon/watch/watch.js";
import { OverlayTracker } from "../src/daemon/overlay/tracker.js";
import { contextEnvFor, relationContextLines } from "../src/core/pack/context.js";
import type { WorkspaceRuntime } from "../src/daemon/server/context.js";

/**
 * TE-0816: a hand edit of a pack document file (App, skill, …) shows in
 * the index without a daemon restart — the overlay tracker and the plans
 * watcher re-index it through the store queue, never rewriting the bytes.
 * Fixture workspace: overlay mode, `packs: [teamengage, apps]`, one App
 * and one task; the skills/ folder does not exist at start.
 */

let home: string;
let root: string;
let plans: string;
let ws: LoadedWorkspace;
let store: PlansStore;
let watcher: PlansWatcher;
let tracker: OverlayTracker;

const APP = () => join(root, "apps", "demo.app.md");
const SKILL_DIR = () => join(root, "skills", "demo-skill");
const SKILL = () => join(SKILL_DIR(), "SKILL.md");

function skillDoc(name: string, description: string): string {
  // TE-0817: only a done skill is active — the brief prints its line
  return `---\nname: ${name}\ndescription: ${description}\nstatus: done\n---\n# ${name}\n\nBody text.\n`;
}

const APP_DOC =
  "---\nid: app-demo\ntitle: demo app\nstatus: active\nkind: module\n" +
  "repo: droneengage_demo\n---\n\nthe demo app\n";

async function waitFor(fn: () => boolean, ms = 8000): Promise<void> {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 50));
  }
}

const skillLines = () => {
  const wsr: WorkspaceRuntime = { ws, store };
  const env = contextEnvFor(wsr, home);
  return relationContextLines(env, store.idx.items, store.idx.get("WS-0001")!, "brief");
};

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-doc-reload-"));
  root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  mkdirSync(join(plans, "claims"), { recursive: true });
  mkdirSync(join(plans, "decisions"), { recursive: true });
  mkdirSync(join(root, "apps"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: WS\nmode: overlay\ncommit: false\npacks: [teamengage, apps]\n",
  );
  writeFileSync(
    join(plans, "items", "WS", "WS-0001.md"),
    "---\nid: WS-0001\ntype: task\ntitle: WS-0001\nstatus: ready\nversion: 1\n---\n\n" +
      "## Summary\nx\n\n**Touches:** droneengage_demo: src/**\n",
  );
  writeFileSync(APP(), APP_DOC);
  // no skills/ folder at start — the watcher must pick up a new one
  execFileSync("git", ["init", "-b", "main"], { cwd: root });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: root });
  execFileSync("git", ["config", "user.name", "t"], { cwd: root });
  execFileSync("git", ["add", "-A"], { cwd: root });
  execFileSync("git", ["commit", "-m", "init"], { cwd: root });

  ws = resolveWorkspace(root, { home });
  store = new PlansStore(ws, "test");
  await store.init();
  watcher = new PlansWatcher(store, { debounceMs: 30 });
  await watcher.start();
  tracker = new OverlayTracker(store, { debounceMs: 50 });
  await tracker.start();
});

afterAll(async () => {
  await tracker.close();
  await watcher.close();
  rmSync(home, { recursive: true, force: true });
});

describe("document reload without a restart (TE-0816)", () => {
  it("a new skills/<name>/SKILL.md indexes while the daemon runs", async () => {
    expect(store.idx.query({ type: "skill" })).toHaveLength(0);
    mkdirSync(SKILL_DIR(), { recursive: true });
    writeFileSync(SKILL(), skillDoc("demo-skill", "The demo skill."));
    await waitFor(() => store.idx.query({ type: "skill" }).length === 1);
    const node = store.idx.get("demo-skill");
    expect(node?.meta.type).toBe("skill");
    expect((node?.meta as Record<string, unknown>).description).toBe("The demo skill.");
  });

  it("a hand edit of the App's skill field reaches the task's brief lines", async () => {
    const edited = APP_DOC.replace("repo: droneengage_demo\n", "repo: droneengage_demo\nskill: demo-skill\n");
    writeFileSync(APP(), edited);
    await waitFor(
      () => (store.idx.get("app-demo")?.meta as Record<string, unknown>).skill === "demo-skill",
    );
    expect(skillLines()).toContain("skill: demo-skill — load it before you start");
  });

  it("the daemon never rewrites the bytes of a human-edited document", async () => {
    const onDisk = readFileSync(APP(), "utf8");
    expect(onDisk).toContain("skill: demo-skill");
    expect(onDisk).toBe(
      APP_DOC.replace("repo: droneengage_demo\n", "repo: droneengage_demo\nskill: demo-skill\n"),
    );
  });

  it("a changed document id leaves no node with the old id", async () => {
    writeFileSync(SKILL(), skillDoc("demo-skill-two", "Renamed skill."));
    await waitFor(
      () => store.idx.items.has("demo-skill-two") && !store.idx.items.has("demo-skill"),
    );
    expect(store.idx.query({ type: "skill" }).map((i) => i.meta.id)).toEqual(["demo-skill-two"]);
  });

  it("a deleted document file removes its node", async () => {
    rmSync(SKILL(), { force: true });
    await waitFor(() => !store.idx.items.has("demo-skill-two"));
    expect(store.idx.query({ type: "skill" })).toHaveLength(0);
  });

  it("invalid YAML is a finding, not a crash; the fix restores the node", async () => {
    mkdirSync(SKILL_DIR(), { recursive: true });
    const bad = "---\nname: demo-skill\ndescription: [unclosed\n---\n# demo-skill\n";
    writeFileSync(SKILL(), bad);
    await waitFor(() => store.idx.invalidFiles.has(SKILL()));
    // the daemon stays up — the store still answers
    expect(store.idx.get("WS-0001")?.meta.id).toBe("WS-0001");
    expect(existsSync(SKILL())).toBe(true);
    expect(readFileSync(SKILL(), "utf8")).toBe(bad); // never rewritten

    writeFileSync(SKILL(), skillDoc("demo-skill", "Fixed skill."));
    await waitFor(
      () => !store.idx.invalidFiles.has(SKILL()) && store.idx.items.has("demo-skill"),
    );
    expect((store.idx.get("demo-skill")?.meta as Record<string, unknown>).description).toBe(
      "Fixed skill.",
    );
  });

  it("a daemon write after a hand edit keeps the hand edit", async () => {
    const handEdited = APP_DOC.replace("title: demo app", "title: demo app v2").replace(
      "repo: droneengage_demo\n",
      "repo: droneengage_demo\nskill: demo-skill\n",
    );
    writeFileSync(APP(), handEdited);
    await waitFor(() => store.idx.get("app-demo")?.meta.title === "demo app v2");
    // a daemon-side write (annotate) must merge onto the fresh bytes
    await store.annotate("app-demo", {
      heading: "Notes",
      lines: ["- daemon note"],
      actor: { kind: "human", session: "human", machine: "test" },
    });
    const onDisk = readFileSync(APP(), "utf8");
    expect(onDisk).toContain("title: demo app v2");
    expect(onDisk).toContain("skill: demo-skill");
    expect(store.idx.get("app-demo")?.meta.title).toBe("demo app v2");
  });
});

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

/* ------------------------------------------------------------------ */
/* TE-0844: artifacts on pack document nodes                            */
/* ------------------------------------------------------------------ */

const HUMAN = { kind: "human", session: "human", machine: "test" } as const;

const shot = (name: string) => {
  mkdirSync(join(root, "mockups"), { recursive: true });
  const p = join(root, "mockups", name);
  writeFileSync(p, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  return `mockups/${name}`;
};

describe("document node artifacts (TE-0844)", () => {
  it("a document's ## Artifacts parses at index — inherited and own domains, sensitive", async () => {
    writeFileSync(
      APP(),
      "---\nid: app-demo\ntitle: demo app\nstatus: active\nkind: module\n" +
        "repo: droneengage_demo\ndomains: [Demo-Tags]\n---\n\n" +
        "the demo app\n\n## Notes\n\nkeep me\n\n## Artifacts\n\n" +
        "- _root/app-demo-old.png — earlier shot\n" +
        "- _root/app-demo-tagged.png — tagged shot #other-domain !sensitive\n",
    );
    await store.idx.upsertFile(APP());
    const node = store.idx.get("app-demo")!;
    expect(node.artifacts.map((a) => a.path)).toEqual([
      "_root/app-demo-old.png",
      "_root/app-demo-tagged.png",
    ]);
    // a line without own #tags inherits the document's stored domains
    expect(node.artifacts[0]!.domains).toEqual(["demo-tags"]);
    expect(node.artifacts[1]!.domains).toEqual(["other-domain"]);
    expect(node.artifacts[1]!.sensitive).toBe(true);
    expect(node.artifacts[0]!.caption).toBe("earlier shot");
  });

  it("attach writes the line into the document file — mixed-case id, unrelated bytes intact", async () => {
    shot("shot.png");
    const r = await store.attachArtifact(
      "APP-DEMO",
      { path: "mockups/shot.png", caption: "home tab" },
      HUMAN,
    );
    expect(r).toMatchObject({ path: "_root/app-demo-shot.png", copied: true, already: false });
    const after = readFileSync(APP(), "utf8");
    expect(after).toContain("- _root/app-demo-shot.png — home tab");
    // frontmatter, other sections and the seeded lines survive untouched
    expect(after).toContain("domains: [Demo-Tags]");
    expect(after).toContain("## Notes\n\nkeep me");
    expect(after).toContain("- _root/app-demo-old.png — earlier shot");
    const node = store.idx.get("app-demo")!;
    expect(node.artifacts.map((a) => a.path)).toContain("_root/app-demo-shot.png");
    expect(node.artifacts).toHaveLength(3);
  });

  it("a repeated attach adds no second entry; own tags and !sensitive land on the line", async () => {
    shot("other.png");
    const again = await store.attachArtifact(
      "app-demo",
      { path: "mockups/shot.png", caption: "home tab" },
      HUMAN,
    );
    expect(again.already).toBe(true);
    const r = await store.attachArtifact(
      "app-demo",
      { path: "mockups/other.png", caption: "second", domains: ["extra-tag"], sensitive: true },
      HUMAN,
    );
    expect(r.path).toBe("_root/app-demo-other.png");
    const after = readFileSync(APP(), "utf8");
    expect(after.match(/app-demo-shot\.png/g)).toHaveLength(1);
    expect(after).toContain("- _root/app-demo-other.png — second #extra-tag !sensitive");
    expect(store.idx.get("app-demo")!.artifacts).toHaveLength(4);
  });

  it("detach removes the reference line, not the file", async () => {
    const artifactFile = join(root, ".artifacts", "_root", "app-demo-shot.png");
    expect(existsSync(artifactFile)).toBe(true);
    const r = await store.detachArtifact("APP-DEMO", "_root/app-demo-shot.png", HUMAN);
    expect(r.path).toBe("_root/app-demo-shot.png");
    const after = readFileSync(APP(), "utf8");
    expect(after).not.toContain("app-demo-shot.png");
    expect(after).toContain("- _root/app-demo-old.png — earlier shot");
    expect(existsSync(artifactFile)).toBe(true); // the file on disk stays
    expect(store.idx.get("app-demo")!.artifacts.map((a) => a.path)).not.toContain(
      "_root/app-demo-shot.png",
    );
    expect(store.idx.get("app-demo")!.artifacts).toHaveLength(3);
  });

  it("an item attachment still works unchanged", async () => {
    const r = await store.attachArtifact(
      "WS-0001",
      { path: "mockups/shot.png", caption: "task shot" },
      HUMAN,
    );
    expect(r.path).toBe("_root/ws-0001-shot.png");
    const node = store.idx.get("WS-0001")!;
    expect(node.artifacts.map((a) => a.path)).toContain("_root/ws-0001-shot.png");
    await store.detachArtifact("WS-0001", "_root/ws-0001-shot.png", HUMAN);
    expect(store.idx.get("WS-0001")!.artifacts.map((a) => a.path)).not.toContain(
      "_root/ws-0001-shot.png",
    );
  });

  it("a status_line document refuses the write before any copy", async () => {
    const dest = join(root, ".artifacts", "_root", "demo-skill-shot.png");
    await expect(
      store.attachArtifact("demo-skill", { path: "mockups/shot.png", caption: "x" }, HUMAN),
    ).rejects.toThrow(/status line/);
    expect(existsSync(dest)).toBe(false);
    await expect(
      store.detachArtifact("demo-skill", "_root/demo-skill-shot.png", HUMAN),
    ).rejects.toThrow(/status line/);
  });
});

/* ------------------------------------------------------------------ */
/* TE-0844: artifacts on a machine_merge machine — local vs shared      */
/* ------------------------------------------------------------------ */

describe("merged machine artifacts (TE-0844)", () => {
  let mHome: string;
  let sgRoot: string;
  let projRoot: string;
  let mStore: PlansStore;
  let savedHome: string | undefined;

  const fm = (fields: Record<string, unknown>) =>
    `---\n${Object.entries(fields)
      .map(([k, v]) => `${k}: ${JSON.stringify(v)}`)
      .join("\n")}\n---\n`;

  beforeAll(async () => {
    mHome = mkdtempSync(join(tmpdir(), "te-doc-merge-"));
    sgRoot = join(mHome, "superglobal");
    projRoot = join(mHome, "proj");
    mkdirSync(join(sgRoot, "machines"), { recursive: true });
    writeFileSync(
      join(sgRoot, "workspace.yaml"),
      "name: superglobal\nprefix: SGL\nplans: .\nsync: manual\npacks: [ops]\n",
    );
    writeFileSync(
      join(sgRoot, "machines", "rpi5.machine.md"),
      fm({ id: "rpi5", title: "Pi 5", host: "rpi5.local" }) + "base notes\n",
    );
    writeFileSync(
      join(sgRoot, "machines", "cloud.machine.md"),
      fm({ id: "cloud", host: "cloud.local" }) + "cloud notes\n",
    );
    const plansDir = join(projRoot, ".teamengage");
    mkdirSync(join(projRoot, "machines"), { recursive: true });
    mkdirSync(join(projRoot, "ops"), { recursive: true });
    mkdirSync(plansDir, { recursive: true });
    writeFileSync(
      join(plansDir, "workspace.yaml"),
      "name: proj\nprefix: PJ\nmachine_merge: true\npacks: [ops]\nsync: manual\ncommit: false\n",
    );
    writeFileSync(
      join(projRoot, "machines", "rpi5.machine.md"),
      fm({ id: "rpi5", apps: [{ name: "de_tasks", port: 4747 }] }) +
        "overlay notes\n\n## Artifacts\n\n- shots/overlay.png — overlay shot\n",
    );
    writeFileSync(
      join(projRoot, "ops", "deploy.playbook.yaml"),
      "name: deploy\nsteps:\n  - { id: build, kind: cmd, run: make }\n",
    );
    mkdirSync(join(mHome, ".teamengage"), { recursive: true });
    writeFileSync(
      join(mHome, ".teamengage", "workspaces.yaml"),
      `workspaces:\n  superglobal:\n    root: ${sgRoot}\n    superglobal: true\n  proj:\n    root: ${projRoot}\n`,
    );
    savedHome = process.env.TEAMENGAGE_HOME;
    process.env.TEAMENGAGE_HOME = mHome;
    const ws = resolveWorkspace(projRoot, { home: mHome });
    mStore = new PlansStore(ws, "test");
    await mStore.init();
  });

  afterAll(() => {
    if (savedHome === undefined) delete process.env.TEAMENGAGE_HOME;
    else process.env.TEAMENGAGE_HOME = savedHome;
    rmSync(mHome, { recursive: true, force: true });
  });

  it("the merged node shows the overlay's ## Artifacts; a base-only machine shows none", () => {
    expect(mStore.idx.get("rpi5")!.artifacts.map((a) => a.path)).toEqual(["shots/overlay.png"]);
    expect(mStore.idx.get("cloud")!.artifacts).toEqual([]);
  });

  it("attach on the merged machine writes the overlay file only", async () => {
    mkdirSync(join(projRoot, "mockups"), { recursive: true });
    writeFileSync(join(projRoot, "mockups", "m.png"), Buffer.from([1, 2, 3]));
    const r = await mStore.attachArtifact(
      "rpi5",
      { path: "mockups/m.png", caption: "deploy shot" },
      HUMAN,
    );
    expect(r.path).toBe("_root/rpi5-m.png");
    const overlay = readFileSync(join(projRoot, "machines", "rpi5.machine.md"), "utf8");
    expect(overlay).toContain("- shots/overlay.png — overlay shot");
    expect(overlay).toContain("- _root/rpi5-m.png — deploy shot");
    // the shared superglobal base never gains the line
    expect(readFileSync(join(sgRoot, "machines", "rpi5.machine.md"), "utf8")).not.toContain(
      "rpi5-m.png",
    );
    expect(mStore.idx.get("rpi5")!.artifacts.map((a) => a.path)).toContain("_root/rpi5-m.png");
  });

  it("a base-only machine refuses attach — shared document, no local file, no partial copy", async () => {
    await expect(
      mStore.attachArtifact("cloud", { path: "mockups/m.png", caption: "x" }, HUMAN),
    ).rejects.toThrow(/superglobal/);
    expect(existsSync(join(projRoot, ".artifacts", "_root", "cloud-m.png"))).toBe(false);
  });

  it("detach removes the overlay line only", async () => {
    await mStore.detachArtifact("rpi5", "_root/rpi5-m.png", HUMAN);
    const overlay = readFileSync(join(projRoot, "machines", "rpi5.machine.md"), "utf8");
    expect(overlay).not.toContain("rpi5-m.png");
    expect(overlay).toContain("shots/overlay.png");
    expect(mStore.idx.get("rpi5")!.artifacts.map((a) => a.path)).toEqual(["shots/overlay.png"]);
  });

  it("a whole-file YAML document refuses attach and detach", async () => {
    await expect(
      mStore.attachArtifact("deploy", { path: "mockups/m.png", caption: "x" }, HUMAN),
    ).rejects.toThrow(/YAML/);
    await expect(mStore.detachArtifact("deploy", "x", HUMAN)).rejects.toThrow(/YAML/);
  });
});

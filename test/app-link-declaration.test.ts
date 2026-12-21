import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { WorkspaceOps } from "../src/daemon/api/ops.js";
import { validate } from "../src/core/validate/validate.js";
import { loadApps, knownAppNames } from "../src/core/ops/apps.js";
import { hookSteps } from "../src/core/ops/apps.js";
import { Playbook } from "../src/core/ops/playbook.js";
import { FakeClock } from "../src/core/clock/clock.js";
import { ValidationError } from "../src/core/model/errors.js";
import type { WorkspaceRuntime } from "../src/daemon/server/context.js";

/**
 * TE-0860 / E6-03: a consumer App document declares local names for
 * qualified <workspace>:<app> references in `links:`; a `uses` edge
 * naming the local name resolves to the qualified target — a reference
 * only. The link grants no repository, hook or dependency access, a
 * local App answering the same name always wins, and a workspace with
 * no links loads unchanged.
 */

let home: string;
let root: string;
let plans: string;
let store: PlansStore;
let ops: WorkspaceOps;

function doc(rel: string, text: string) {
  const abs = join(root, rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, text);
}

function appDoc(id: string, repo: string, extra = ""): string {
  return (
    `---\nid: ${id}\ntitle: ${id}\nstatus: active\nkind: module\nrepo: ${repo}\n${extra}` +
    "---\n\nthe app\n"
  );
}

const usesOf = (id: string, uses: string[], links = ""): string =>
  appDoc(
    id,
    `repo_${id.replace(/-/g, "_")}`,
    `uses:\n${uses.map((u) => `  - ${u}\n`).join("")}${links}`,
  );

const resolvedUses = (id: string) => store.idx.get(id)?.resolved?.uses ?? [];

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-app-link-"));
  root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "claims"), { recursive: true });
  mkdirSync(plans, { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: consumerws\nprefix: WS\nmode: overlay\ncommit: false\npacks: [teamengage, apps]\n",
  );

  // a plain local App — alias path must keep working beside links
  doc("apps/bench.app.md", appDoc("bench", "repo_bench", "aliases:\n  - bench-alias\n"));

  // the consumer: local names for foreign Apps plus one direct qualified ref
  doc(
    "apps/consumer.app.md",
    usesOf(
      "consumer",
      ["sitl", "CAMERARIG", "betaflight:be-sitl", "bench-alias", "ghost"],
      "links:\n" +
        "  - {name: sitl, target: \"betaflight:be-sitl\"}\n" +
        "  - {name: CameraRig, target: \"camera_ws:IMX500-PIPE\"}\n",
    ),
  );

  // a link name a local App already answers — the local App wins
  doc(
    "apps/shadowed.app.md",
    usesOf("shadowed", ["bench"], "links:\n  - {name: bench, target: \"other:thing\"}\n"),
  );

  // a malformed target — validate reports the declaration, uses stays unresolved
  doc(
    "apps/broken.app.md",
    usesOf("broken", ["bad"], "links:\n  - {name: bad, target: \"not a ref\"}\n"),
  );

  // a link entry missing its target — the pack rule reports the blank
  doc("apps/blank.app.md", appDoc("blank", "repo_blank", "links:\n  - {name: lonely}\n"));

  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });

  const ws = resolveWorkspace(root, { home });
  const clock = new FakeClock();
  store = new PlansStore(ws, "test", clock);
  await store.init();
  const wsr: WorkspaceRuntime = { ws, store };
  const sessions = new SessionRegistry("test", undefined, clock);
  ops = new WorkspaceOps(wsr, sessions, undefined, home, clock);
}, 30_000);

afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("declared App links resolve uses edges (TE-0860)", () => {
  it("a uses entry naming the link's local name resolves to the qualified target", () => {
    const uses = resolvedUses("consumer");
    expect(uses.find((r) => r.key === "sitl")?.nodes).toEqual(["betaflight:be-sitl"]);
  });

  it("the link name matches case-insensitively and the target keeps its stored spelling", () => {
    const uses = resolvedUses("consumer");
    expect(uses.find((r) => r.key === "CAMERARIG")?.nodes).toEqual(["camera_ws:IMX500-PIPE"]);
  });

  it("a uses entry carrying the qualified reference resolves directly — the App id, not a repo name", () => {
    const uses = resolvedUses("consumer");
    expect(uses.find((r) => r.key === "betaflight:be-sitl")?.nodes).toEqual([
      "betaflight:be-sitl",
    ]);
  });

  it("local App keys and aliases still resolve to local nodes — existing ref syntax unchanged", () => {
    const uses = resolvedUses("consumer");
    expect(uses.find((r) => r.key === "bench-alias")?.nodes).toEqual(["bench"]);
    expect(resolvedUses("shadowed").find((r) => r.key === "bench")?.nodes).toEqual(["bench"]);
  });

  it("an undeclared name resolves nothing — the unresolved_ref warning stands", () => {
    expect(resolvedUses("consumer").find((r) => r.key === "ghost")?.nodes).toEqual([]);
    const hit = validate(store.idx).find(
      (f) => f.kind === "unresolved_ref" && f.item === "consumer",
    );
    expect(hit).toBeDefined();
  });
});

describe("a link grants no access (TE-0860)", () => {
  it("link names are not App names — selectors, Touches and lessons never see them", () => {
    const names = knownAppNames(root);
    expect(names).not.toContain("sitl");
    expect(names).not.toContain("camerarig");
    expect(names).toContain("bench");
  });

  it("a playbook hook cannot name a link — hooks resolve App ids only", () => {
    const pb = Playbook.parse({
      name: "hooked",
      hooks: [{ to: "sitl", phase: "prebuild" }],
      steps: [{ id: "s1", run: "true" }],
    });
    expect(() => hookSteps(root, pb)).toThrow(ValidationError);
    expect(() => hookSteps(root, pb)).toThrow(/unknown app 'sitl'/);
  });

  it("a task dependency cannot name a qualified app reference", async () => {
    await expect(
      ops.propose(
        [
          {
            type: "task",
            title: "waits on a foreign app",
            depends_on: ["betaflight:be-sitl"],
            domains: ["test"],
          },
        ],
        "human",
      ),
    ).rejects.toThrow(ValidationError);
  });
});

describe("link declaration findings (TE-0860)", () => {
  it("loadApps exposes the declared links on the App document", () => {
    const consumer = loadApps(root).find((a) => a.id === "consumer");
    expect(consumer?.links).toEqual([
      { name: "sitl", target: "betaflight:be-sitl" },
      { name: "CameraRig", target: "camera_ws:IMX500-PIPE" },
    ]);
  });

  it("a malformed target reports app_link, severity error", () => {
    const hit = validate(store.idx).find((f) => f.kind === "app_link" && f.item === "broken");
    expect(hit).toBeDefined();
    expect(hit?.severity).toBe("error");
    expect(hit?.message).toContain("not a ref");
  });

  it("a missing target member reports app_link", () => {
    const hit = validate(store.idx).find((f) => f.kind === "app_link" && f.item === "blank");
    expect(hit).toBeDefined();
    expect(hit?.severity).toBe("error");
    expect(hit?.message).toContain("no usable target");
  });

  it("a link name a local App answers warns — the local App wins", () => {
    const hit = validate(store.idx).find((f) => f.kind === "app_link" && f.item === "shadowed");
    expect(hit).toBeDefined();
    expect(hit?.severity).toBe("warning");
    expect(hit?.message).toContain("local App name");
  });

  it("a workspace whose App documents declare no links loads and validates clean", () => {
    const findings = validate(store.idx).filter(
      (f) => f.kind === "app_link" && (f.item === "bench" || f.item === "consumer"),
    );
    expect(findings).toEqual([]);
    expect(loadApps(root).find((a) => a.id === "bench")?.links).toBeUndefined();
  });
});

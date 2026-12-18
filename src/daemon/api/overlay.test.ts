import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, renameSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../store/store.js";
import { resolveWorkspace } from "../../core/config/config.js";
import { startDaemon, type DaemonHandle } from "../server/server.js";
import type { DaemonCtx } from "../server/context.js";
import { SessionRegistry } from "../sessions/sessions.js";
import { EventBus } from "./events.js";
import { registerApiRoutes } from "./api.js";
import { OverlayTracker } from "../overlay/tracker.js";
import { registerAgentRoutes, SESSION_HEADER } from "../../agent/http.js";

/**
 * Overlay mode: an existing Markdown task folder tracked in place. Item files
 * hold state only, task files get a `te:` tag, and with `commit: false` the
 * daemon never commits — the human does.
 */

let home: string;
let root: string;
let plans: string;
let ctx: DaemonCtx;
let daemon: DaemonHandle;
let api: (path: string, init?: RequestInit) => Promise<Response>;

const git = (...a: string[]) => execFileSync("git", a, { cwd: root, encoding: "utf8" }).trim();
const post = (path: string, body: unknown) =>
  api(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }).then((r) => r.json() as Promise<Record<string, unknown>>);

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-overlay-"));
  root = join(home, "Tasks");
  plans = join(root, ".teamengage");
  mkdirSync(join(root, "global", "done"), { recursive: true });
  mkdirSync(join(plans, "items"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: tasks\nprefix: TK\nmode: overlay\ncommit: false\nprojects:\n  global: { prefix: GL }\n",
  );
  writeFileSync(join(root, "global", "TASK-12-gate.md"), "# TASK-12: Wait gate\n\nGate body.\n");
  writeFileSync(
    join(root, "global", "TASK-13-rerun.md"),
    "# TASK-13: Mission re-run\n\n**Order:** after TASK-12.\n\nRerun body.\n",
  );
  writeFileSync(join(root, "global", "TASK-13-rerun.simple.md"), "Plain words.\n");
  writeFileSync(join(root, "global", "done", "TASK-01-view.md"), "# TASK-01: View mode\n\nDone.\n");
  execFileSync("git", ["init", "-b", "main"], { cwd: root });
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  git("add", "-A");
  git("commit", "-m", "human tasks");

  const ws = resolveWorkspace(root, { home });
  const store = new PlansStore(ws, "test");
  await store.init();
  ctx = {
    home,
    machine: "test",
    workspaces: new Map([["tasks", { ws, store }]]),
    sessions: new SessionRegistry("test"),
    bus: new EventBus(),
  };
  daemon = await startDaemon({
    home,
    register: (app) => {
      registerApiRoutes(app, ctx);
      registerAgentRoutes(app, ctx);
    },
  });
  api = (path, init = {}) =>
    fetch(`${daemon.url}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${daemon.token}`, ...(init.headers ?? {}) },
    });
});

afterAll(async () => {
  await daemon.close();
  rmSync(home, { recursive: true, force: true });
});

const store = () => ctx.workspaces.get("tasks")!.store;
const byLegacy = (l: string) =>
  [...store().idx.items.values()].find((i) => i.meta.legacy_id === l)!;

describe("overlay import", () => {
  it("records relative sources, copies no content, tags task files, never commits", async () => {
    const head = git("rev-parse", "HEAD");
    const r = await post("/api/import", { folder: join(root, "global"), project: "global", apply: true });
    expect(r.created).toHaveLength(3);

    const t13 = byLegacy("TASK-13-rerun");
    expect(t13.meta.source).toBe("global/TASK-13-rerun.md");
    expect(t13.meta.simple_source).toBe("global/TASK-13-rerun.simple.md");
    expect(t13.meta.imported_from).toBeUndefined();
    expect(t13.meta.depends_on).toEqual([byLegacy("TASK-12-gate").meta.id]);
    expect(byLegacy("TASK-01-view").meta.status).toBe("done");
    expect(t13.sections.find((s) => s.heading === "Summary")).toBeUndefined();
    const itemText = readFileSync(join(plans, t13.path), "utf8");
    expect(itemText).not.toContain("Rerun body");

    const id = t13.meta.id;
    expect(readFileSync(join(root, "global", "TASK-13-rerun.md"), "utf8")).toBe(
      `---\nte: ${id}\n---\n# TASK-13: Mission re-run\n\n**Order:** after TASK-12.\n\nRerun body.\n`,
    );
    expect(readFileSync(join(root, "global", "TASK-13-rerun.simple.md"), "utf8")).toBe(
      `---\nte: ${id}\n---\nPlain words.\n`,
    );

    await post(`/api/items/${id}/approve`, {});
    expect(git("rev-parse", "HEAD")).toBe(head);
    expect(git("status", "--porcelain")).toContain(".teamengage/");
  });

  it("brief returns the live task file; a moved file is found by its tag", async () => {
    const id = byLegacy("TASK-13-rerun").meta.id;
    const get = async () =>
      (await (await api(`/api/items/${id}`)).json()) as {
        source: { path: string; text: string; moved: boolean; simple?: { text: string } };
      };
    let b = await get();
    expect(b.source.path).toBe("global/TASK-13-rerun.md");
    expect(b.source.text).toContain("Rerun body.");
    expect(b.source.text).not.toContain("te:");
    expect(b.source.simple?.text).toBe("Plain words.\n");

    // the human edits and moves the file — content is read live
    writeFileSync(
      join(root, "global", "TASK-13-rerun.md"),
      `---\nte: ${id}\n---\n# TASK-13: Mission re-run\n\nEdited.\n`,
    );
    renameSync(join(root, "global", "TASK-13-rerun.md"), join(root, "global", "done", "TASK-13-rerun.md"));
    b = await get();
    expect(b.source).toMatchObject({ path: "global/done/TASK-13-rerun.md", moved: true });
    expect(b.source.text).toContain("Edited.");
  });

  it("re-import skips tagged files and flags tags from elsewhere", async () => {
    writeFileSync(join(root, "global", "TASK-14-new.md"), "# TASK-14: New\n\nNew.\n");
    writeFileSync(join(root, "global", "TASK-15-foreign.md"), "---\nte: GL-0999\n---\n# TASK-15\n");
    const r = await post("/api/import", { folder: join(root, "global"), project: "global", apply: true });
    expect(r.created).toHaveLength(1);
    expect(byLegacy("TASK-14-new").meta.source).toBe("global/TASK-14-new.md");
    const amb = r.ambiguities as Array<{ kind: string; file: string }>;
    expect(amb).toContainEqual(expect.objectContaining({ kind: "unknown_tag", file: "TASK-15-foreign.md" }));
  });

  it("refuses an overlay import from outside the workspace root", async () => {
    const outside = join(home, "elsewhere");
    mkdirSync(outside, { recursive: true });
    const res = await api("/api/import", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ folder: outside, apply: false }),
    });
    expect(res.status).toBeGreaterThanOrEqual(400);
  });
});

describe("overlay tracker (task-folder watcher)", () => {
  const until = async (cond: () => boolean, ms = 5000) => {
    const t0 = Date.now();
    while (!cond()) {
      if (Date.now() - t0 > ms) throw new Error("timed out");
      await new Promise((r) => setTimeout(r, 25));
    }
  };

  it("records moves, reports untracked/foreign files, adopts one file", async () => {
    const tracker = new OverlayTracker(store(), { debounceMs: 50 });
    ctx.workspaces.get("tasks")!.overlay = tracker;
    try {
      await tracker.start();
      // TASK-13 was moved into done/ by the previous test — the start scan records it
      const t13 = byLegacy("TASK-13-rerun");
      expect(t13.meta.source).toBe("global/done/TASK-13-rerun.md");
      expect(readFileSync(join(plans, t13.path), "utf8")).toContain("human moved source → global/done/TASK-13-rerun.md");
      const kinds = () => tracker.findings().map((f) => `${f.kind} ${f.path}`);
      expect(kinds()).toContain("unknown_tag global/TASK-15-foreign.md");
      // surfaced through the regular findings endpoint
      const viaApi = (await (await api("/api/findings")).json()) as Array<{ kind: string }>;
      expect(viaApi.map((f) => f.kind)).toContain("unknown_tag");

      // a new task file appears → untracked finding
      writeFileSync(join(root, "global", "TASK-16-later.md"), "# TASK-16: Later\n\nLater.\n");
      await until(() => kinds().includes("untracked_task_file global/TASK-16-later.md"));

      // adopt just that file
      const r = await post("/api/import", {
        folder: join(root, "global", "TASK-16-later.md"),
        project: "global",
        apply: true,
      });
      expect(r.created).toHaveLength(1);
      const t16 = byLegacy("TASK-16-later");
      expect(t16.meta).toMatchObject({ status: "draft", source: "global/TASK-16-later.md" });
      await until(() => !kinds().some((k) => k.includes("TASK-16")));

      // a file deleted outright → missing_source, item kept
      rmSync(join(root, "global", "TASK-16-later.md"));
      await until(() => kinds().includes("missing_source global/TASK-16-later.md"));
      expect(byLegacy("TASK-16-later")).toBeDefined();
    } finally {
      await tracker.close();
      ctx.workspaces.get("tasks")!.overlay = undefined;
    }
  });
});

describe("overlay propose writes real task files", () => {
  const agent = async (path: string, body: unknown, token?: string) => {
    const r = await fetch(`${daemon.url}${path}`, {
      method: "POST",
      headers: token ? { [SESSION_HEADER]: token } : {},
      body: JSON.stringify(body),
    });
    return { status: r.status, text: await r.text() };
  };

  it("renders TASK-NN / PHASE-NN files from the template, tagged and tracked", async () => {
    const token = /^token (\S+)/.exec((await agent("/agent/hello", { agent: "planner" })).text)![1];
    const t13 = byLegacy("TASK-13-rerun").meta.id;
    const r = await agent(
      "/agent/propose",
      {
        items: [
          {
            title: "Clear latched events on restart",
            project: "global",
            depends_on: [t13],
            touches: ["droneengage_mavlink: src/mission/**"],
            acceptance: ["second AUTO run fires module events", "ctest -R mission_restart passes"],
            summary: "Reset latched events when a restart is detected.",
            simple: "Events fire again on a second flight.",
            domains: ["mavlink"],
          },
          { title: "Follow-up cleanup", project: "global", domains: ["meta"] },
          { type: "epic", title: "Protocol v3", project: "global", domains: ["meta"] },
        ],
      },
      token,
    );
    expect(r.status).toBe(200);
    // global/ holds TASK-12, 14, 15 and done/TASK-01, 13; GL item TASK-16's
    // file was deleted but the item still records it → 16 is not reused
    const lines = r.text.trim().split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatch(/^proposed GL-\d{4} → global\/TASK-17-clear-latched-events-on-restart\.md$/);
    expect(lines[1]).toMatch(/→ global\/TASK-18-follow-up-cleanup\.md$/);
    expect(lines[2]).toMatch(/→ global\/PHASE-01-protocol-v3\.md$/);

    const id = /^proposed (\S+)/.exec(lines[0])![1];
    const it = store().idx.get(id)!;
    expect(it.meta).toMatchObject({
      status: "draft",
      source: "global/TASK-17-clear-latched-events-on-restart.md",
      depends_on: [t13],
    });
    // TE-0178: no .simple.md companion — the simple version is a ## Simple
    // section inside the task file
    expect(it.meta.simple_source).toBeUndefined();
    // the tracking file holds state only — the content is in the task file
    expect(it.sections.find((s) => s.heading === "Summary")).toBeUndefined();
    expect(readFileSync(join(plans, it.path), "utf8")).not.toContain("Reset latched events");

    const task = readFileSync(join(root, "global", "TASK-17-clear-latched-events-on-restart.md"), "utf8");
    expect(task).toBe(
      [
        "---",
        `te: ${id}`,
        "---",
        "# Clear latched events on restart",
        "",
        `**Depends on:** ${t13}`,
        "**Touches:** droneengage_mavlink: src/mission/**",
        "",
        "## Summary",
        "Reset latched events when a restart is detected.",
        "",
        "## Simple",
        "Events fire again on a second flight.",
        "",
        "## Acceptance",
        "- [ ] second AUTO run fires module events",
        "- [ ] ctest -R mission_restart passes",
        "",
        "## Artifacts",
        "",
        "## Notes",
        "",
        "## Thoughts",
        "",
      ].join("\n"),
    );
    expect(existsSync(join(root, "global", "TASK-17-clear-latched-events-on-restart.simple.md"))).toBe(false);

    // brief serves the new file; the epic is an epic
    const b = (await (await api(`/api/items/${id}`)).json()) as { source: { text: string } };
    expect(b.source.text).toContain("## Acceptance");
    const epicId = /^proposed (\S+)/.exec(lines[2])![1];
    expect(store().idx.get(epicId)!.meta.type).toBe("epic");

    // the tracker sees the new files as tracked, not untracked
    const tracker = new OverlayTracker(store(), { debounceMs: 50 });
    await tracker.rescan();
    expect(tracker.findings().filter((f) => f.path?.includes("TASK-17") || f.path?.includes("PHASE-01"))).toEqual([]);
  });

  it("refuses a project folder outside the workspace root", async () => {
    const ws = ctx.workspaces.get("tasks")!.ws;
    ws.config.projects.escape = { prefix: "ES", path: "../outside" };
    try {
      await expect(
        store().createItems([{ type: "task", title: "x", project: "escape" }], {
          kind: "human",
          session: "human",
          machine: "test",
        }),
      ).rejects.toThrow(/outside the workspace root/);
    } finally {
      delete ws.config.projects.escape;
    }
  });

  it("follow-up hints carry the source item's project; the follow-up lands in it", async () => {
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await store().createItems(
      [{ type: "task", title: "Project-scoped source", project: "global", domains: ["meta"] }],
      human,
    );
    const src = ids[0];
    expect(store().idx.get(src)!.meta.project).toBe("global");

    const res = await api(`/api/items/${src}/followup-hints`);
    expect(res.status).toBe(200);
    const hints = (await res.json()) as { title: string; project: string | null; domains: string[] };
    expect(hints.project).toBe("global");

    // what the form sends back — the follow-up keeps the GL prefix and the
    // global/ folder instead of falling back to the workspace default
    const r = await api("/api/propose", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        items: [{
          type: "task",
          title: hints.title,
          project: hints.project ?? undefined,
          found_by: [src],
          domains: hints.domains,
        }],
      }),
    });
    expect(r.status).toBe(200);
    const { ids: newIds } = (await r.json()) as { ids: string[] };
    const followUp = store().idx.get(newIds[0])!;
    expect(followUp.meta.id).toMatch(/^GL-/);
    expect(followUp.meta.project).toBe("global");
    expect(followUp.meta.source).toMatch(/^global\/TASK-\d+-/);
    expect(existsSync(join(root, followUp.meta.source!))).toBe(true);
  });

  it("an agent propose without project inherits the found_by item's project", async () => {
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids: gl } = await store().createItems(
      [{ type: "task", title: "GL origin", project: "global", domains: ["meta"] }],
      human,
    );
    const { ids: rootIds } = await store().createItems(
      [{ type: "task", title: "Root origin", domains: ["meta"] }],
      human,
    );

    // no project given — the follow-up inherits global from its origin
    const inherit = await post("/api/propose", {
      items: [{ type: "bug", title: "Inherited project fix", domains: ["meta"], found_by: gl }],
    });
    expect(inherit.ids).toHaveLength(1);
    const inh = store().idx.get((inherit.ids as string[])[0])!;
    expect(inh.meta.project).toBe("global");
    expect(inh.meta.id).toMatch(/^GL-/);

    // an explicit project wins over inheritance — root work pulled into
    // global on purpose lands in global
    const explicit = await post("/api/propose", {
      items: [{ type: "bug", title: "Explicit project fix", project: "global", domains: ["meta"], found_by: rootIds }],
    });
    expect(store().idx.get((explicit.ids as string[])[0])!.meta.project).toBe("global");

    // mixed origins (global + root) are ambiguous — the default applies
    const mixed = await post("/api/propose", {
      items: [{ type: "bug", title: "Mixed origins fix", domains: ["meta"], found_by: [...gl, ...rootIds] }],
    });
    expect(store().idx.get((mixed.ids as string[])[0])!.meta.project).toBeUndefined();

    // a follow-up of root work stays in the default project
    const plain = await post("/api/propose", {
      items: [{ type: "bug", title: "Root follow-up fix", domains: ["meta"], found_by: rootIds }],
    });
    expect(store().idx.get((plain.ids as string[])[0])!.meta.project).toBeUndefined();
  });
});

describe("propose: #N batch-local refs", () => {
  const human = { kind: "human" as const, session: "human", machine: "test" };

  it("resolves #N to earlier items of the same call, in the file and the item", async () => {
    const { ids, files } = await store().createItems(
      [
        { type: "epic", title: "Batch epic", project: "global" },
        { type: "task", title: "Batch first", project: "global", parent: "#0" },
        { type: "task", title: "Batch second", project: "global", parent: "#0", depends_on: ["#1"] },
      ],
      human,
    );
    const second = store().idx.get(ids[2])!.meta;
    expect(second).toMatchObject({ parent: ids[0], depends_on: [ids[1]] });
    const text = readFileSync(join(root, files[2]), "utf8");
    expect(text).toContain(`**Depends on:** ${ids[1]}\n**Parent:** ${ids[0]}\n`);
  });

  it("refuses forward or self references", async () => {
    await expect(
      store().createItems(
        [{ type: "task", title: "Points ahead", project: "global", depends_on: ["#1"] }, { type: "task", title: "Later", project: "global" }],
        human,
      ),
    ).rejects.toThrow(/earlier item/);
  });
});

describe("propose refuses a same-title duplicate (TE-0341)", () => {
  const human = { kind: "human" as const, session: "human", machine: "test" };

  it("refuses a title an open item of the same project already has — the error names the id", async () => {
    const { ids } = await store().createItems(
      [{ type: "task", title: "Guard the scan window", project: "global", domains: ["x"] }],
      human,
    );
    const [existing] = ids;
    // case, spaces, punctuation and a leading "TASK-NN —" prefix all normalize away
    const bad = await post("/api/propose", {
      items: [{ type: "task", title: "TASK-77 — guard  THE  scan-window!", project: "global", domains: ["x"] }],
    });
    expect(bad.error).toBe("VALIDATION");
    expect(String(bad.message)).toContain(existing);
    expect(String(bad.message)).toMatch(/relates, depends_on or found_by/);
    // a "Bug:" prefix normalizes away too
    const badBug = await post("/api/propose", {
      items: [{ type: "bug", title: "Bug: guard the scan window", project: "global", domains: ["x"] }],
    });
    expect(badBug.error).toBe("VALIDATION");
    // a different project is a different namespace — no refusal
    const other = await post("/api/propose", {
      items: [{ type: "task", title: "Guard the scan window", domains: ["x"] }],
    });
    expect(other.error).toBeUndefined();
  });

  it("refuses two items with the same normalized title in one call", async () => {
    const bad = await post("/api/propose", {
      items: [
        { type: "task", title: "One fresh batch title", domains: ["x"] },
        { type: "task", title: "one fresh batch title!", domains: ["x"] },
      ],
    });
    expect(bad.error).toBe("VALIDATION");
    expect(String(bad.message)).toMatch(/same title as item 0/);
  });

  it("an item that names the match in relates, depends_on or found_by is created", async () => {
    for (const field of ["relates", "depends_on", "found_by"] as const) {
      const { ids } = await store().createItems(
        [{ type: "task", title: `Named via ${field}`, project: "global", domains: ["x"] }],
        human,
      );
      const ok = await post("/api/propose", {
        items: [{ type: "task", title: `named via ${field}!`, project: "global", domains: ["x"], [field]: ids }],
      });
      expect(ok.error).toBeUndefined();
      expect(ok.ids).toHaveLength(1);
    }
    // a batch sibling named by #N counts too
    const pair = await post("/api/propose", {
      items: [
        { type: "task", title: "Batch twin", domains: ["x"] },
        { type: "task", title: "batch twin", domains: ["x"], relates: ["#0"] },
      ],
    });
    expect(pair.error).toBeUndefined();
    expect(pair.ids).toHaveLength(2);
  });

  it("a done or dropped item with the same title does not cause a refusal", async () => {
    // TASK-01-view was imported from done/ — its status is terminal
    expect(byLegacy("TASK-01-view").meta.status).toBe("done");
    const doneDup = await post("/api/propose", {
      items: [{ type: "task", title: "View mode", project: "global", domains: ["x"] }],
    });
    expect(doneDup.error).toBeUndefined();
    expect(doneDup.ids).toHaveLength(1);

    const { ids } = await store().createItems(
      [{ type: "task", title: "Short lived dup", project: "global", domains: ["x"] }],
      human,
    );
    await post(`/api/items/${ids[0]}/drop`, {});
    expect(store().idx.get(ids[0])!.meta.status).toBe("dropped");
    const droppedDup = await post("/api/propose", {
      items: [{ type: "task", title: "short lived dup", project: "global", domains: ["x"] }],
    });
    expect(droppedDup.error).toBeUndefined();
    expect(droppedDup.ids).toHaveLength(1);
  });
});

describe("ideas and relates", () => {
  const human = { kind: "human" as const, session: "human", machine: "test" };

  it("an idea lands as IDEA-NN-…, lighter body, never ready for agents", async () => {
    const { ids, files } = await store().createItems(
      [{ type: "idea", title: "IDEA-1 — Tree missions", project: "global", summary: "what if missions were trees" }],
      human,
    );
    const [id] = ids;
    expect(store().idx.get(id)!.meta.type).toBe("idea");
    expect(store().idx.get(id)!.meta.status).toBe("ready");
    expect(files[0]).toMatch(/^global\/IDEA-\d+.*\.md$/);
    const text = readFileSync(join(root, files[0]), "utf8");
    expect(text).not.toContain("**Depends on:**");
    expect(text).not.toContain("**Touches:**");
    expect(text).not.toContain("## Acceptance");

    // ready from the start (TE-0299) — still never claimable: it is a source
    const claim = await post(`/api/items/${id}/claim`, {});
    expect(claim.error).toBe("CLAIM_REFUSED");
    expect(String(claim.message)).toMatch(/ideas are sources/);
  });

  it("relates: batch refs, file line, brief both directions, relate endpoint", async () => {
    const { ids, files } = await store().createItems(
      [
        { type: "idea", title: "Source thought", project: "global" },
        { type: "task", title: "From the idea", project: "global", relates: ["#0"] },
      ],
      human,
    );
    const [idea, task] = ids;
    expect(store().idx.get(task)!.meta.relates).toEqual([idea]);
    const text = readFileSync(join(root, files[1]), "utf8");
    expect(text).toContain(`**Relates:** ${idea}`);

    // brief shows the edge both ways
    const b1 = (await (await api(`/api/items/${task}`)).json()) as {
      relates: Array<{ ref: string; status: string }>;
    };
    expect(b1.relates.map((r) => r.ref)).toEqual([idea]);
    const b2 = (await (await api(`/api/items/${idea}`)).json()) as {
      referenced_by: Array<{ ref: string }>;
    };
    expect(b2.referenced_by.map((r) => r.ref)).toContain(task);

    // the relate endpoint rewrites meta + the file line; --off style [] clears
    const r = await post(`/api/items/${task}/relate`, { relates: [] });
    expect(r.relates).toEqual([]);
    expect(store().idx.get(task)!.meta.relates).toEqual([]);
    expect(readFileSync(join(root, files[1]), "utf8")).not.toContain("**Relates:**");

    // refs must exist; self-reference refused
    const bad = await post(`/api/items/${task}/relate`, { relates: ["GL-9999"] });
    expect(String(bad.message)).toMatch(/not found/i);
    const self = await post(`/api/items/${task}/relate`, { relates: [task] });
    expect(String(self.message)).toMatch(/itself/);
  });

  it("found_here: item brief and list return problem items that name the item", async () => {
    const { ids } = await store().createItems([{ type: "task", title: "Found here origin", project: "global" }], human);
    const [origin] = ids;
    const ok = (await post("/api/propose", {
      items: [
        { type: "bug", title: "Bug found here", project: "global", domains: ["x"], found_by: [origin] },
        { type: "task", title: "Plain task found here", project: "global", domains: ["x"], found_by: [origin] },
      ],
    })) as { ids: string[] };
    const b = (await (await api(`/api/items/${origin}`)).json()) as { found_here: Array<{ id: string; status: string }> };
    expect(b.found_here.map((r) => r.id)).toEqual([ok.ids[0]]);
    expect(b.found_here[0].status).toBeTruthy();
    const list = (await (await api("/api/items")).json()) as Array<{ id: string; found_here: Array<{ id: string }> }>;
    expect(list.find((i) => i.id === origin)!.found_here.map((r) => r.id)).toEqual([ok.ids[0]]);
  });

  it("found_by: written to meta + file line, validated, reference only, absent when unused", async () => {
    const { ids: src } = await store().createItems([{ type: "task", title: "Where it was found", project: "global" }], human);
    const [origin] = src;
    // unknown id refused (VALIDATION), nothing written
    const bad = await post("/api/propose", {
      items: [{ type: "task", title: "Bad origin", project: "global", domains: ["x"], found_by: ["GL-9999"] }],
    });
    expect(bad.error).toBe("VALIDATION");
    expect(String(bad.message)).toMatch(/unknown item GL-9999/);

    const ok = (await post("/api/propose", {
      items: [{ type: "task", title: "Fix found by origin", project: "global", domains: ["x"], found_by: [origin] }],
    })) as { ids: string[]; files: string[] };
    const [fix] = ok.ids;
    expect(store().idx.get(fix)!.meta.found_by).toEqual([origin]);
    expect(readFileSync(join(root, ok.files[0]), "utf8")).toContain(`**Found by:** ${origin}`);

    // brief shows it
    const b = (await (await api(`/api/items/${fix}`)).json()) as { found_by: Array<{ ref: string }> };
    expect(b.found_by.map((r) => r.ref)).toEqual([origin]);

    // reference only: the origin is still a draft, yet the fix is approved, offered by next and claimable
    expect(store().idx.get(origin)!.meta.status).toBe("draft");
    expect((await post(`/api/items/${fix}/approve`, {})).error).toBeUndefined();
    const next = (await (await api("/api/next?limit=50")).json()) as Array<{ meta: { id: string } }>;
    expect(next.map((i) => i.meta.id)).toContain(fix);
    expect((await post(`/api/items/${fix}/claim`, {})).error).toBeUndefined();

    // found-by endpoint: validates, sets, clears
    expect(String((await post(`/api/items/${origin}/found-by`, { found_by: [origin] })).message)).toMatch(/itself/);
    expect((await post(`/api/items/${origin}/found-by`, { found_by: [fix] })).found_by).toEqual([fix]);
    expect(store().idx.get(origin)!.meta.found_by).toEqual([fix]);
    await post(`/api/items/${origin}/found-by`, { found_by: [] });
    expect(store().idx.get(origin)!.meta.found_by).toBeUndefined();

    // an item without found_by keeps no key in its item file and no line in its task file
    const plain = readFileSync(join(plans, store().idx.get(origin)!.path), "utf8");
    expect(plain).not.toMatch(/^found_by:/m);
    const { files } = await store().createItems([{ type: "task", title: "Plain one", project: "global" }], human);
    expect(readFileSync(join(root, files[0]), "utf8")).not.toContain("Found by");
  });

  it("the web UI can capture one: POST /api/propose as the human", async () => {
    const ws = (await (await api("/api/workspace")).json()) as { name: string; projects: Array<{ name: string }> };
    expect(ws.name).toBe("tasks");
    expect(ws.projects.map((p) => p.name)).toContain("global");

    const r = (await post("/api/propose", {
      items: [{ type: "idea", title: "Web thought", project: "global", summary: "captured from the board" }],
    })) as { ids: string[]; files: string[] };
    const [id] = r.ids;
    expect(store().idx.get(id)!.meta.type).toBe("idea");
    expect(store().idx.get(id)!.meta.status).toBe("ready");
    expect(r.files[0]).toMatch(/^global\/IDEA-\d+.*\.md$/);
    expect(readFileSync(join(root, r.files[0]), "utf8")).toContain("captured from the board");

    const bad = await post("/api/propose", { items: [{ type: "not-a-type", title: "x" }] });
    expect(bad.error).toBe("USAGE");
  });

  it("next never offers an idea", async () => {
    const { ids } = await store().createItems([{ type: "idea", title: "Ready thought", project: "global" }], human);
    const next = (await (await api("/api/next?limit=50")).json()) as Array<{ meta: { id: string } }>;
    expect(next.map((i) => i.meta.id)).not.toContain(ids[0]);
  });
});

describe("discussions", () => {
  const human = { kind: "human" as const, session: "human", machine: "test" };

  it("a discussion lands as DISC-NN-… with the ten sections, never claimable, derived state", async () => {
    const { ids, files } = await store().createItems(
      [
        {
          type: "discussion",
          title: "DISC-1 — Strategy review",
          project: "global",
          summary: "we reviewed the phases",
          sections: { Participants: "- the human\n- devin" },
        },
      ],
      human,
    );
    const [id] = ids;
    expect(store().idx.get(id)!.meta.type).toBe("discussion");
    expect(store().idx.get(id)!.meta.status).toBe("ready");
    expect(files[0]).toMatch(/^global\/DISC-\d+-.*\.md$/);
    const text = readFileSync(join(root, files[0]), "utf8");
    for (const h of [
      "Summary",
      "Participants",
      "Context",
      "Key points",
      "Decisions reached",
      "Open questions",
      "Guidelines",
      "Actions",
      "Artifacts",
      "Notes",
    ]) {
      expect(text).toContain(`## ${h}`);
    }
    expect(text).toContain("- devin");
    expect(text).not.toContain("**Depends on:**");
    expect(text).not.toContain("## Acceptance");

    // ready from the start (TE-0299), still never claimable
    expect(store().idx.get(id)!.idea_state).toBe("ready");
    const claim = await post(`/api/items/${id}/claim`, {});
    expect(claim.error).toBe("CLAIM_REFUSED");
    expect(String(claim.message)).toMatch(/discussions are never claimed/);

    // a ready task that names it in relates — still ready, sources don't track planning
    const { ids: tids } = await store().createItems(
      [{ type: "task", title: "Plan from the chat", project: "global", relates: [id] }],
      human,
    );
    await post(`/api/items/${tids[0]}/approve`, {});
    const d = store().idx.get(id)!;
    expect(d.idea_state).toBe("ready");
    expect(d.idea_refs).toEqual(tids);
    const q = (await (await api("/api/items?type=discussion")).json()) as Array<{
      id: string;
      type: string;
      idea_state?: string;
    }>;
    expect(q.length).toBeGreaterThan(0);
    expect(q.every((i) => i.type === "discussion")).toBe(true);
    expect(q.find((i) => i.id === id)!.idea_state).toBe("ready");

    // next never offers a discussion
    const next = (await (await api("/api/next?limit=50")).json()) as Array<{ meta: { id: string } }>;
    expect(next.map((i) => i.meta.id)).not.toContain(id);
  });

  it("capture writes the DISC file and the .transcript.md sidecar, linked in ## Artifacts", async () => {
    const r = (await post("/api/discussions", {
      title: "Gate design chat",
      project: "global",
      summary: "we talked about the wait gate",
      participants: ["the human", "claude"],
      transcript_text: "## user\n\nhow does the gate work?\n\n## assistant\n\nit holds the mission\n",
    })) as Record<string, unknown>;
    expect(r.error).toBeUndefined();
    const id = String(r.id);
    const file = String(r.file);
    const tpath = String(r.transcript);
    expect(file).toMatch(/^global\/DISC-\d+-.*\.md$/);
    expect(tpath).toBe(file.replace(/\.md$/, ".transcript.md"));
    expect(String(r.warning)).toMatch(/plans git repo/);
    // discussion lands ready (a saved record, not a draft to approve)
    const it0 = store().idx.get(id)!;
    expect(it0.meta.type).toBe("discussion");
    expect(it0.idea_state).toBe("ready");
    const text = readFileSync(join(root, file), "utf8");
    expect(text).toContain("## Artifacts");
    expect(text).toContain(tpath);
    expect(text).toContain("- claude");
    expect(readFileSync(join(root, tpath), "utf8")).toContain("## user");
    // the sidecar is a transcript file, not an item
    expect(store().idx.get(tpath)).toBeUndefined();
  });

  it("capture converts a Claude Code JSONL export to Markdown turns", async () => {
    const jsonl = [
      JSON.stringify({ type: "summary", summary: "Gate talk" }),
      JSON.stringify({ type: "user", message: { role: "user", content: "explain the gate" } }),
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: "it waits" } }),
    ].join("\n");
    const r = (await post("/api/discussions", {
      title: "JSONL chat",
      project: "global",
      transcript_text: jsonl,
    })) as Record<string, unknown>;
    expect(r.error).toBeUndefined();
    expect(r.format).toBe("jsonl");
    const stored = readFileSync(join(root, String(r.transcript)), "utf8");
    expect(stored).toContain("## user\n\nexplain the gate");
    expect(stored).toContain("## assistant\n\nit waits");
  });

  it("capture refuses a secret and names the line; redact masks it", async () => {
    const bad = await post("/api/discussions", {
      title: "Leaky chat",
      project: "global",
      transcript_text: "all fine\nuser: my key is sk-ant-api03-AbCdEfGhIjKlMnOpQr\n",
    });
    expect(bad.error).toBe("VALIDATION");
    expect(String(bad.message)).toMatch(/line 2/);
    const ok = (await post("/api/discussions", {
      title: "Scrubbed chat",
      project: "global",
      transcript_text: "user: my key is sk-ant-api03-AbCdEfGhIjKlMnOpQr\n",
      redact: true,
    })) as Record<string, unknown>;
    expect(ok.error).toBeUndefined();
    expect(ok.redacted).toBe(1);
    const stored = readFileSync(join(root, String(ok.transcript)), "utf8");
    expect(stored).toContain("[REDACTED]");
    expect(stored).not.toContain("sk-ant-api03");
    // sensitive keeps the secret but tags the artifact
    const keep = (await post("/api/discussions", {
      title: "Kept chat",
      project: "global",
      transcript_text: "user: my key is sk-ant-api03-AbCdEfGhIjKlMnOpQr\n",
      sensitive: true,
    })) as Record<string, unknown>;
    expect(keep.error).toBeUndefined();
    const kept = readFileSync(join(root, String(keep.file)), "utf8");
    expect(kept).toContain("!sensitive");
  });

  it("capture refuses a transcript over discussions.transcript_max_mb", async () => {
    const ws = ctx.workspaces.get("tasks")!.ws;
    ws.config.discussions.transcript_max_mb = 0.000001;
    try {
      const r = await post("/api/discussions", {
        title: "Huge chat",
        project: "global",
        transcript_text: "x".repeat(100),
      });
      expect(r.error).toBe("VALIDATION");
      expect(String(r.message)).toMatch(/transcript_max_mb/);
    } finally {
      ws.config.discussions.transcript_max_mb = 20;
    }
  });

  it("the agent capture tool runs the same pipeline over /agent/capture", async () => {
    const hello = await fetch(`${daemon.url}/agent/hello`, {
      method: "POST",
      body: JSON.stringify({ agent: "capturer" }),
    });
    const token = /^token (\S+)/.exec(await hello.text())![1];
    const r = await fetch(`${daemon.url}/agent/capture`, {
      method: "POST",
      headers: { [SESSION_HEADER]: token },
      body: JSON.stringify({
        title: "Agent-side chat",
        project: "global",
        transcript_text: "user: hello\nassistant: hi\n",
        relates: [],
      }),
    });
    expect(r.status).toBe(200);
    const text = await r.text();
    const id = /captured (GL-\d+)/.exec(text)![1];
    expect(text).toContain(".transcript.md");
    expect(text).toMatch(/warning:.*plans git repo/);
    expect(store().idx.get(id)!.meta.type).toBe("discussion");
  });

  it("te discuss save reads a JSONL file and captures it as Markdown turns", async () => {
    const chat = join(home, "chat.jsonl");
    writeFileSync(
      chat,
      [
        JSON.stringify({ type: "user", message: { role: "user", content: "ships or gates?" } }),
        JSON.stringify({ type: "assistant", message: { role: "assistant", content: "gates" } }),
      ].join("\n"),
    );
    const out: string[] = [];
    const origOut = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((s: string) => (out.push(String(s)), true)) as typeof process.stdout.write;
    let code: number;
    try {
      const { discussCmd } = await import("../../cli/commands/discuss.js");
      code = await discussCmd(["save", chat, "--title", "CLI chat", "--project", "global"], home);
    } finally {
      process.stdout.write = origOut;
    }
    expect(code!).toBe(0);
    const text = out.join("");
    expect(text).toMatch(/captured GL-\d+/);
    expect(text).toContain("(JSONL → Markdown)");
    const id = /captured (GL-\d+)/.exec(text)![1];
    const it0 = store().idx.get(id)!;
    const stored = readFileSync(
      join(root, String(it0.meta.source).replace(/\.md$/, ".transcript.md")),
      "utf8",
    );
    expect(stored).toContain("## user\n\nships or gates?");
  });

  describe("find and read (TE-0158)", () => {
    let token: string;
    const call = (tool: string, body: Record<string, unknown> = {}) =>
      fetch(`${daemon.url}/agent/${tool}`, {
        method: "POST",
        headers: { [SESSION_HEADER]: token },
        body: JSON.stringify(body),
      }).then(async (r) => ({ status: r.status, text: await r.text() }));

    it("query type=discussion lists only discussions; search finds key points, transcripts only with in:transcript; brief pages the chat", async () => {
      const hello = await fetch(`${daemon.url}/agent/hello`, {
        method: "POST",
        body: JSON.stringify({ agent: "reader" }),
      });
      token = /^token (\S+)/.exec(await hello.text())![1];

      // a discussion with a distinctive key point and a transcript-only word
      const cap = await post("/api/discussions", {
        title: "Throttle chat",
        project: "global",
        sections: { "Key points": "- the gate must hold zeppelin-speed bursts" },
        transcript_text:
          "## user\n\nhow fast?\n\n## assistant\n\nfast enough for zeppelin-bursts, and the codeword is plumcake\n",
      });
      const discId = String(cap.id);

      // query type=discussion returns only discussions
      const q = await call("query", { type: "discussion" });
      expect(q.status).toBe(200);
      const rows = q.text.trim().split("\n");
      expect(rows.length).toBeGreaterThan(0);
      const qIds = rows.map((l) => /^(\S+)/.exec(l)![1]);
      expect(qIds.every((x) => store().idx.get(x)!.meta.type === "discussion")).toBe(true);
      expect(rows.some((l) => l.includes(discId))).toBe(true);
      expect(q.text).toContain("idea_state:");

      // a word in a key point is found by the default search
      const s1 = await call("search", { text: "zeppelin" });
      expect(s1.status).toBe(200);
      expect(s1.text).toContain(`discussion ${discId}`);

      // a transcript-only word is NOT in the default corpus
      const s2 = await call("search", { text: "plumcake" });
      expect(s2.text).not.toContain(`discussion ${discId}`);
      expect(s2.text).not.toContain(`transcript ${discId}`);
      // ... but in: transcript finds it
      const s3 = await call("search", { text: "plumcake", in: "transcript" });
      expect(s3.status).toBe(200);
      expect(s3.text).toContain(`transcript ${discId}`);

      // a task that relates to it shows up in brief
      const { ids: tids } = await store().createItems(
        [
          {
            type: "task",
            title: "Use the throttle chat",
            project: "global",
            relates: [discId],
            domains: ["teamengage"],
          },
        ],
        human,
      );
      const b = await call(`brief/${discId}`);
      expect(b.status).toBe(200);
      expect(b.text.split("\n").length).toBeLessThanOrEqual(120);
      expect(b.text).toContain(`referenced by ${tids[0]}`);
      expect(b.text).toContain("transcript:");
      expect(b.text).toContain("more=transcript page=N");

      // a >200-line transcript pages: page 2 holds lines 201+
      const longChat = Array.from({ length: 250 }, (_, i) => `question number ${i + 1}`).join(
        "\n",
      );
      const cap2 = await post("/api/discussions", {
        title: "Long chat",
        project: "global",
        transcript_text: longChat,
      });
      const id2 = String(cap2.id);
      const p1 = await call(`brief/${id2}`, { more: "transcript", page: 1 });
      expect(p1.text).toContain("page 1/2");
      expect(p1.text).toContain("question number 1");
      expect(p1.text).not.toContain("question number 250");
      const p2 = await call(`brief/${id2}`, { more: "transcript", page: 2 });
      expect(p2.text).toContain("page 2/2");
      expect(p2.text).toContain("lines 201–");
      expect(p2.text).toContain("question number 250");

      // the web UI reads the same pages through /api/discussions/<id>/transcript
      const tp = (await (
        await api(`/api/discussions/${id2}/transcript?page=2`)
      ).json()) as { path: string; page: number; pages: number; total: number; text: string };
      expect(tp.page).toBe(2);
      expect(tp.pages).toBe(2);
      expect(tp.total).toBe(251); // 250 lines + the trailing newline element
      expect(tp.path).toContain(".transcript.md");
      expect(tp.text).toContain("question number 250");
      expect(tp.text).not.toContain("question number 1\n");
      const t404 = await api(`/api/discussions/${id2}/transcript?page=9`);
      expect(t404.status).toBe(200); // out-of-range clamps to the last page
      const tWrong = await api(`/api/discussions/${tids[0]}/transcript`);
      expect(tWrong.status).toBe(400); // not a discussion
    });

    it("TE-0828: a stored legacy transcript normalizes at read — turns cover every page", async () => {
      const cap = await post("/api/discussions", {
        title: "Legacy chat",
        project: "global",
        transcript_text: "## user\n\nseed\n\n## assistant\n\nok\n",
      });
      const id = String(cap.id);
      const tp = (await (
        await api(`/api/discussions/${id}/transcript`)
      ).json()) as { path: string };
      // a transcript saved before the speaker-line rule: plain `name:` lines,
      // `## the human` / `## claude` headings and `## Turn N — role` heads,
      // plus content headings and a fence that must stay untouched
      const legacy = [
        "## the human",
        "",
        "first question",
        "",
        "## claude",
        "",
        "first answer",
        "",
        "human: follow up",
        "",
        "devin: follow answer",
        "",
        "## Turn 1 — assistant (devin, swe-2.1)",
        "",
        "turn answer",
        "",
        "## Session flow",
        "",
        "a pasted section heading stays content",
        "",
        "```",
        "## assistant",
        "inside a fence is not a turn",
        "```",
        "",
        ...Array.from({ length: 190 }, (_, i) => `filler line ${i + 1}`),
        "",
        "## the human",
        "",
        "late question",
      ].join("\n");
      writeFileSync(join(root, tp.path), legacy);

      const page = async (n: number) =>
        (await (await api(`/api/discussions/${id}/transcript?page=${n}`)).json()) as {
          page: number;
          pages: number;
          total: number;
          turns: Array<{ line: number; page: number; head: string }>;
          text: string;
        };
      const j1 = await page(1);
      const j2 = await page(2);
      expect(j1.pages).toBe(2);
      expect(j2.pages).toBe(2);
      // every page carries the same whole-file turn index
      expect(j1.turns).toEqual(j2.turns);
      expect(j1.turns.map((t) => t.head)).toEqual([
        "human",
        "assistant (claude)",
        "human",
        "assistant (devin)",
        "assistant (devin, swe-2.1)",
        "human",
      ]);
      for (const t of j1.turns) expect(t.page).toBe(Math.floor(t.line / 200) + 1);
      expect(j1.turns[j1.turns.length - 1].page).toBe(2);
      // the pages show the normalized heads; content headings and fenced
      // lines stay as they were
      expect(j1.text).toContain("## human\n\nfirst question");
      expect(j1.text).toContain("## assistant (claude)\n\nfirst answer");
      expect(j1.text).toContain("## assistant (devin, swe-2.1)");
      expect(j1.text).toContain("## Session flow");
      expect(j1.text).not.toContain("## the human");
      expect(j1.text).not.toContain("human: follow up");
      expect(j2.text).toContain("## human\n\nlate question");
    });

    it("TE-0829: stored transcripts in the remaining legacy formats keep their turn chips", async () => {
      const page = async (id: string, n: number) =>
        (await (await api(`/api/discussions/${id}/transcript?page=${n}`)).json()) as {
          page: number;
          pages: number;
          total: number;
          turns: Array<{ line: number; page: number; head: string }>;
          text: string;
        };
      const seed = async (title: string) => {
        const cap = await post("/api/discussions", {
          title,
          project: "global",
          transcript_text: "seed\n",
        });
        const tp = (await (
          await api(`/api/discussions/${String(cap.id)}/transcript`)
        ).json()) as { path: string };
        return { id: String(cap.id), path: tp.path };
      };

      // camera/DISC-03 and global/DISC-04: level-3 `### Human`/`### Devin`
      // speaker headings — padded past 200 lines so the turn index spans
      // both pages
      const h3 = ["# Chat", "", "## Transcript", ""];
      for (let i = 1; i <= 60; i++) {
        h3.push("### Human", "", `question ${i}`, "", "### Devin", "", `answer ${i}`, "");
        if (i === 30) h3.push(...Array.from({ length: 60 }, (_, j) => `filler ${j}`), "");
      }
      const a = await seed("Level-3 chat");
      const h3Text = h3.join("\n");
      writeFileSync(join(root, a.path), h3Text);
      const wantPages = Math.max(1, Math.ceil(h3Text.split("\n").length / 200));
      expect(wantPages).toBeGreaterThan(1);
      const ja1 = await page(a.id, 1);
      const jaLast = await page(a.id, wantPages);
      expect(ja1.pages).toBe(wantPages);
      expect(jaLast.pages).toBe(wantPages);
      expect(ja1.turns).toEqual(jaLast.turns);
      expect(ja1.turns).toHaveLength(120);
      expect(ja1.turns[0].head).toBe("human");
      expect(ja1.turns[1].head).toBe("assistant (devin)");
      for (const t of ja1.turns) expect(t.page).toBe(Math.floor(t.line / 200) + 1);
      expect(ja1.turns.some((t) => t.page === 2)).toBe(true);
      expect(ja1.text).toContain("## human\n\nquestion 1");
      expect(ja1.text).toContain("## assistant (devin)\n\nanswer 1");
      expect(ja1.text).not.toContain("### Human");
      expect(ja1.text).toContain("## Transcript");

      // andruav/DISC-08: plain `name:` speaker lines run together with no
      // blank line between the turns
      const b = await seed("Run-together chat");
      writeFileSync(
        join(root, b.path),
        [
          "human: now we want to make another human-ai test scenario",
          "we will have two mobiles one with camera and the other will strobe",
          "human: but first we will work on some UI on the web",
          "human: add this is a discussion so we dont forget it",
          "devin: noted — a discussion it is",
        ].join("\n"),
      );
      const jb = await page(b.id, 1);
      expect(jb.turns.map((t) => t.head)).toEqual([
        "human",
        "human",
        "human",
        "assistant (devin)",
      ]);
      expect(jb.text).toContain("## human\n\nnow we want to make another human-ai test scenario");
      expect(jb.text).toContain("we will have two mobiles one with camera");
      expect(jb.text).toContain("## assistant (devin)\n\nnoted — a discussion it is");
      expect(jb.text).not.toContain("human: but first");
    });

    it("promote moves a guideline to an approved lesson and a decision line to a D-record (TE-0160)", async () => {
      const hello = await fetch(`${daemon.url}/agent/hello`, {
        method: "POST",
        body: JSON.stringify({ agent: "promoter" }),
      });
      token = /^token (\S+)/.exec(await hello.text())![1];

      const cap = await post("/api/discussions", {
        title: "Promotion chat",
        project: "global",
        domains: ["teamengage"],
        sections: {
          Guidelines: "- always page long transcripts\n- keep chats distilled",
          "Decisions reached": "- the gate waits for a human nod",
        },
        transcript_text: "user: rules?\nassistant: page the transcript\n",
      });
      const discId = String(cap.id);
      const discFile = String(cap.file);

      // a guideline → a pending lesson candidate, nothing in the lessons file
      const p1 = await call("promote", {
        id: discId,
        section: "guidelines",
        line: "always page long transcripts",
        to: "lesson",
      });
      expect(p1.status).toBe(200);
      expect(p1.text).toContain("promotion #1");
      const inbox = (await (await api("/api/inbox")).json()) as {
        promotions?: Array<{ id: string; n: number; to: string; domain?: string }>;
      };
      expect(inbox.promotions?.some((x) => x.id === discId && x.n === 1 && x.to === "lesson")).toBe(
        true,
      );
      const lessonsFile = join(plans, "lessons", "teamengage.md");
      expect(existsSync(lessonsFile) ? readFileSync(lessonsFile, "utf8") : "").not.toContain(
        "always page long transcripts",
      );
      expect(readFileSync(join(root, discFile), "utf8")).toContain("pending the human's OK");

      // the human approves → the lesson line names the discussion
      const ok = (await post(`/api/items/${discId}/promotions/1`, { verdict: "approved" })) as {
        verdict?: string;
        result?: string;
        error?: string;
      };
      expect(ok.error).toBeUndefined();
      expect(ok.result).toBe("lesson for #teamengage");
      const lessons = readFileSync(lessonsFile, "utf8");
      expect(lessons).toContain(`always page long transcripts (from ${discId})`);
      const actions = readFileSync(join(root, discFile), "utf8");
      expect(actions).toContain("promotion #1 approved → lesson for #teamengage");

      // a decision line → a decision draft; approving writes the D-record
      const p2 = await call("promote", {
        id: discId,
        section: "decisions",
        line: "the gate waits for a human nod",
        to: "decision",
      });
      expect(p2.status).toBe(200);
      const ok2 = (await post(`/api/items/${discId}/promotions/2`, {
        verdict: "approved",
      })) as { result?: string; error?: string };
      expect(ok2.error).toBeUndefined();
      const dId = /^decision (D-\d+)$/.exec(ok2.result ?? "")![1];
      const dFile = readFileSync(join(plans, "decisions", `${dId}.md`), "utf8");
      expect(dFile).toContain(`item: ${discId}`);
      expect(readFileSync(join(root, discFile), "utf8")).toContain(
        `promotion #2 approved → decision ${dId}`,
      );

      // reject path: a pending promotion settles without writing anything
      await call("promote", {
        id: discId,
        section: "guidelines",
        line: "keep chats distilled",
        to: "lesson",
      });
      const rej = await post(`/api/items/${discId}/promotions/3`, { verdict: "rejected" });
      expect(rej.error).toBeUndefined();
      const promo3 = (
        (store().idx.get(discId)!.meta.promotions as Array<Record<string, unknown>>) ?? []
      ).find((p) => p.n === 3);
      expect(promo3?.state).toBe("rejected");

      // refusal cases: not a discussion, and a line that isn't in the section
      const wrong = await call("promote", {
        id: byLegacy("TASK-12-gate").meta.id,
        section: "guidelines",
        line: "x",
        to: "lesson",
      });
      expect(wrong.text).toMatch(/not a discussion/);
      const miss = await call("promote", {
        id: discId,
        section: "guidelines",
        line: "a line nobody said",
        to: "lesson",
      });
      expect(miss.text).toMatch(/no such line/);
    });

    it("a failed settle step leaves no D-record and the candidate stays pending (DE-0236)", async () => {
      const hello = await fetch(`${daemon.url}/agent/hello`, {
        method: "POST",
        body: JSON.stringify({ agent: "promoter2" }),
      });
      token = /^token (\S+)/.exec(await hello.text())![1];
      const cap = await post("/api/discussions", {
        title: "Settle failure chat",
        project: "global",
        domains: ["teamengage"],
        sections: { "Decisions reached": "- never write the record first" },
        transcript_text: "user: order?\nassistant: settle first\n",
      });
      const discId = String(cap.id);
      await call("promote", {
        id: discId,
        section: "decisions",
        line: "never write the record first",
        to: "decision",
      });
      const decisionsDir = join(plans, "decisions");
      const before = existsSync(decisionsDir) ? readdirSync(decisionsDir) : [];
      const spy = vi
        .spyOn(store(), "settlePromotion")
        .mockRejectedValueOnce(new Error("settle failed"));
      try {
        const bad = await post(`/api/items/${discId}/promotions/1`, { verdict: "approved" });
        expect(bad.error).toBeDefined();
      } finally {
        spy.mockRestore();
      }
      const after = existsSync(decisionsDir) ? readdirSync(decisionsDir) : [];
      expect(after).toEqual(before);
      const promo = (
        (store().idx.get(discId)!.meta.promotions as Array<Record<string, unknown>>) ?? []
      ).find((p) => p.n === 1);
      expect(promo?.state).toBe("pending");
      // a retry works
      const ok = (await post(`/api/items/${discId}/promotions/1`, { verdict: "approved" })) as {
        result?: string;
        error?: string;
      };
      expect(ok.error).toBeUndefined();
      expect(ok.result).toMatch(/^decision D-\d+$/);
    });

    it("a failed settle step rolls back the appended lesson line (DE-0236)", async () => {
      const hello = await fetch(`${daemon.url}/agent/hello`, {
        method: "POST",
        body: JSON.stringify({ agent: "promoter3" }),
      });
      token = /^token (\S+)/.exec(await hello.text())![1];
      const cap = await post("/api/discussions", {
        title: "Lesson settle failure chat",
        project: "global",
        domains: ["teamengage"],
        sections: { Guidelines: "- always settle before you write" },
        transcript_text: "user: lesson?\nassistant: rollback\n",
      });
      const discId = String(cap.id);
      await call("promote", {
        id: discId,
        section: "guidelines",
        line: "always settle before you write",
        to: "lesson",
        domain: "teamengage",
      });
      const lessonsFile = join(plans, "lessons", "teamengage.md");
      const before = existsSync(lessonsFile) ? readFileSync(lessonsFile, "utf8") : "";
      const spy = vi
        .spyOn(store(), "settlePromotion")
        .mockRejectedValueOnce(new Error("settle failed"));
      try {
        const bad = await post(`/api/items/${discId}/promotions/1`, { verdict: "approved" });
        expect(bad.error).toBeDefined();
      } finally {
        spy.mockRestore();
      }
      // the stray line is gone and the candidate is still pending
      const mid = existsSync(lessonsFile) ? readFileSync(lessonsFile, "utf8") : "";
      expect(mid).toBe(before);
      const promo = (
        (store().idx.get(discId)!.meta.promotions as Array<Record<string, unknown>>) ?? []
      ).find((p) => p.n === 1);
      expect(promo?.state).toBe("pending");
      // a retry lands exactly one line, not two
      const ok = (await post(`/api/items/${discId}/promotions/1`, { verdict: "approved" })) as {
        error?: string;
      };
      expect(ok.error).toBeUndefined();
      const after = readFileSync(lessonsFile, "utf8");
      expect(after.match(/always settle before you write/g)?.length).toBe(1);
    });
  });
});

describe("overlay import honours ignore globs", () => {
  it("skips root-relative ignored files, imports the rest", async () => {
    const ws = ctx.workspaces.get("tasks")!.ws;
    writeFileSync(join(root, "AGENTS.md"), "# TeamEngage agent protocol\n");
    mkdirSync(join(root, "notes"), { recursive: true });
    writeFileSync(join(root, "notes", "README.md"), "# notes index\n");
    writeFileSync(join(root, "notes", "TASK-01-real.md"), "# TASK-01: real\n");
    ws.config.ignore = ["AGENTS.md", "**/README.md"];
    try {
      const dry = await post("/api/import", { folder: root, apply: false });
      const preview = String(dry.preview);
      expect(preview).toContain("notes/TASK-01-real.md");
      expect(preview).not.toContain("AGENTS.md");
      expect(preview).not.toContain("README.md");
      // ignore is root-relative even when importing a subfolder
      const sub = await post("/api/import", { folder: join(root, "notes"), apply: false });
      expect(String(sub.preview)).not.toContain("README.md");
      expect(sub.count).toBe(1);
    } finally {
      ws.config.ignore = [];
    }
  });
});

describe("delete", () => {
  const human = { kind: "human" as const, session: "human", machine: "test" };
  const post = (path: string, body: unknown = {}) =>
    api(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  it("removes tracking, untags the task file, ignores its path; refusals name the reason", async () => {
    const { ids, files } = await store().createItems(
      [
        { type: "task", title: "Delete me", project: "global", simple: "plain" },
        { type: "task", title: "Depends on it", project: "global", depends_on: ["#0"] },
      ],
      human,
    );
    const [victim, user] = ids;

    // still depended on → refused, nothing touched
    const r1 = await post(`/api/items/${victim}/delete`);
    expect(r1.status).toBeGreaterThanOrEqual(400);
    expect(await r1.text()).toContain(user);
    expect(store().idx.get(victim)).toBeDefined();

    expect((await post(`/api/items/${user}/delete`, { reason: "duplicate" })).status).toBe(200);
    // claimed → refused
    expect((await post(`/api/items/${victim}/approve`)).status).toBe(200);
    expect((await post(`/api/items/${victim}/claim`)).status).toBe(200);
    expect((await post(`/api/items/${victim}/delete`)).status).toBeGreaterThanOrEqual(400);
    expect((await post(`/api/items/${victim}/release`)).status).toBe(200);

    const itemPath = join(plans, store().idx.get(victim)!.path);
    const r = await post(`/api/items/${victim}/delete`, { reason: "mistake" });
    expect(r.status).toBe(200);
    const body = (await r.json()) as { untagged: string[]; ignored: string[] };
    expect(body.untagged).toEqual([files[0]]);

    expect(store().idx.get(victim)).toBeUndefined();
    expect(existsSync(itemPath)).toBe(false);
    // the task file is still there, as plain markdown
    const text = readFileSync(join(root, files[0]), "utf8");
    expect(text.startsWith("# Delete me\n")).toBe(true);
    // ignored in config (memory + file), so the tracker doesn't flag it
    const ws = ctx.workspaces.get("tasks")!.ws;
    expect(ws.config.ignore).toEqual(expect.arrayContaining([files[0]]));
    expect(readFileSync(join(plans, "workspace.yaml"), "utf8")).toContain(files[0]);
    const tracker = new OverlayTracker(store(), { debounceMs: 50 });
    await tracker.rescan();
    expect(tracker.findings().filter((f) => f.path?.includes("delete-me"))).toEqual([]);
    // the event log keeps the record
    const events = readFileSync(join(plans, "events", "test", `${new Date().toISOString().slice(0, 7)}.jsonl`), "utf8");
    expect(events).toMatch(new RegExp(`"item":"${victim}","action":"delete".*Delete me — mistake`));
    ws.config.ignore = [];
  });
});

describe("simple tool", () => {
  it("an agent writes the plain-English version: created, tagged, linked; replaced on a second call", async () => {
    const hello = await fetch(`${daemon.url}/agent/hello`, { method: "POST", body: JSON.stringify({ agent: "writer" }) });
    const token = /^token (\S+)/.exec(await hello.text())![1];
    const call = (path: string, body: unknown) =>
      fetch(`${daemon.url}${path}`, { method: "POST", headers: { [SESSION_HEADER]: token }, body: JSON.stringify(body) }).then(
        async (r) => ({ status: r.status, text: await r.text() }),
      );
    const id = byLegacy("TASK-12-gate").meta.id;
    expect(store().idx.get(id)!.meta.simple_source).toBeUndefined();

    const r = await call(`/agent/simple/${id}`, { text: "The drone waits at a gate until told to go." });
    expect(r.status).toBe(200);
    // TE-0178: the text lands in the task file's ## Simple section — no companion
    expect(r.text.trim()).toBe(`simple ${id} → global/TASK-12-gate.md`);
    const meta = store().idx.get(id)!.meta;
    expect(meta.simple_source).toBeUndefined();
    const file = join(root, "global", "TASK-12-gate.md");
    expect(readFileSync(file, "utf8")).toContain("## Simple\n\nThe drone waits at a gate until told to go.");
    expect(existsSync(join(root, "global", "TASK-12-gate.simple.md"))).toBe(false);

    await call(`/agent/simple/${id}`, { text: "Version two." });
    expect(readFileSync(file, "utf8")).toContain("Version two.");
    expect(readFileSync(file, "utf8")).not.toContain("waits at a gate");
    const b = (await (await api(`/api/items/${id}`)).json()) as { source: { simple: { text: string } } };
    expect(b.source.simple.text).toContain("Version two.");
    expect(store().idx.get(id)!.sections.find((s) => s.heading === "Log")!.body).toMatch(/writer@test#\w+ wrote the simple version/);

    // the tracker sees a linked, tagged companion — nothing to report or merge
    const tracker = new OverlayTracker(store(), { debounceMs: 50 });
    await tracker.rescan();
    expect(tracker.findings().filter((f) => f.path?.includes("TASK-12-gate"))).toEqual([]);
  });
});

describe("notes", () => {
  it("a multi-line note lands in the task file's ## Notes; History gets a short line", async () => {
    const { ids, files } = await store().createItems([{ type: "task", title: "Noted task", project: "global" }], {
      kind: "human",
      session: "human",
      machine: "test",
    });
    const id = ids[0];
    const post = (body: unknown) =>
      api(`/api/items/${id}/note`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

    expect((await post({ text: "first line with `code`\nsecond line\n\n- a list" })).status).toBe(200);
    expect((await post({ text: "another one" })).status).toBe(200);
    expect((await post({ text: "   " })).status).toBeGreaterThanOrEqual(400);

    const file = readFileSync(join(root, files[0]), "utf8");
    const notes = file.slice(file.indexOf("## Notes"));
    expect(notes).toMatch(/## Notes\n\n\*\*\d{4}-\d\d-\d\d \d\d:\d\d · human\*\*\n\nfirst line with `code`\nsecond line\n\n- a list\n\n\*\*.* · human\*\*\n\nanother one\n\n## Thoughts\n$/);
    // everything above Notes is untouched (template body)
    expect(file.startsWith(`---\nte: ${id}\n---\n# Noted task\n`)).toBe(true);
    const log = store().idx.get(id)!.sections.find((s) => s.heading === "Log")!.body;
    expect(log).toMatch(/human added a note: first line with `code`\n.*human added a note: another one/);
  });
});

describe("rescope", () => {
  it("a draft's Touches is replaced and acceptance appended; anything but draft is refused", async () => {
    const { ids, files } = await store().createItems(
      [{ type: "task", title: "Scoped task", project: "global", touches: ["engine: checks.py"], acceptance: ["old check"] }],
      { kind: "human", session: "human", machine: "test" },
    );
    const id = ids[0];
    const post = (body: unknown) =>
      api(`/api/items/${id}/rescope`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    expect(
      (await post({ touches: ["engine: checks.py", "de_comm: src/sv_core.cpp"], add_acceptance: ["new check"], reason: "needs core" })).status,
    ).toBe(200);
    const file = readFileSync(join(root, files[0]), "utf8");
    expect(file).toContain("**Touches:** engine: checks.py; de_comm: src/sv_core.cpp\n");
    expect(file).toMatch(/## Acceptance\n- \[ \] old check\n\n- \[ \] new check\n/);
    expect(store().idx.get(id)!.sections.find((x) => x.heading === "Log")!.body).toMatch(/human rescoped .*: needs core/);
    expect((await api(`/api/items/${id}/approve`, { method: "POST" })).status).toBe(200);
    const late = await post({ touches: ["x: y"], reason: "too late" });
    expect(late.status).toBe(400);
    expect(((await late.json()) as { message: string }).message).toContain("only drafts");
  });

  it("the old verb and edit {add_acceptance} give the same state change (TE-0352)", async () => {
    const { ids, files } = await store().createItems(
      [
        { type: "task", title: "Old verb", project: "global", touches: ["engine: checks.py"], acceptance: ["old check"] },
        { type: "task", title: "Merged form", project: "global", touches: ["engine: checks.py"], acceptance: ["old check"] },
      ],
      { kind: "human", session: "human", machine: "test" },
    );
    const [oldId, newId] = ids;
    const token = await (async () => {
      const r = await fetch(`${daemon.url}/agent/hello`, {
        method: "POST",
        body: JSON.stringify({ agent: "rs-planner", tier: "standard" }),
      });
      return /^token (\S+)/.exec(await r.text())![1];
    })();
    const agent = (path: string, body: unknown) =>
      fetch(`${daemon.url}${path}`, {
        method: "POST",
        headers: { [SESSION_HEADER]: token, "content-type": "application/json" },
        body: JSON.stringify(body),
      }).then(async (r) => ({ status: r.status, text: await r.text() }));

    // the old verb still works — and names the call that replaces it
    const old = await agent(`/agent/rescope/${oldId}`, {
      touches: ["engine: checks.py", "de_comm: src/sv_core.cpp"],
      add_acceptance: ["new check"],
      reason: "needs core",
    });
    expect(old.status).toBe(200);
    expect(old.text).toContain(`rescoped ${oldId}`);
    expect(old.text).toContain("note: 'rescope' is an alias kept for one version");

    // the merged call runs the same ops path — identical file changes
    const merged = await agent(`/agent/edit/${newId}`, {
      touches: ["engine: checks.py", "de_comm: src/sv_core.cpp"],
      add_acceptance: ["new check"],
      reason: "needs core",
    });
    expect(merged.status).toBe(200);
    expect(merged.text).toContain(`rescoped ${newId}`);
    expect(merged.text).not.toContain("is an alias");

    for (const [i, id] of ids.entries()) {
      const file = readFileSync(join(root, files[i]), "utf8");
      expect(file).toContain("**Touches:** engine: checks.py; de_comm: src/sv_core.cpp\n");
      expect(file).toMatch(/## Acceptance\n- \[ \] old check\n\n- \[ \] new check\n/);
      const log = store().idx.get(id)!.sections.find((x) => x.heading === "Log")!.body;
      expect(log).toMatch(/rescoped \(touches → engine: checks\.py; de_comm: src\/sv_core\.cpp, \+1 acceptance\): needs core/);
      expect(store().idx.get(id)!.meta.status).toBe("draft");
    }
  });
});

describe("domains", () => {
  const human = { kind: "human" as const, session: "human", machine: "test" };
  const json = async (path: string, body?: unknown) => {
    const r = await api(path, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: r.status, body: (await r.json()) as never };
  };
  const yaml = () => readFileSync(join(plans, "workspace.yaml"), "utf8");

  it("tagging auto-adds to the vocabulary; filters work for board, next and query", async () => {
    const { ids } = await store().createItems(
      [
        { type: "task", title: "Mavlink restart", project: "global", domains: ["MAVLink", "missions"] },
        { type: "task", title: "Webclient panel", project: "global" },
      ],
      human,
    );
    const [a, b] = ids;
    expect(store().idx.get(a)!.meta.domains).toEqual(["mavlink", "missions"]);
    expect(yaml()).toMatch(/domains:[\s\S]*mavlink: \{\}[\s\S]*missions: \{\}/);

    const r = await json(`/api/items/${b}/domains`, { domains: ["Web Client", "missions"] });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ domains: ["web-client", "missions"], added: ["web-client"] });
    expect(store().idx.get(b)!.sections.find((s) => s.heading === "Log")!.body).toMatch(/domains: \+web-client \+missions/);

    const byDomain = async (d: string) =>
      ((await json(`/api/items?domain=${d}`)).body as Array<{ id: string }>).map((i) => i.id).filter((id) => ids.includes(id));
    expect(await byDomain("missions")).toEqual([a, b]);
    expect(await byDomain("mavlink")).toEqual([a]);

    for (const id of ids) await json(`/api/items/${id}/approve`, {});
    const next = ((await json("/api/next?limit=50&domain=web-client")).body as Array<{ meta: { id: string } }>).map((i) => i.meta.id);
    expect(next).toEqual([b]);

    const list = (await json("/api/domains")).body as Array<{ name: string; count: number; open: number }>;
    expect(list.find((d) => d.name === "missions")).toMatchObject({ count: 2, open: 2 });
  });

  it("describe, rename, merge (keywords unioned), delete — every item follows", async () => {
    expect((await json("/api/domains", { name: "comm", description: "de_comm module", keywords: ["de_comm"] })).status).toBe(200);
    expect(yaml()).toMatch(/comm:\s*\n\s*description: de_comm module\s*\n\s*keywords:/);

    const { ids } = await store().createItems([{ type: "task", title: "Typo tagged", project: "global", domains: ["mavlnk"] }], human);
    // rename onto an existing domain = merge
    const m = await json("/api/domains/mavlnk/rename", { to: "mavlink" });
    expect(m.body).toMatchObject({ merged: true, items: ids });
    expect(store().idx.get(ids[0])!.meta.domains).toEqual(["mavlink"]);
    expect(yaml()).not.toMatch(/mavlnk: \{\}/);
    expect(yaml()).toMatch(/mavlink:[\s\S]*keywords:[\s\S]*mavlnk/); // the old spelling keeps suggesting it

    // plain rename keeps the definition
    const rn = await json("/api/domains/comm/rename", { to: "communication" });
    expect(rn.body).toMatchObject({ merged: false });
    expect(yaml()).toMatch(/communication:\s*\n\s*description: de_comm module/);

    const del = await json("/api/domains/missions/delete", {});
    expect((del.body as { items: string[] }).items.length).toBeGreaterThan(0);
    expect([...store().idx.items.values()].some((i) => i.meta.domains.includes("missions"))).toBe(false);
    expect(yaml()).not.toMatch(/missions:/);
  });

  it("cross_cutting flag: set, case-folded, agent-refused, cleared; a merge keeps it", async () => {
    await json("/api/domains", { name: "security" });
    // the name is case-folded, never refused for case (TE-0761)
    const f = await json("/api/domains/SECURITY/flag", { cross_cutting: true });
    expect(f.status).toBe(200);
    expect(yaml()).toMatch(/cross_cutting: true/);
    let defs = await store().currentDomains();
    expect(defs.security?.cross_cutting).toBe(true);
    const list = (await json("/api/domains")).body as Array<{ name: string; cross_cutting?: boolean }>;
    expect(list.find((d) => d.name === "security")?.cross_cutting).toBe(true);

    // an agent session cannot move the flag — it is the human's lever
    const refused = await api("/api/domains/security/flag", {
      method: "POST",
      headers: { "content-type": "application/json", "x-te-session": "agent-sess" },
      body: JSON.stringify({ cross_cutting: false }),
    });
    expect(refused.status).toBe(403);

    // merge keeps cross_cutting when either side had it — target flagged
    await json("/api/domains", { name: "vuln" });
    await json("/api/domains/vuln/flag", { cross_cutting: true });
    await json("/api/domains", { name: "perf" });
    await json("/api/domains/perf/flag", { cross_cutting: true });
    await json("/api/domains", { name: "speed" });
    expect((await json("/api/domains/security/rename", { to: "vuln" })).body).toMatchObject({ merged: true });
    expect((await json("/api/domains/perf/rename", { to: "speed" })).body).toMatchObject({ merged: true });
    defs = await store().currentDomains();
    expect(defs.vuln?.cross_cutting).toBe(true);
    expect(defs.speed?.cross_cutting).toBe(true);
    expect(yaml()).not.toMatch(/\bsecurity:|\bperf:/);

    // --no-cross-cutting removes the key, not just sets false
    await json("/api/domains/speed/flag", { cross_cutting: false });
    defs = await store().currentDomains();
    expect(defs.speed?.cross_cutting).toBeUndefined();
    expect(yaml()).not.toMatch(/speed:[^\n]*cross_cutting/);
  });

  it("suggestions come from keywords; apply only adds", async () => {
    await json("/api/domains", { name: "gate", keywords: ["wait gate"] });
    const s = (await json("/api/domains/suggest")).body as Array<{ id: string; add: string[] }>;
    const t12 = byLegacy("TASK-12-gate").meta.id;
    expect(s.find((x) => x.id === t12)?.add).toContain("gate");
    const ap = await json("/api/domains/suggest/apply", { ids: [t12] });
    expect(ap.body).toMatchObject({ items: 1 });
    expect(store().idx.get(t12)!.meta.domains).toContain("gate");
    expect(((await json("/api/domains/suggest")).body as Array<{ id: string }>).some((x) => x.id === t12)).toBe(false);
  });
});

describe("agent edit / flag_drop / human deps in overlay mode", () => {
  const human = { kind: "human" as const, session: "human", machine: "test" };
  const agent = async (path: string, body: unknown, token: string) => {
    const r = await fetch(`${daemon.url}${path}`, {
      method: "POST",
      headers: { [SESSION_HEADER]: token },
      body: JSON.stringify(body),
    });
    return { status: r.status, text: await r.text() };
  };
  const hello = async (name: string, tier?: string) => {
    const r = await fetch(`${daemon.url}/agent/hello`, {
      method: "POST",
      body: JSON.stringify({ agent: name, ...(tier ? { tier } : {}) }),
    });
    return /^token (\S+)/.exec(await r.text())![1];
  };
  const post = (path: string, body: unknown = {}) =>
    api(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  it("edit rewrites the draft's task file + meta; flag/drop and deps flow end to end", async () => {
    const { ids, files } = await store().createItems(
      [
        { type: "epic", title: "Edit epic", project: "global" },
        { type: "task", title: "Edit base", project: "global" },
        { type: "task", title: "Edit me", project: "global", touches: ["a: b"], acceptance: ["old"] },
        { type: "task", title: "Flag me", project: "global" },
      ],
      human,
    );
    const [epic, base, id, flagId] = ids;
    const file = () => readFileSync(join(root, files[2]), "utf8");
    const token = await hello("editor", "standard");
    const lite = await hello("lite", "light");

    // light tier can't edit
    expect((await agent(`/agent/edit/${id}`, { reason: "r", title: "nope" }, lite)).status).toBe(403);

    const r = await agent(
      `/agent/edit/${id}`,
      {
        reason: "rewrite the plan",
        title: "Edited title",
        summary: "Rewritten summary.",
        acceptance: ["new check 1", "new check 2"],
        touches: ["de_comm: src/x.cpp"],
        depends_on: [base],
        parent: epic,
        tier: "heavy",
        domains: ["core"],
        sections: { Approach: "Sideways." },
      },
      token,
    );
    expect(r.status).toBe(200);
    const text = file();
    expect(text).toContain("# Edited title\n");
    expect(text).toContain(`**Depends on:** ${base}`);
    expect(text).toContain(`**Parent:** ${epic}`);
    expect(text).toContain("**Touches:** de_comm: src/x.cpp");
    expect(text).toMatch(/## Summary\n\nRewritten summary\./);
    expect(text).toMatch(/## Acceptance\n\n- \[ \] new check 1\n- \[ \] new check 2/);
    expect(text).not.toContain("- [ ] old");
    expect(text).toContain("## Approach\n\nSideways.");
    const meta = store().idx.get(id)!.meta;
    expect(meta).toMatchObject({
      status: "draft",
      title: "Edited title",
      depends_on: [base],
      parent: epic,
      tier: "heavy",
      domains: ["core"],
    });

    // clears: parent "", tier "any", depends_on []
    expect(
      (
        await agent(`/agent/edit/${id}`, { reason: "unblock it", parent: "", tier: "any", depends_on: [] }, token)
      ).status,
    ).toBe(200);
    const after = store().idx.get(id)!.meta;
    expect(after.parent).toBeUndefined();
    expect(after.tier).toBeUndefined();
    expect(after.depends_on).toEqual([]);
    const clearedText = file();
    expect(clearedText).toContain("**Depends on:** nothing");
    expect(clearedText).not.toContain("**Parent:**");

    // a non-draft can't be edited — the human's to_draft is the go-ahead
    expect((await post(`/api/items/${id}/approve`)).status).toBe(200);
    const late = await agent(`/agent/edit/${id}`, { reason: "late", title: "no" }, token);
    expect(late.status).toBe(409);
    expect(late.text).toContain("only drafts");

    // flag_drop: any tier, any non-terminal status — inbox → keep / drop
    expect((await agent(`/agent/flag_drop/${flagId}`, { reason: "stale" }, lite)).status).toBe(200);
    const inbox = (await (await api("/api/inbox")).json()) as { drop_flags: Array<{ id: string; reason?: string }> };
    expect(inbox.drop_flags).toContainEqual(expect.objectContaining({ id: flagId, reason: "stale" }));
    expect((await post(`/api/items/${flagId}/unflag`)).status).toBe(200);
    expect(store().idx.get(flagId)!.meta.drop_request).toBeUndefined();
    expect((await agent(`/agent/flag_drop/${flagId}`, { reason: "really stale" }, lite)).status).toBe(200);
    expect((await post(`/api/items/${flagId}/drop`, { reason: "really stale" })).status).toBe(200);
    expect(store().idx.get(flagId)!.meta).toMatchObject({ status: "dropped" });
    expect(store().idx.get(flagId)!.meta.drop_request).toBeUndefined();

    // human deps: meta + the **Depends on:** line stay in sync; reparent syncs **Parent:**
    expect((await post(`/api/items/${base}/deps`, { depends_on: [id] })).status).toBe(200);
    expect(readFileSync(join(root, files[1]), "utf8")).toContain(`**Depends on:** ${id}`);
    expect((await post(`/api/items/${id}/reparent`, { parent: epic })).status).toBe(200);
    expect(file()).toContain(`**Parent:** ${epic}`);
  });

  it("te feature sets the plan→feature edge; the task file's **Feature:** line stays in sync", async () => {
    const { ids, files } = await store().createItems(
      [
        { type: "feature", title: "Named feature", project: "global" },
        { type: "epic", title: "Feature plan", project: "global" },
      ],
      human,
    );
    const [feat, epic] = ids;
    const epicFile = () => readFileSync(join(root, files[1]), "utf8");

    // the human's edge: meta + the **Feature:** line, and the feature lists the plan
    expect((await post(`/api/items/${epic}/feature`, { feature: feat })).status).toBe(200);
    expect(store().idx.get(epic)!.meta.feature).toBe(feat);
    expect(epicFile()).toContain(`**Feature:** ${feat}`);
    expect(store().idx.get(feat)!.feature_plans).toEqual([epic]);

    expect((await post(`/api/items/${epic}/feature`, { feature: null })).status).toBe(200);
    expect(store().idx.get(epic)!.meta.feature).toBeUndefined();
    expect(epicFile()).not.toContain("**Feature:**");

    // a draft epic names and clears it through planner edit too
    const token = await hello("plnr-feat", "standard");
    expect((await agent(`/agent/edit/${epic}`, { reason: "name it", feature: feat }, token)).status).toBe(200);
    expect(store().idx.get(epic)!.meta.feature).toBe(feat);
    expect(epicFile()).toContain(`**Feature:** ${feat}`);
    expect((await agent(`/agent/edit/${epic}`, { reason: "clear it", feature: "" }, token)).status).toBe(200);
    expect(store().idx.get(epic)!.meta.feature).toBeUndefined();
    expect(epicFile()).not.toContain("**Feature:**");
  });
});

describe("nothing TeamEngage writes is left untracked (commit: false)", () => {
  it("propose stages the new task files and their tracking files; nothing is committed", async () => {
    const head = git("rev-parse", "HEAD");
    const { ids, files } = await store().createItems(
      [{ type: "task", title: "Staged by propose", project: "global", simple: "plain words" }],
      { kind: "human", session: "human", machine: "test" },
    );
    const status = git("status", "--porcelain", "--untracked-files=all");
    const line = (p: string) => status.split("\n").find((l) => l.endsWith(p)) ?? "";
    expect(line(files[0])).toMatch(/^A /);
    // TE-0178: no .simple.md companion — the Simple section lives in the task file
    expect(existsSync(join(root, files[0].replace(/\.md$/, ".simple.md")))).toBe(false);
    const itemRel = `.teamengage/${store().idx.get(ids[0])!.path}`;
    expect(line(itemRel)).toMatch(/^A /);
    expect(git("rev-parse", "HEAD")).toBe(head); // staged, not committed
  });
});

describe("attach in overlay mode", () => {
  it("the line goes to the task file's ## Artifacts, the file is copied and staged", async () => {
    const t13 = byLegacy("TASK-13-rerun");
    const id = t13.meta.id;
    writeFileSync(join(root, "global", "mock.png"), Buffer.from([7, 7]));
    const r = await post(`/api/items/${id}/attach`, { path: "global/mock.png", caption: "mockup" });
    expect(r.path).toBe(`global/${id.toLowerCase()}-mock.png`);
    const dest = join(root, ".artifacts", "global", `${id.toLowerCase()}-mock.png`);
    expect(existsSync(dest)).toBe(true);
    const task = readFileSync(join(root, t13.meta.source!), "utf8");
    expect(task).toContain("## Artifacts");
    expect(task).toContain(`- global/${id.toLowerCase()}-mock.png — mockup`);
    // the item file logs it but holds no artifact line (task file is the content)
    const itemText = readFileSync(join(plans, t13.path), "utf8");
    expect(itemText).not.toContain("- global/");
    expect(itemText).toContain("attached .artifacts/global/");
    // task file and artifact are staged, not committed (commit: false)
    const status = git("status", "--porcelain", "--untracked-files=all");
    expect(status.split("\n").find((l) => l.endsWith(t13.meta.source!))).toMatch(/^[AM]/);
    expect(status.split("\n").find((l) => l.endsWith(`-mock.png`))).toMatch(/^A /);

    // the list is cached per task file and follows a hand edit of ## Artifacts
    const list = async () =>
      ((await (await api(`/api/items/${id}/artifacts`)).json()) as Array<{ path: string }>).map((a) => a.path);
    expect(await list()).toEqual([`global/${id.toLowerCase()}-mock.png`]);
    const src = join(root, t13.meta.source!);
    writeFileSync(src, readFileSync(src, "utf8").replace("— mockup", "— mockup\n- global/hand.png — by hand"));
    expect(await list()).toEqual([`global/${id.toLowerCase()}-mock.png`, "global/hand.png"]);
    writeFileSync(src, readFileSync(src, "utf8").replace("\n- global/hand.png — by hand", ""));
    expect(await list()).toEqual([`global/${id.toLowerCase()}-mock.png`]);

    // detach removes the line, keeps the file
    await post(`/api/items/${id}/detach`, { path: `global/${id.toLowerCase()}-mock.png` });
    expect(readFileSync(join(root, t13.meta.source!), "utf8")).not.toContain(`- global/${id.toLowerCase()}-mock.png`);
    expect(existsSync(dest)).toBe(true);
  });
});

describe("propose/edit refuse a bad ## Checks entry (TE-0342)", () => {
  const human = { kind: "human" as const, session: "human", machine: "test" };
  const agent = async (path: string, body: unknown, token: string) => {
    const r = await fetch(`${daemon.url}${path}`, {
      method: "POST",
      headers: { [SESSION_HEADER]: token },
      body: JSON.stringify(body),
    });
    return { status: r.status, text: await r.text() };
  };
  const hello = async (name: string, tier?: string) => {
    const r = await fetch(`${daemon.url}/agent/hello`, {
      method: "POST",
      body: JSON.stringify({ agent: name, ...(tier ? { tier } : {}) }),
    });
    return /^token (\S+)/.exec(await r.text())![1];
  };
  const base = { type: "task", project: "global", domains: ["meta"], touches: ["engine: src/**"] };

  it("propose refuses each of the four check faults; a repo fault lists the permitted repos", async () => {
    const token = await hello("check-planner", "standard");
    const before = store().idx.items.size;
    const cases: Array<[string, unknown[], string]> = [
      ["outside", [{ name: "c", repo: "other", run: "true" }], "names repo 'other' outside Touches"],
      [
        "duplicate",
        [
          { name: "a", repo: "engine", run: "true" },
          { name: "a", repo: "engine", run: "true" },
        ],
        "duplicate check name 'a'",
      ],
      ["no run", [{ name: "c", repo: "engine" }], "check 'c' has no run"],
      ["no repo", [{ name: "c", run: "true" }], "check 'c' has no repo"],
    ];
    for (const [label, checks, fault] of cases) {
      const r = await agent("/agent/propose", { items: [{ ...base, title: `bad checks ${label}`, checks }] }, token);
      expect(r.status, label).toBe(400);
      expect(r.text, label).toContain("ERROR VALIDATION");
      expect(r.text, label).toContain(fault);
    }
    // the repo fault names the repos the touches allow
    const r = await agent(
      "/agent/propose",
      { items: [{ ...base, title: "bad checks repo", checks: [{ name: "c", repo: "other", run: "true" }] }] },
      token,
    );
    expect(r.text).toContain("engine");
    // nothing was created
    expect(store().idx.items.size).toBe(before);
  });

  it("propose with correct checks is unchanged — the file gets ## Checks", async () => {
    const token = await hello("check-planner-2", "standard");
    const r = await agent(
      "/agent/propose",
      {
        items: [
          {
            ...base,
            title: "good checks",
            checks: [{ name: "unit", repo: "engine", run: "npm test", timeout: 60 }],
          },
        ],
      },
      token,
    );
    expect(r.status).toBe(200);
    expect(r.text).toContain("proposed");
    const id = /proposed (\S+)/.exec(r.text)![1];
    const it = store().idx.get(id)!;
    const text = readFileSync(join(root, it.meta.source!), "utf8");
    expect(text).toContain("## Checks");
    expect(text).toContain("- name: unit");
  });

  it("edit refuses the same faults on a draft and accepts the fix", async () => {
    const { ids } = await store().createItems(
      [{ type: "task", title: "Editable checks", project: "global", touches: ["engine: src/**"], domains: ["meta"] }],
      human,
    );
    const [id] = ids;
    const token = await hello("check-editor", "standard");

    // a repo outside Touches — the error names the check, the fault and the permitted repo
    const bad = await agent(
      `/agent/edit/${id}`,
      { reason: "add checks", checks: [{ name: "c", repo: "other", run: "true" }] },
      token,
    );
    expect(bad.status).toBe(400);
    expect(bad.text).toContain("names repo 'other' outside Touches");
    expect(bad.text).toContain("engine");

    // the other faults refuse the same way
    const noRun = await agent(
      `/agent/edit/${id}`,
      { reason: "add checks", checks: [{ name: "c", repo: "engine" }] },
      token,
    );
    expect(noRun.status).toBe(400);
    expect(noRun.text).toContain("check 'c' has no run");

    // a good set lands
    const good = await agent(
      `/agent/edit/${id}`,
      { reason: "add checks", checks: [{ name: "unit", repo: "engine", run: "npm test" }] },
      token,
    );
    expect(good.status).toBe(200);

    // a touches change that would strand the check's repo refuses too
    const stranded = await agent(`/agent/edit/${id}`, { reason: "rescope", touches: ["de_comm: src/**"] }, token);
    expect(stranded.status).toBe(400);
    expect(stranded.text).toContain("outside Touches");

    // clearing the checks is always allowed
    const cleared = await agent(`/agent/edit/${id}`, { reason: "drop checks", checks: [] }, token);
    expect(cleared.status).toBe(200);
  });
});

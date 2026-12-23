import { describe, it, expect, beforeAll, afterAll } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { EventBus } from "../src/daemon/api/events.js";
import { registerApiRoutes } from "../src/daemon/api/api.js";
import { scanCtx, itemLinkFindings } from "../src/core/validate/validate.js";
import { FakeClock } from "../src/core/clock/clock.js";
import type { DaemonCtx } from "../src/daemon/server/context.js";

/**
 * TE-0704 — the human's mirror: `POST /api/mirror {ref:"ws:ID"}` writes a
 * local draft item carrying `mirror_of` so a dependency may name it (deps
 * must be local, TE-0703). Agent sessions are refused; the ref's case
 * converts; the mirror project (source name/prefix, `mirror_of` marker in
 * workspace.yaml) is created on first use and reused; a rerun is
 * idempotent. The mirror_source_done finding fires once the source is
 * terminal.
 */

let home: string;
let localPlans: string;
let store: PlansStore;
let app: FastifyInstance;

function item(plans: string, id: string, status = "draft", extra = "") {
  const prefix = id.split("-")[0];
  mkdirSync(join(plans, "items", prefix), { recursive: true });
  writeFileSync(
    join(plans, "items", prefix, `${id}.md`),
    `---\nid: ${id}\ntype: task\ntitle: ${id}\nstatus: ${status}\nversion: 1\n${extra}---\n\n## Summary\n${id}\n`,
  );
}

function gitInit(dir: string) {
  execFileSync("git", ["init", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "t"], { cwd: dir });
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir });
}

const post = (payload: unknown, headers: Record<string, string> = {}) =>
  app.inject({ method: "POST", url: "/api/mirror", payload: payload as Record<string, unknown>, headers });

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-mirror-"));
  const localRoot = join(home, "local");
  localPlans = join(localRoot, ".teamengage");
  mkdirSync(localPlans, { recursive: true });
  writeFileSync(join(localPlans, "workspace.yaml"), "name: localws\nprefix: LC\nresources: {}\n");
  item(localPlans, "LC-0001", "ready");
  gitInit(localPlans);

  // the source workspace — registered on this machine, not loaded into
  // ctx.workspaces: the route resolves it through the registry
  const srcRoot = join(home, "src");
  const srcPlans = join(srcRoot, ".teamengage");
  mkdirSync(srcPlans, { recursive: true });
  writeFileSync(
    join(srcPlans, "workspace.yaml"),
    "name: srcws\nprefix: SR\nresources: {}\nprojects:\n  alpha: { prefix: AL }\n",
  );
  item(srcPlans, "SR-0001", "done", "domains: [backend]\n");
  item(srcPlans, "SR-0002", "ready");
  item(srcPlans, "AL-0001", "draft", "project: alpha\n");
  gitInit(srcPlans);

  mkdirSync(join(home, ".teamengage"), { recursive: true });
  writeFileSync(
    join(home, ".teamengage", "workspaces.yaml"),
    `workspaces:\n  localws: { root: ${localRoot} }\n  srcws: { root: ${srcRoot} }\n`,
  );

  const ws = resolveWorkspace(localRoot, { home });
  const clock = new FakeClock();
  store = new PlansStore(ws, "test", clock);
  await store.init();
  const ctx: DaemonCtx = {
    home,
    machine: "test",
    workspaces: new Map([["localws", { ws, store }]]),
    sessions: new SessionRegistry("test", undefined, clock),
    bus: new EventBus(),
  };
  app = Fastify();
  registerApiRoutes(app, ctx);
  await app.ready();
});

afterAll(async () => {
  await app.close();
  rmSync(home, { recursive: true, force: true });
});

describe("POST /api/mirror (TE-0704)", () => {
  it("refuses an agent session — mirror is human-only", async () => {
    const res = await post({ ref: "srcws:SR-0002" }, { "x-te-session": "agent-token" });
    expect(res.statusCode).toBe(403);
    // TE-0880: the command for the human names the workspace
    expect(res.json().message).toContain("te mirror <ws:ID>");
    expect(res.json().message).toContain("--ws localws");
  });

  it("refuses a ref without a workspace part", async () => {
    const res = await post({ ref: "LC-0001" });
    expect(res.statusCode).toBe(400);
    expect(res.json().message).toMatch(/ws:ID/);
  });

  it("404 on an unregistered workspace and on a missing source item", async () => {
    const res = await post({ ref: "nowhere:SR-0001" });
    expect(res.statusCode).toBe(404);
    const res2 = await post({ ref: "srcws:SR-9999" });
    expect(res2.statusCode).toBe(404);
  });

  it("creates a local draft mirror with mirror_of, in a source-named project", async () => {
    const res = await post({ ref: "srcws:SR-0002" });
    expect(res.statusCode).toBe(200);
    const r = res.json() as { id: string; project: string; created: boolean };
    expect(r.created).toBe(true);
    expect(r.project).toBe("srcws");
    // SR is minted by the registered source — the mirror project suffixes
    expect(r.id).toMatch(/^SRW2-\d{4}$/);
    const meta = store.idx.items.get(r.id)!.meta;
    expect(meta.mirror_of).toBe("srcws:SR-0002");
    expect(meta.title).toBe("SR-0002");
    expect(meta.status).toBe("draft");
    expect(meta.project).toBe("srcws");
    // the mirror project is marked in workspace.yaml
    expect(store.ws.config.projects.srcws.mirror_of).toBe("srcws:srcws");
    const fileText = readFileSync(join(localPlans, "items", "SRW2", `${r.id}.md`), "utf8");
    expect(fileText).toContain("mirror_of: srcws:SR-0002");
  });

  it("is idempotent — a rerun names the existing mirror", async () => {
    const res = await post({ ref: "srcws:SR-0002" });
    expect(res.statusCode).toBe(200);
    const r = res.json() as { id: string; created: boolean };
    expect(r.created).toBe(false);
    expect(r.id).toBe("SRW2-0001");
    expect([...store.idx.items.values()].filter((i) => i.meta.mirror_of === "srcws:SR-0002")).toHaveLength(1);
  });

  it("converts ref case — SRCWS:al-0001 mirrors srcws:AL-0001", async () => {
    const res = await post({ ref: "SRCWS:al-0001" });
    expect(res.statusCode).toBe(200);
    const r = res.json() as { id: string; project: string; created: boolean };
    expect(r.created).toBe(true);
    expect(r.project).toBe("alpha");
    expect(r.id).toMatch(/^ALW2-\d{4}$/);
    const meta = store.idx.items.get(r.id)!.meta;
    expect(meta.mirror_of).toBe("srcws:AL-0001");
    expect(store.ws.config.projects.alpha.mirror_of).toBe("srcws:alpha");
  });

  it("a mirror item may be named as a dependency", async () => {
    const mirrorId = store.idx.items.get("SRW2-0001")!.meta.id;
    const res = await app.inject({
      method: "POST",
      url: "/api/propose",
      payload: { items: [{ type: "task", title: "waits on the mirrored item", depends_on: [mirrorId], domains: ["test"] }] },
    });
    expect(res.statusCode).toBe(200);
    const r = res.json() as { ids: string[] };
    const created = store.idx.items.get(r.ids[0])!.meta;
    expect(created.depends_on).toEqual([mirrorId]);
  });

  it("mirror_source_done fires when the source is terminal, quiet otherwise", async () => {
    const res = await post({ ref: "srcws:SR-0001" });
    expect(res.statusCode).toBe(200);
    const r = res.json() as { id: string };
    const it = store.idx.items.get(r.id)!;
    expect(it.meta.domains).toContain("backend");
    const done = itemLinkFindings(store.idx, it, scanCtx(store.idx, { mirrorSourceStatus: () => "done" }));
    const found = done.find((f) => f.kind === "mirror_source_done");
    expect(found).toBeTruthy();
    expect(found!.severity).toBe("info");
    const open = itemLinkFindings(store.idx, it, scanCtx(store.idx, { mirrorSourceStatus: () => "in_progress" }));
    expect(open.some((f) => f.kind === "mirror_source_done")).toBe(false);
    // a mirror that is itself terminal reports nothing
    const doneMirror = { ...it, meta: { ...it.meta, status: "done" } };
    const doneOut = itemLinkFindings(store.idx, doneMirror, scanCtx(store.idx, { mirrorSourceStatus: () => "done" }));
    expect(doneOut.some((f) => f.kind === "mirror_source_done")).toBe(false);
    // no resolver → no finding
    const none = itemLinkFindings(store.idx, it, scanCtx(store.idx));
    expect(none.some((f) => f.kind === "mirror_source_done")).toBe(false);
  });
});

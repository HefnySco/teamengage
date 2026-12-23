import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { WorkspaceOps } from "../src/daemon/api/ops.js";
import { Index } from "../src/core/index/index.js";
import { validate } from "../src/core/validate/validate.js";
import { FakeClock } from "../src/core/clock/clock.js";
import { ValidationError } from "../src/core/model/errors.js";
import type { WorkspaceRuntime } from "../src/daemon/server/context.js";

/**
 * TE-0703 — a dependency is ordering, so it may only name an item of this
 * workspace. propose/createItems, the draft edit and setDepends refuse a
 * `ws:ID` depends_on ref and a missing local id; validate reports the
 * stored versions as errors (cross_workspace_dep, dangling_ref). relates,
 * found_by and parent keep cross-workspace refs — reference only.
 */

let home: string;
let plans: string;
let store: PlansStore;
let ops: WorkspaceOps;

function item(id: string, extra = "") {
  const prefix = id.split("-")[0];
  mkdirSync(join(plans, "items", prefix), { recursive: true });
  writeFileSync(
    join(plans, "items", prefix, `${id}.md`),
    `---\nid: ${id}\ntype: task\ntitle: ${id}\nstatus: ready\nversion: 1\n${extra}---\n\n## Summary\n${id}\n`,
  );
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-wsdep-"));
  const root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "claims"), { recursive: true });
  writeFileSync(join(plans, "workspace.yaml"), "name: depws\nprefix: WS\nresources: {}\n");
  item("WS-0001");
  item("WS-0002");
  item("WS-0003");
  // stored faults a hand edit or an older version can leave behind — the
  // workspace must still load, and validate reports them
  item("WS-0009", 'depends_on: ["other_ws:TE-0001"]\n');
  item("WS-0010", 'depends_on: ["WS-9999"]\n');
  item("WS-0011", 'parent: "other_ws:EP-0001"\nrelates: ["other_ws:TE-0001"]\n');
  item("WS-0012", 'parent: "WS-9998"\nrelates: ["WS-9997"]\n');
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
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("depends_on stays inside the workspace (TE-0703)", () => {
  it("propose refuses a ws:ID depends_on with a ValidationError naming this workspace", async () => {
    await expect(
      ops.propose(
        [{ type: "task", title: "waits on another workspace", depends_on: ["other_ws:TE-0001"], domains: ["test"] }],
        "human",
      ),
    ).rejects.toThrow(ValidationError);
    await expect(
      ops.propose(
        [{ type: "task", title: "waits on another workspace", depends_on: ["other_ws:TE-0001"], domains: ["test"] }],
        "human",
      ),
    ).rejects.toThrow(/a dependency must be an item in this workspace \(depws\) — run te mirror other_ws:TE-0001 --ws depws \(human\)/);
  });

  it("propose refuses a qualified app reference — ws:app is not an item ref (TE-0860)", async () => {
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

  it("propose refuses a depends_on id this workspace does not hold", async () => {
    await expect(
      ops.propose(
        [{ type: "task", title: "waits on a missing item", depends_on: ["ZZ-9999"], domains: ["test"] }],
        "human",
      ),
    ).rejects.toThrow(/a dependency must be an item in this workspace \(depws\) — run te mirror ZZ-9999 --ws depws \(human\)/);
  });

  it("propose accepts a #N batch ref and an existing local id", async () => {
    const r = await ops.propose(
      [
        { type: "task", title: "batch base", domains: ["test"] },
        { type: "task", title: "batch child", depends_on: ["#0"], domains: ["test"] },
        { type: "task", title: "on the fixture", depends_on: ["WS-0001"], domains: ["test"] },
      ],
      "human",
    );
    expect(r.ids).toHaveLength(3);
    expect(ops.index.get(r.ids[1])?.meta.depends_on).toEqual([r.ids[0]]);
    expect(ops.index.get(r.ids[2])?.meta.depends_on).toEqual(["WS-0001"]);
  });

  it("setDepends refuses a ws:ID and a missing local id, accepts a local one", async () => {
    await expect(ops.setDepends("WS-0003", ["other_ws:TE-0001"])).rejects.toThrow(
      /a dependency must be an item in this workspace \(depws\) — run te mirror other_ws:TE-0001 --ws depws \(human\)/,
    );
    await expect(ops.setDepends("WS-0003", ["ZZ-9999"])).rejects.toThrow();
    await ops.setDepends("WS-0003", ["WS-0001"]);
    expect(ops.index.get("WS-0003")?.meta.depends_on).toEqual(["WS-0001"]);
  });

  it("editDraft refuses a ws:ID and a missing local id, accepts a local one", async () => {
    const r = await ops.propose([{ type: "task", title: "draft to edit", domains: ["test"] }], "human");
    const id = r.ids[0];
    await expect(
      ops.editDraft(id, "human", { reason: "bad dep", depends_on: ["other_ws:TE-0001"] }),
    ).rejects.toThrow(/a dependency must be an item in this workspace \(depws\)/);
    await expect(
      ops.editDraft(id, "human", { reason: "bad dep", depends_on: ["ZZ-9999"] }),
    ).rejects.toThrow();
    await ops.editDraft(id, "human", { reason: "good dep", depends_on: ["WS-0001"] });
    expect(ops.index.get(id)?.meta.depends_on).toEqual(["WS-0001"]);
  });

  it("relates keeps a cross-workspace ref — reference only, never ordering", async () => {
    const r = await ops.propose(
      [{ type: "task", title: "points at another workspace", relates: ["other_ws:TE-0001"], domains: ["test"] }],
      "human",
    );
    expect(ops.index.get(r.ids[0])?.meta.relates).toEqual(["other_ws:TE-0001"]);
  });
});

describe("te validate — stored faults (TE-0703)", () => {
  it("a workspace whose files already hold such deps still loads", async () => {
    const idx = await Index.load(plans);
    expect(idx.items.has("WS-0009")).toBe(true);
    expect(idx.items.get("WS-0009")?.meta.depends_on).toEqual(["other_ws:TE-0001"]);
  });

  it("a ws:ID depends_on reports cross_workspace_dep, severity error", async () => {
    const hit = validate(store.idx).find((f) => f.kind === "cross_workspace_dep" && f.item === "WS-0009");
    expect(hit).toBeDefined();
    expect(hit?.severity).toBe("error");
  });

  it("a missing local depends_on reports dangling_ref, severity error", async () => {
    const hit = validate(store.idx).find((f) => f.kind === "dangling_ref" && f.item === "WS-0010");
    expect(hit).toBeDefined();
    expect(hit?.severity).toBe("error");
  });

  it("cross-workspace parent/relates report nothing; a missing one stays a warning", async () => {
    const findings = validate(store.idx);
    expect(findings.some((f) => f.item === "WS-0011" && (f.kind === "cross_workspace_dep" || f.kind === "dangling_ref"))).toBe(
      false,
    );
    // depends_on is the only field whose missing ref became an error —
    // parent and relates keep the warning
    const missing = findings.filter((f) => f.kind === "dangling_ref" && f.item === "WS-0012");
    expect(missing).toHaveLength(2);
    expect(missing.every((f) => f.severity === "warning")).toBe(true);
  });
});

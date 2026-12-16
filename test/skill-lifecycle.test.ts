import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { WorkspaceOps } from "../src/daemon/api/ops.js";
import { FakeClock } from "../src/core/clock/clock.js";
import type { Actor } from "../src/core/state/machine.js";
import type { WorkspaceRuntime } from "../src/daemon/server/context.js";

/**
 * TE-0817: a workspace skill's whole persisted lifecycle is the
 * frontmatter `status:` line of its SKILL.md — draft (never applied),
 * hold (out of use), done (active). The human moves it with the same
 * complete/hold/to_draft actions tasks use; an agent is refused; every
 * other byte of the document stays exactly as written; a done skill is
 * a standing state — never archived, never finished work.
 */

const T0 = "2026-12-01T00:00:00Z";
const AGENT: Actor = { kind: "agent", session: "devin@test#aaaa", machine: "test" };

let home: string;
let root: string;
let plans: string;
let clock: FakeClock;
let store: PlansStore;
let ops: WorkspaceOps;

const ALPHA = () => join(root, "skills", "alpha", "SKILL.md");
const BETA = () => join(root, "skills", "beta", "SKILL.md");
const GAMMA = () => join(root, "skills", "gamma", "SKILL.md");

// alpha carries the works — a comment, a list and a folded scalar — so a
// lifecycle write that touches anything but the status line shows here
const ALPHA_DOC = `---
name: alpha
description: >
  the alpha skill
  folded over two lines
# a comment the parser must keep
tags: [one, two]
triggers:
  - ssh
  - pi
---
# alpha

Body text.
`;

const skillDoc = (name: string, statusLine: string) =>
  `---\nname: ${name}\ndescription: the ${name} skill\n${statusLine}---\n# ${name}\n\nBody text.\n`;

const version = (id: string) => store.idx.get(id)!.meta.version as number;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-skill-life-"));
  root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "claims"), { recursive: true });
  mkdirSync(join(plans, "decisions"), { recursive: true });
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: WS\nmode: overlay\ncommit: false\nauto_archive_after: 1h\npacks: [teamengage]\n",
  );
  // a plain task the last test completes — proves the archive sweep and
  // the digest still count ordinary finished work
  writeFileSync(
    join(plans, "items", "WS", "WS-0001.md"),
    "---\nid: WS-0001\ntype: task\ntitle: WS-0001\nstatus: in_progress\nversion: 1\n---\n\n## Summary\nx\n",
  );
  mkdirSync(join(root, "skills", "alpha"), { recursive: true });
  mkdirSync(join(root, "skills", "beta"), { recursive: true });
  mkdirSync(join(root, "skills", "gamma"), { recursive: true });
  writeFileSync(ALPHA(), ALPHA_DOC);
  writeFileSync(BETA(), skillDoc("beta", "status: DONE\n")); // any letter case converts
  writeFileSync(GAMMA(), skillDoc("gamma", "status: Hold\n"));

  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });

  clock = new FakeClock(T0);
  const ws = resolveWorkspace(root, { home });
  store = new PlansStore(ws, "test", clock);
  await store.init();
  const wsr: WorkspaceRuntime = { ws, store };
  const sessions = new SessionRegistry("test", undefined, clock);
  ops = new WorkspaceOps(wsr, sessions, undefined, home, clock);
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("skill lifecycle states (TE-0817)", () => {
  it("a SKILL.md without a status line indexes as draft; case converts", () => {
    expect(store.idx.get("alpha")?.meta.status).toBe("draft");
    expect(store.idx.get("beta")?.meta.status).toBe("done");
    expect(store.idx.get("gamma")?.meta.status).toBe("hold");
  });

  it("the query for type skill returns every state — done included", () => {
    const rows = ops.query({ type: "skill" });
    expect(rows.map((i) => i.meta.id).sort()).toEqual(["alpha", "beta", "gamma"]);
  });

  it("the human activates a draft skill — only the status line is added", async () => {
    await ops.complete("alpha", "first used");
    expect(store.idx.get("alpha")?.meta.status).toBe("done");
    // the document gained exactly one line — `status: done` at the end of
    // the frontmatter — every other byte is the hand-written original
    const expected = ALPHA_DOC.replace("triggers:\n  - ssh\n  - pi\n---", "triggers:\n  - ssh\n  - pi\nstatus: done\n---");
    expect(readFileSync(ALPHA(), "utf8")).toBe(expected);
  });

  it("hold from done and to_draft back — still one line each", async () => {
    await ops.hold("alpha", "out of season");
    expect(readFileSync(ALPHA(), "utf8")).toBe(
      ALPHA_DOC.replace("triggers:\n  - ssh\n  - pi\n---", "triggers:\n  - ssh\n  - pi\nstatus: hold\n---"),
    );
    await ops.toDraft("alpha", "rework");
    expect(readFileSync(ALPHA(), "utf8")).toBe(
      ALPHA_DOC.replace("triggers:\n  - ssh\n  - pi\n---", "triggers:\n  - ssh\n  - pi\nstatus: draft\n---"),
    );
    expect(store.idx.get("alpha")?.meta.status).toBe("draft");
  });

  it("an existing status line changes in place — DONE normalizes to hold", async () => {
    const before = readFileSync(BETA(), "utf8");
    await ops.hold("beta");
    const after = readFileSync(BETA(), "utf8");
    expect(after).toBe(before.replace("status: DONE", "status: hold"));
    expect(store.idx.get("beta")?.meta.status).toBe("hold");
  });

  it("an agent session cannot move a skill at all", async () => {
    await expect(
      store.perform("gamma", version("gamma"), AGENT, { type: "complete" }),
    ).rejects.toThrow();
    await expect(
      store.perform("gamma", version("gamma"), AGENT, { type: "hold", reason: "x" }),
    ).rejects.toThrow();
    await expect(
      store.perform("gamma", version("gamma"), AGENT, { type: "to_draft" }),
    ).rejects.toThrow();
    expect(store.idx.get("gamma")?.meta.status).toBe("hold");
    expect(readFileSync(GAMMA(), "utf8")).toContain("status: Hold");
  });

  it("no action moves a skill to ready — unhold refuses", async () => {
    await expect(ops.unhold("gamma")).rejects.toThrow();
    await expect(ops.unhold("alpha")).rejects.toThrow();
  });

  it("archive refuses — a skill's file persists only its status line", async () => {
    await expect(ops.archive("beta", "file it away")).rejects.toThrow();
    expect(store.idx.get("beta")?.meta.archived).toBeUndefined();
  });

  it("a done skill is a standing state — never auto-archived, never finished work", async () => {
    // alpha and the task land done; the clock passes auto_archive_after —
    // the task is due, the done skill is not
    await ops.complete("alpha");
    await ops.complete("WS-0001");
    clock.advance(2 * 60 * 60 * 1000);
    expect(ops.autoArchiveDue()).toContain("WS-0001");
    expect(ops.autoArchiveDue()).not.toContain("alpha");
    expect(ops.autoArchiveDue()).not.toContain("beta");

    const d = await ops.digest("2020-01-01T00:00:00Z");
    const finishedIds = (d.finished ?? []).flatMap((g) => g.items.map((l) => l.id));
    expect(finishedIds).toContain("WS-0001");
    expect(finishedIds).not.toContain("alpha");
    expect(finishedIds).not.toContain("beta");
    expect(finishedIds).not.toContain("gamma");
  });
});

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { startDaemon, type DaemonHandle } from "../src/daemon/server/server.js";
import type { DaemonCtx } from "../src/daemon/server/context.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { EventBus, registerEventRoutes } from "../src/daemon/api/events.js";
import { registerApiRoutes } from "../src/daemon/api/api.js";
import type { Finding } from "../src/core/validate/validate.js";

/**
 * TE-0780: the inbox counts only warning and error findings — info notes
 * stay on /api/findings, which the findings feed still lists in full.
 * /api/inbox finding_counts and /api/inbox/counts share one filtered list
 * so the badge never drifts from the count (TE-0551).
 */

let home: string;
let daemon: DaemonHandle;
let api: (path: string) => Promise<Response>;

function item(id: string, status: string, extra = "") {
  const prefix = id.split("-")[0];
  mkdirSync(join(home, "ws", ".teamengage", "items", prefix), { recursive: true });
  writeFileSync(
    join(home, "ws", ".teamengage", "items", prefix, `${id}.md`),
    `---\nid: ${id}\ntype: task\ntitle: ${id}\nstatus: ${status}\nversion: 1\n${extra}---\n\n## Summary\n${id}\n`,
  );
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-inbox-findings-"));
  const root = join(home, "ws");
  const plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: WS\nresources:\n  self: { kind: git, path: ., worktree: false }\n",
  );
  // one clean item, one info finding (a draft with no ## Simple), one
  // warning (relates a missing local id), one error (depends on one)
  item("WS-0001", "ready");
  item("WS-0002", "draft");
  item("WS-0003", "ready", 'relates: ["WS-9998"]\n');
  item("WS-0004", "ready", 'depends_on: ["WS-9999"]\n');
  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });

  const ws = resolveWorkspace(root, { home });
  const store = new PlansStore(ws, "test");
  await store.init();
  const ctx: DaemonCtx = {
    home,
    machine: "test",
    workspaces: new Map([["ws", { ws, store }]]),
    sessions: new SessionRegistry("test"),
    bus: new EventBus(),
  };
  store.onEvent = (ev) => ctx.bus.publish(ev);
  daemon = await startDaemon({
    home,
    register: (app) => {
      registerApiRoutes(app, ctx);
      registerEventRoutes(app, ctx.bus);
    },
  });
  api = (path) =>
    fetch(`${daemon.url}${path}`, {
      headers: { authorization: `Bearer ${daemon.token}` },
    });
});

afterAll(async () => {
  await daemon.close();
  rmSync(home, { recursive: true, force: true });
});

describe("inbox counts warning and error findings only (TE-0780)", () => {
  it("the fixture really holds info, warning and error findings", async () => {
    const all = (await (await api("/api/findings")).json()) as Finding[];
    const severities = new Set(all.map((f) => f.severity));
    expect(severities.has("info")).toBe(true);
    expect(severities.has("warning")).toBe(true);
    expect(severities.has("error")).toBe(true);
    expect(all.some((f) => f.kind === "simple_missing" && f.severity === "info")).toBe(true);
  });

  it("/api/inbox finding_counts drops info and keeps by_kind/by_severity in step", async () => {
    const all = (await (await api("/api/findings")).json()) as Finding[];
    const actionable = all.filter((f) => f.severity === "warning" || f.severity === "error");

    const inbox = (await (await api("/api/inbox")).json()) as {
      finding_counts: { total: number; by_kind: Record<string, number>; by_severity: Record<string, number> };
    };
    expect(inbox.finding_counts.total).toBe(actionable.length);
    expect(inbox.finding_counts.total).toBeGreaterThan(0);
    expect(Object.values(inbox.finding_counts.by_kind).reduce((a, b) => a + b, 0)).toBe(
      inbox.finding_counts.total,
    );
    expect(Object.values(inbox.finding_counts.by_severity).reduce((a, b) => a + b, 0)).toBe(
      inbox.finding_counts.total,
    );
    expect(inbox.finding_counts.by_severity.info ?? 0).toBe(0);
    // no kind that only ever fires at info severity leaks into the count
    const infoOnly = new Set(
      all.filter((f) => f.severity === "info").map((f) => f.kind),
    );
    for (const kind of Object.keys(inbox.finding_counts.by_kind)) {
      if (infoOnly.has(kind)) {
        expect(
          actionable.some((f) => f.kind === kind),
          `kind ${kind} appears at warning/error too`,
        ).toBe(true);
      }
    }
  });

  it("/api/inbox/counts reports the same findings number as the inbox", async () => {
    const inbox = (await (await api("/api/inbox")).json()) as {
      finding_counts: { total: number };
    };
    const counts = (await (await api("/api/inbox/counts")).json()) as Record<string, number>;
    expect(counts.findings).toBe(inbox.finding_counts.total);
  });

  it("/api/findings still lists the info findings — the findings page is unfiltered", async () => {
    const all = (await (await api("/api/findings")).json()) as Finding[];
    expect(all.some((f) => f.severity === "info")).toBe(true);
    const paged = (await (
      await api("/api/findings?limit=500&offset=0")
    ).json()) as { findings: Finding[]; total: number };
    expect(paged.total).toBe(all.length);
    expect(paged.findings.some((f) => f.severity === "info")).toBe(true);
  });
});

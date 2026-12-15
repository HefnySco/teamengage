import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { WorkspaceOps } from "../src/daemon/api/ops.js";
import { FakeClock } from "../src/core/clock/clock.js";
import type { WorkspaceRuntime } from "../src/daemon/server/context.js";
import type { Session } from "../src/core/model/session.js";

/**
 * TE-0794 — work outside the session focus: propose into another
 * workspace, propose/rescope Touches on an App outside the focus Apps,
 * and claim of an item whose Apps are all outside it each return an
 * 'outside focus <apps>: <reason>' warning line while the call still
 * runs; a locked focus refuses with the same reason and the next step
 * 'ask the human to change the focus'. Cross-cutting and no-App items
 * never trigger it.
 *
 * Fixture: `main` (apps pack, two Apps de_comm + droneengage_mavlink,
 * ready items on each plus no-App and cross-cutting ones) and `side`
 * (no apps pack) for the other-workspace propose.
 */

let home: string;
let sessions: SessionRegistry;
let mainOps: WorkspaceOps;
let sideOps: WorkspaceOps;
let ovOps: WorkspaceOps;

function gitInit(dir: string) {
  execFileSync("git", ["init", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "t"], { cwd: dir });
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir });
}

function item(plans: string, id: string, status: string, touches?: string) {
  const prefix = id.split("-")[0];
  mkdirSync(join(plans, "items", prefix), { recursive: true });
  writeFileSync(
    join(plans, "items", prefix, `${id}.md`),
    `---\nid: ${id}\ntype: task\ntitle: ${id}\nstatus: ${status}\nversion: 1\n---\n\n` +
      `## Summary\nx\n` +
      (touches ? `\n**Touches:** ${touches}\n` : ""),
  );
}

function appDoc(root: string, id: string, repo: string) {
  const abs = join(root, "apps", `${id}.app.md`);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(
    abs,
    `---\nid: ${id}\ntitle: ${id}\nstatus: active\nkind: module\nrepo: ${repo}\n---\n\nthe app\n`,
  );
}

/** An overlay draft whose Touches line lives in its task file (rescope needs it). */
function draftWithTouches(plans: string, root: string, id: string, touches: string) {
  mkdirSync(join(plans, "items", id.split("-")[0]), { recursive: true });
  const itemFile = join(plans, "items", id.split("-")[0], `${id}.md`);
  writeFileSync(
    itemFile,
    `---\nid: ${id}\ntype: task\ntitle: ${id}\nstatus: draft\nversion: 1\n` +
      `source: tasks/${id}.md\ndomains: [test]\n---\n\n## Summary\nx\n`,
  );
  const taskFile = join(root, "tasks", `${id}.md`);
  mkdirSync(join(taskFile, ".."), { recursive: true });
  writeFileSync(
    taskFile,
    `---\nte: ${id}\n---\n# ${id} — draft\n\n**Depends on:** nothing\n**Touches:** ${touches}\n\n## Summary\nx\n\n## Acceptance\n- [ ] y\n`,
  );
}

async function addWorkspace(
  key: string,
  prefix: string,
  yamlExtra: string,
  writeItems: (plans: string, root: string) => void,
): Promise<WorkspaceOps> {
  const root = join(home, key);
  const plans = join(root, ".teamengage");
  mkdirSync(plans, { recursive: true });
  writeFileSync(join(plans, "workspace.yaml"), `name: ${key}\nprefix: ${prefix}\n${yamlExtra}`);
  writeItems(plans, root);
  gitInit(plans);
  const ws = resolveWorkspace(root, { home });
  const store = new PlansStore(ws, "test", new FakeClock());
  await store.init();
  const wsr: WorkspaceRuntime = { ws, store };
  return new WorkspaceOps(wsr, sessions, undefined, home, new FakeClock());
}

function focused(agent: string, workspace: string, apps: string[], locked = false): Session {
  return sessions.hello(agent, {
    tier: "standard",
    focus: { workspace, apps, locked },
  });
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-focus-outside-"));
  sessions = new SessionRegistry("test", undefined, new FakeClock());

  mainOps = await addWorkspace(
    "main",
    "WS",
    "packs: [teamengage, apps]\nresources:\n  self: { kind: git, path: ., worktree: false }\n",
    (plans, root) => {
      appDoc(root, "de_comm", "de_comm");
      appDoc(root, "droneengage_mavlink", "droneengage_mavlink");
      item(plans, "WS-0001", "ready", "droneengage_mavlink: src/**");
      item(plans, "WS-0002", "ready", "de_comm: src/**");
      item(plans, "WS-0003", "ready");
      item(plans, "WS-0004", "ready", "cross-cutting — spans modules");
      item(plans, "WS-0005", "ready", "droneengage_mavlink: src/**");
      item(plans, "WS-0006", "ready", "de_comm: src/**");
    },
  );
  sideOps = await addWorkspace("side", "SD", "packs: [teamengage]\n", (plans) => {
    item(plans, "SD-0001", "ready");
  });
  // rescope only writes overlay task-folder items — its own workspace
  ovOps = await addWorkspace(
    "ov",
    "OV",
    "mode: overlay\ncommit: false\npacks: [teamengage, apps]\n",
    (plans, root) => {
      appDoc(root, "de_comm", "de_comm");
      appDoc(root, "droneengage_mavlink", "droneengage_mavlink");
      draftWithTouches(plans, root, "OV-0001", "de_comm: src/**");
    },
  );
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("propose outside the focus (TE-0794)", () => {
  it("Touches on an App outside an unlocked focus warns and the item lands", async () => {
    const s = focused("p-warn", "main", ["de_comm"]);
    const r = await mainOps.propose(
      [
        {
          type: "task",
          title: "mavlink work",
          touches: ["droneengage_mavlink: src/**"],
          domains: ["test"],
        },
      ],
      s,
    );
    expect(r.ids).toHaveLength(1);
    expect(r.warnings).toContain(
      "outside focus de_comm: item 'mavlink work' touches Apps droneengage_mavlink",
    );
  });

  it("the same propose under a locked focus is refused with the next step", async () => {
    const s = focused("p-locked", "main", ["de_comm"], true);
    let caught: unknown;
    try {
      await mainOps.propose(
        [
          {
            type: "task",
            title: "mavlink work locked",
            touches: ["droneengage_mavlink: src/**"],
            domains: ["test"],
          },
        ],
        s,
      );
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain("outside focus de_comm");
    expect((caught as { next?: string }).next).toBe("ask the human to change the focus");
  });

  it("propose into a workspace other than the focus warns; locked refuses", async () => {
    const s = focused("p-ws", "main", ["de_comm"]);
    const r = await sideOps.propose(
      [{ type: "task", title: "side work", domains: ["test"] }],
      s,
    );
    expect(r.ids).toHaveLength(1);
    expect(r.warnings).toContain("outside focus de_comm: propose lands in workspace 'side'");

    const locked = focused("p-ws-locked", "main", ["de_comm"], true);
    await expect(
      sideOps.propose([{ type: "task", title: "side work locked", domains: ["test"] }], locked),
    ).rejects.toThrow(/outside focus de_comm: propose lands in workspace 'side'/);
  });

  it("Touches inside the focus and a focus with no Apps never warn", async () => {
    const s = focused("p-inside", "main", ["de_comm"]);
    const r = await mainOps.propose(
      [
        {
          type: "task",
          title: "comm work",
          touches: ["de_comm: src/**"],
          domains: ["test"],
        },
      ],
      s,
    );
    expect((r.warnings ?? []).some((w) => w.includes("outside focus"))).toBe(false);

    const noApps = focused("p-noapps", "main", []);
    const r2 = await mainOps.propose(
      [
        {
          type: "task",
          title: "anywhere work",
          touches: ["droneengage_mavlink: src/**"],
          domains: ["test"],
        },
      ],
      noApps,
    );
    expect((r2.warnings ?? []).some((w) => w.includes("outside focus"))).toBe(false);
  });
});

describe("claim outside the focus (TE-0794)", () => {
  it("an item whose Apps are all outside warns and the claim stands", async () => {
    const s = focused("c-warn", "main", ["de_comm"]);
    const r = await mainOps.claim("WS-0001", s);
    expect(r.claim.item).toBe("WS-0001");
    expect(r.warn).toContain("outside focus de_comm: item WS-0001 Apps droneengage_mavlink");
  });

  it("the same claim under a locked focus is refused", async () => {
    const s = focused("c-locked", "main", ["de_comm"], true);
    await expect(mainOps.claim("WS-0005", s)).rejects.toThrow(
      /outside focus de_comm: item WS-0005 Apps droneengage_mavlink/,
    );
    await expect(mainOps.claim("WS-0005", s)).rejects.toMatchObject({
      next: "ask the human to change the focus",
    });
  });

  it("an item inside the focus, a no-App item and a cross-cutting item never warn", async () => {
    const inside = focused("c-inside", "main", ["de_comm"]);
    const r1 = await mainOps.claim("WS-0002", inside);
    expect(r1.warn ?? "").not.toContain("outside focus");

    const s = focused("c-open", "main", ["de_comm"]);
    const r2 = await mainOps.claim("WS-0003", s);
    expect(r2.warn ?? "").not.toContain("outside focus");
    const r3 = await mainOps.claim("WS-0004", s);
    expect(r3.warn ?? "").not.toContain("outside focus");
  });
});

describe("rescope outside the focus (TE-0794)", () => {
  it("Touches moved onto an App outside the focus warns; locked refuses", async () => {
    const s = focused("r-warn", "ov", ["de_comm"]);
    const id = "OV-0001";
    const r = await ovOps.rescope(id, s, {
      touches: ["droneengage_mavlink: src/**"],
      reason: "move it",
    });
    expect(r.warnings).toContain(
      `outside focus de_comm: rescope ${id} touches Apps droneengage_mavlink`,
    );

    const locked = focused("r-locked", "ov", ["de_comm"], true);
    await expect(
      ovOps.rescope(id, locked, {
        touches: ["droneengage_mavlink: src/**"],
        reason: "move it again",
      }),
    ).rejects.toThrow(/outside focus de_comm/);
    await expect(
      ovOps.rescope(id, locked, {
        touches: ["droneengage_mavlink: src/**"],
        reason: "move it again",
      }),
    ).rejects.toMatchObject({ next: "ask the human to change the focus" });
  });
});

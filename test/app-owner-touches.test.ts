import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import YAML from "yaml";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { WorkspaceOps, type Links } from "../src/daemon/api/ops.js";
import { FakeClock } from "../src/core/clock/clock.js";
import type { WorkspaceRuntime } from "../src/daemon/server/context.js";

/**
 * TE-0888: a task that touches an App of another workspace must also
 * touch an App its own workspace owns. Propose, edit and rescope refuse
 * a Touches set that resolves only to foreign Apps; approval refuses
 * the hand-written or adopted file that carries one; te validate
 * reports the shared App with no owner, the unregistered owner and the
 * open item that breaks the rule. Mentions stay free — relates,
 * found_by and the apps field of ideas and discussions.
 *
 * Fixture: two registered workspaces in one home. `ws` holds five Apps —
 * app-own (no owner), app-foreign (owner: otherws), app-caseown
 * (owner: WS — the current workspace in another letter case),
 * app-badowner (owner: ghostws — registered nowhere) and app-shared
 * (no owner here or in the otherws copy). `otherws` holds the second
 * app-shared copy.
 */

let home: string;
let root: string;
let plans: string;
let ops: WorkspaceOps;
let wsr1: WorkspaceRuntime;
let wsr2: WorkspaceRuntime;

function item(id: string, type: string, status: string, extra = "", body = "## Summary\nx\n") {
  const prefix = id.split("-")[0];
  mkdirSync(join(plans, "items", prefix), { recursive: true });
  writeFileSync(
    join(plans, "items", prefix, `${id}.md`),
    `---\nid: ${id}\ntype: ${type}\ntitle: ${id}\nstatus: ${status}\nversion: 1\n${extra}---\n\n${body}`,
  );
}

function doc(rel: string, text: string) {
  const abs = join(root, rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, text);
}

function gitInit(dir: string) {
  execFileSync("git", ["init", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "t"], { cwd: dir });
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir });
}

const touches = (entries: string) => `## Summary\nx\n\n**Touches:** ${entries}\n`;

/** every item file currently in the plans tree — the nothing-created check */
function itemFiles(): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".md")) out.push(p);
    }
  };
  walk(join(plans, "items"));
  return out.sort();
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-app-owner-"));
  root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "claims"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: WS\nmode: overlay\ncommit: false\npacks: [teamengage, apps]\n",
  );

  doc(
    "apps/ownmod.app.md",
    "---\nid: app-own\ntitle: own module\nstatus: active\nkind: module\n" +
      "repo: own_repo\ndomains: [test]\n---\n\nthe own app\n",
  );
  doc(
    "apps/foreignmod.app.md",
    "---\nid: app-foreign\ntitle: foreign module\nstatus: active\nkind: module\n" +
      "repo: foreign_repo\nowner: otherws\ndomains: [test]\n---\n\nthe foreign app\n",
  );
  doc(
    "apps/caseown.app.md",
    "---\nid: app-caseown\ntitle: case-owned module\nstatus: active\nkind: module\n" +
      "repo: case_repo\nowner: WS\ndomains: [test]\n---\n\nthe case-owned app\n",
  );
  doc(
    "apps/badowner.app.md",
    "---\nid: app-badowner\ntitle: badly owned module\nstatus: active\nkind: module\n" +
      "repo: bad_repo\nowner: ghostws\ndomains: [test]\n---\n\nthe badly owned app\n",
  );
  doc(
    "apps/sharedmod.app.md",
    "---\nid: app-shared\ntitle: shared module\nstatus: active\nkind: module\n" +
      "repo: shared_repo\ndomains: [test]\n---\n\nthe shared app\n",
  );

  // WS-0001: draft for the edit/rescope rules
  item("WS-0001", "task", "draft", "domains: [test]\nsource: tasks/WS-0001.md\n", touches("TBD"));
  doc(
    "tasks/WS-0001.md",
    "---\nte: WS-0001\n---\n# WS-0001 — draft task\n\n**Depends on:** nothing\n**Touches:** TBD\n\n## Summary\nx\n\n## Acceptance\n- [ ] y\n",
  );
  // WS-0002: hand-written foreign-only Touches — approval and validate face it
  item("WS-0002", "task", "draft", "domains: [test]\nsource: tasks/WS-0002.md\n", touches("foreign_repo: src/**"));
  doc(
    "tasks/WS-0002.md",
    "---\nte: WS-0002\n---\n# WS-0002 — foreign only\n\n**Depends on:** nothing\n**Touches:** foreign_repo: src/**\n\n## Summary\nx\n\n## Acceptance\n- [ ] y\n",
  );
  // WS-0003 / WS-0004: terminal items breaking the rule — validate skips them
  item("WS-0003", "task", "done", "domains: [test]\n", touches("foreign_repo: src/**"));
  item("WS-0004", "task", "dropped", "domains: [test]\n", touches("foreign_repo: src/**"));
  // WS-0005: mixed foreign + own — approval passes
  item(
    "WS-0005",
    "task",
    "draft",
    "domains: [test]\nsource: tasks/WS-0005.md\n",
    touches("foreign_repo: src/**; own_repo: src/**"),
  );
  doc(
    "tasks/WS-0005.md",
    "---\nte: WS-0005\n---\n# WS-0005 — integration work\n\n**Depends on:** nothing\n**Touches:** foreign_repo: src/**; own_repo: src/**\n\n## Summary\nx\n\n## Acceptance\n- [ ] y\n",
  );
  // EP-0001: an epic whose own Touches are foreign-only — the child
  // resolving an own App does not save it; each item is judged alone
  item("EP-0001", "epic", "draft", "", touches("foreign_repo: src/**"));
  item("WS-0011", "task", "draft", "parent: EP-0001\ndomains: [test]\n", touches("own_repo: src/**"));

  gitInit(plans);

  // the second workspace — holds the other copy of app-shared, no owner either
  const root2 = join(home, "otherws");
  const plans2 = join(root2, ".teamengage");
  mkdirSync(join(plans2, "claims"), { recursive: true });
  writeFileSync(
    join(plans2, "workspace.yaml"),
    "name: otherws\nprefix: OW\nmode: overlay\ncommit: false\npacks: [teamengage, apps]\n",
  );
  mkdirSync(join(root2, "apps"), { recursive: true });
  writeFileSync(
    join(root2, "apps", "sharedmod.app.md"),
    "---\nid: app-shared\ntitle: shared module\nstatus: active\nkind: module\n" +
      "repo: shared_repo\ndomains: [test]\n---\n\nthe shared app copy\n",
  );
  gitInit(plans2);

  // the machine registry — both workspaces registered, ghostws absent
  mkdirSync(join(home, ".teamengage"), { recursive: true });
  writeFileSync(
    join(home, ".teamengage", "workspaces.yaml"),
    YAML.stringify({ workspaces: { ws: { root }, otherws: { root: root2 } } }),
  );

  const clock = new FakeClock();
  const ws1 = resolveWorkspace(root, { home });
  const store1 = new PlansStore(ws1, "test", clock);
  await store1.init();
  const ws2 = resolveWorkspace(root2, { home });
  const store2 = new PlansStore(ws2, "test", clock);
  await store2.init();
  wsr1 = { ws: ws1, store: store1 } as WorkspaceRuntime;
  wsr2 = { ws: ws2, store: store2 } as WorkspaceRuntime;
  const sessions = new SessionRegistry("test", undefined, clock);
  ops = new WorkspaceOps(wsr1, sessions, undefined, home, clock);
  ops.workspaces = new Map([
    ["ws", wsr1],
    ["otherws", wsr2],
  ]);
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("propose — the foreign-only refusal (TE-0888)", () => {
  it("refuses Touches on only a foreign App, naming the App and its owner workspace", async () => {
    const before = itemFiles();
    await expect(
      ops.propose(
        [{ type: "task", title: "foreign work", touches: ["foreign_repo: src/**"], domains: ["test"] }],
        "human",
      ),
    ).rejects.toThrow(
      /only to foreign Apps — App 'app-foreign' is owned by workspace 'otherws'.*Create the task in the owner workspace, or add the own App/,
    );
    expect(itemFiles()).toEqual(before);
  });

  it("accepts Touches on one foreign App beside one own App", async () => {
    const r = await ops.propose(
      [
        {
          type: "task",
          title: "integration work",
          touches: ["foreign_repo: src/**", "own_repo: src/**"],
          domains: ["test"],
        },
      ],
      "human",
    );
    expect(r.ids).toHaveLength(1);
  });

  it("refuses the GL-0501-shaped batch — one epic and six tasks, all foreign — and creates nothing", async () => {
    const before = itemFiles();
    const sizeBefore = ops.index.items.size;
    const tasks = Array.from({ length: 6 }, (_, i) => ({
      type: "task" as const,
      title: `foreign part ${i + 1}`,
      parent: "#0",
      touches: ["foreign_repo: src/**"],
      domains: ["test"],
    }));
    await expect(
      ops.propose(
        [
          {
            type: "epic",
            title: "foreign plan",
            touches: ["foreign_repo: src/**"],
            domains: ["test"],
          },
          ...tasks,
        ],
        "human",
      ),
    ).rejects.toThrow(/only to foreign Apps/);
    expect(itemFiles()).toEqual(before);
    expect(ops.index.items.size).toBe(sizeBefore);
  });

  it("a batch whose valid items precede the foreign-only one still creates nothing — propose is atomic", async () => {
    const before = itemFiles();
    const sizeBefore = ops.index.items.size;
    await expect(
      ops.propose(
        [
          {
            type: "epic",
            title: "own plan with a foreign task",
            touches: ["own_repo: src/**"],
            domains: ["test"],
          },
          {
            type: "task",
            title: "own part",
            parent: "#0",
            touches: ["own_repo: src/**"],
            domains: ["test"],
          },
          {
            type: "task",
            title: "foreign part",
            parent: "#0",
            touches: ["foreign_repo: src/**"],
            domains: ["test"],
          },
        ],
        "human",
      ),
    ).rejects.toThrow(/only to foreign Apps/);
    expect(itemFiles()).toEqual(before);
    expect(ops.index.items.size).toBe(sizeBefore);
  });

  it("an App with no owner, and an owner naming this workspace in any letter case, behave as before", async () => {
    for (const [title, t] of [
      ["own work", ["own_repo: src/**"]],
      ["case-owned work", ["case_repo: src/**"]],
    ] as const) {
      const r = await ops.propose([{ type: "task", title, touches: [...t], domains: ["test"] }], "human");
      expect(r.ids).toHaveLength(1);
    }
  });

  it("the cross-cutting mark keeps its effect — no ownership refusal", async () => {
    const r = await ops.propose(
      [
        {
          type: "task",
          title: "release notes",
          touches: ["cross-cutting — notes for every module"],
          domains: ["test"],
        },
      ],
      "human",
    );
    expect(r.ids).toHaveLength(1);
  });
});

describe("edit and rescope — the same refusal (TE-0888)", () => {
  it("edit refuses a change that leaves only foreign Apps, and the item stays unchanged", async () => {
    const before = ops.index.get("WS-0001")!.meta.touches;
    await expect(
      ops.editDraft("WS-0001", "human", { reason: "r", touches: ["foreign_repo: src/**"] }),
    ).rejects.toThrow(/only to foreign Apps/);
    expect(ops.index.get("WS-0001")!.meta.touches).toEqual(before);
  });

  it("rescope refuses the same and accepts the mixed set", async () => {
    const before = ops.index.get("WS-0001")!.meta.touches;
    await expect(
      ops.rescope("WS-0001", "human", { reason: "r", touches: ["foreign_repo: src/**"] }),
    ).rejects.toThrow(/only to foreign Apps/);
    expect(ops.index.get("WS-0001")!.meta.touches).toEqual(before);
    await ops.rescope("WS-0001", "human", {
      reason: "r",
      touches: ["foreign_repo: src/**", "own_repo: src/**"],
    });
    expect(ops.index.get("WS-0001")!.meta.touches).toEqual([
      "foreign_repo: src/**",
      "own_repo: src/**",
    ]);
    // back to TBD for the rest of the file
    await ops.editDraft("WS-0001", "human", { reason: "r", touches: ["TBD"] });
  });
});

describe("approve — the hand-written foreign-only file (TE-0888)", () => {
  it("refuses WS-0002, naming the App and the owner workspace; the item stays a draft", async () => {
    await expect(ops.approve("WS-0002")).rejects.toThrow(
      /cannot approve_plan: WS-0002 Touches resolve only to foreign Apps — App 'app-foreign' is owned by workspace 'otherws'/,
    );
    expect(ops.index.get("WS-0002")!.meta.status).toBe("draft");
  });

  it("approves the mixed foreign + own draft", async () => {
    const r = await ops.approve("WS-0005");
    expect(r.meta.status).toBe("ready");
  });

  it("refuses the epic judged alone — a child on an own App does not save it", async () => {
    await expect(ops.approve("EP-0001")).rejects.toThrow(/only to foreign Apps/);
    expect(ops.index.get("EP-0001")!.meta.status).toBe("draft");
  });
});

describe("mentions stay free (TE-0888)", () => {
  it("an idea whose apps field names a foreign App is accepted", async () => {
    const r = await ops.propose(
      [{ type: "idea", title: "thoughts on the foreign module", apps: ["app-foreign"] }],
      "human",
    );
    expect(r.ids).toHaveLength(1);
  });

  it("a discussion whose apps field names a foreign App is accepted", async () => {
    const r = await ops.propose(
      [{ type: "discussion", title: "chat about the foreign module", apps: ["app-foreign"] }],
      "human",
    );
    expect(r.ids).toHaveLength(1);
  });

  it("relates keeps a ws:ID — reference only, no ownership gate", async () => {
    const r = await ops.propose(
      [
        {
          type: "task",
          title: "points at the owner workspace",
          touches: ["own_repo: src/**"],
          relates: ["otherws:OW-0001"],
          domains: ["test"],
        },
      ],
      "human",
    );
    expect(ops.index.get(r.ids[0])?.meta.relates).toEqual(["otherws:OW-0001"]);
  });

  it("found_by accepts a ws:ID when the link answers it", async () => {
    // the links seam is the TE-0868 reference resolution — a stub naming
    // the fixture's other workspace; the ownership rule never reads it
    const links: Links = {
      statusOf: (ref) => (ref === "otherws:OW-0001" ? "ready" : undefined),
      index: () => undefined,
      missing: () => [],
    };
    const clock = new FakeClock();
    const ops2 = new WorkspaceOps(wsr1, new SessionRegistry("test", undefined, clock), links, home, clock);
    const r = await ops2.propose(
      [
        {
          type: "task",
          title: "found in the owner workspace",
          touches: ["own_repo: src/**"],
          found_by: ["otherws:OW-0001"],
          domains: ["test"],
        },
      ],
      "human",
    );
    expect(r.ids).toHaveLength(1);
  });
});

describe("te validate — the ownership findings (TE-0888)", () => {
  it("reports the unregistered owner, the shared App with no owner and the open item — never done or dropped", async () => {
    // ops.findings() is the assembleFindings path GET /api/findings reads —
    // validate() alone never reaches the live feed
    const findings = (await ops.findings()).filter((f) => f.kind === "app_owner");

    const badOwner = findings.find((f) => f.item === "app-badowner");
    expect(badOwner).toBeDefined();
    expect(badOwner?.severity).toBe("warning");
    expect(badOwner?.message).toContain("owner 'ghostws' is not a registered workspace");

    const shared = findings.find((f) => f.item === "app-shared");
    expect(shared).toBeDefined();
    expect(shared?.severity).toBe("warning");
    expect(shared?.message).toContain("otherws");
    expect(shared?.message).toContain("no owner");

    const open = findings.find((f) => f.item === "WS-0002");
    expect(open).toBeDefined();
    expect(open?.severity).toBe("error");
    expect(open?.message).toContain("only to foreign Apps");

    // terminal items breaking the same rule are history — no finding
    expect(findings.some((f) => f.item === "WS-0003")).toBe(false);
    expect(findings.some((f) => f.item === "WS-0004")).toBe(false);

    // the owned, the case-owned and the registered-foreign Apps report nothing
    expect(findings.some((f) => f.item === "app-own")).toBe(false);
    expect(findings.some((f) => f.item === "app-caseown")).toBe(false);
    expect(findings.some((f) => f.item === "app-foreign")).toBe(false);
  });
});

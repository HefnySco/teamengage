import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, readFileSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { WorkspaceOps } from "../src/daemon/api/ops.js";
import { FakeClock } from "../src/core/clock/clock.js";
import { validate } from "../src/core/validate/validate.js";
import type { WorkspaceRuntime } from "../src/daemon/server/context.js";

/**
 * TE-0767 / TE-0759 decision 4: an item gets its Apps' domains. At propose,
 * edit, rescope and approve the resolved Apps' domains union into the
 * stored set — add only, never remove. `te validate` warns (never refuses)
 * on a hand domain that is neither an App domain nor cross_cutting.
 * Dormant without the apps pack. Fixture workspace: overlay mode,
 * `packs: [teamengage, apps]`, two Apps with domains, `bug` flagged
 * cross_cutting in workspace.yaml.
 */

let home: string;
let plans: string;
let root: string;
let ops: WorkspaceOps;
let store: PlansStore;

function item(id: string, status: string, type = "task", extra = "", body = "## Summary\nx\n") {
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

/** An overlay draft whose Touches line lives in its task file. */
function draftWithTouches(id: string, touches: string, domains: string[]) {
  item(
    id,
    "draft",
    "task",
    `source: tasks/${id}.md\ndomains: [${domains.join(", ")}]\n`,
    "## Summary\nx\n",
  );
  doc(
    `tasks/${id}.md`,
    `---\nte: ${id}\n---\n# ${id} — draft\n\n**Depends on:** nothing\n**Touches:** ${touches}\n\n## Summary\nx\n\n## Acceptance\n- [ ] y\n`,
  );
}

const appDomainFindings = () =>
  validate(store.idx).filter((f) => f.kind === "app_domain");

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-app-domains-"));
  root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "claims"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: WS\nmode: overlay\ncommit: false\npacks: [teamengage, apps]\n" +
      "domains:\n  bug: {cross_cutting: true}\n",
  );

  doc(
    "apps/mavlink.app.md",
    "---\nid: app-mavlink\ntitle: mavlink module\nstatus: active\nkind: module\n" +
      "repo: droneengage_mavlink\ndomains: [mavlink]\n---\n\nthe mavlink app\n",
  );
  doc(
    "apps/studio.app.md",
    "---\nid: app-studio\ntitle: studio sim\nstatus: active\nkind: module\n" +
      "repo: droneengage_studio\ndomains: [simulation]\n---\n\nthe studio app\n",
  );

  // a draft written before the rule existed — Touches resolves to an App
  // but the stored domains do not carry the App's yet
  draftWithTouches("WS-0001", "droneengage_studio: src/**", ["bug"]);
  // a draft whose only hand domain is cross_cutting — validate stays silent
  draftWithTouches("WS-0002", "droneengage_mavlink: src/**", ["bug"]);
  // a draft carrying a hand domain that is neither App nor cross_cutting
  draftWithTouches("WS-0003", "droneengage_studio: src/**", ["teamengage"]);

  // the same stray domain on a finished item — nobody acts on it (TE-0811)
  item("WS-0004", "done", "task", "domains: [teamengage]\n");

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

describe("propose — the item inherits its Apps' domains (TE-0767)", () => {
  it("stores the App domains unioned with the given ones", async () => {
    const r = await ops.propose(
      [
        {
          type: "task",
          title: "studio sim fix",
          touches: ["droneengage_studio: src/**"],
          domains: ["bug"],
        },
      ],
      "human",
    );
    const it = ops.index.get(r.ids[0])!;
    expect(it.meta.domains).toContain("simulation");
    expect(it.meta.domains).toContain("bug");
  });
});

describe("approve — App domains join the stored set (TE-0767)", () => {
  it("adds the resolved App's domains and never removes a stored one", async () => {
    await ops.approve("WS-0001");
    const it = ops.index.get("WS-0001")!;
    expect(it.meta.status).toBe("ready");
    expect(it.meta.domains).toEqual(expect.arrayContaining(["bug", "simulation"]));
  });
});

describe("editDraft — the union rides a second write (TE-0767)", () => {
  it("a Touches change adds the new App's domains and keeps the stored ones", async () => {
    // WS-0002 resolves to app-mavlink; retarget it to the studio App
    await ops.editDraft("WS-0002", "human", {
      reason: "retarget",
      touches: ["droneengage_studio: src/**"],
    });
    const it = ops.index.get("WS-0002")!;
    // bug was stored and stays; simulation joins from the new App —
    // mavlink was never stored, so the union never adds it
    expect(it.meta.domains).toEqual(expect.arrayContaining(["bug", "simulation"]));
    expect(it.meta.domains).not.toContain("mavlink");
  });
});

describe("te validate — the hand-domain finding (TE-0767)", () => {
  it("warns on a hand domain that is no App domain and not cross_cutting", () => {
    const hits = appDomainFindings();
    const w3 = hits.find((f) => f.item === "WS-0003");
    expect(w3?.severity).toBe("warning");
    expect(w3?.message).toContain("'teamengage'");
  });

  it("is silent for a cross_cutting hand domain and for App domains", () => {
    const ids = new Set(appDomainFindings().map((f) => f.item));
    // WS-0002 carries only bug (cross_cutting) + the Apps' domains
    expect(ids.has("WS-0002")).toBe(false);
    // WS-0001 gained simulation at approve — bug is cross_cutting
    expect(ids.has("WS-0001")).toBe(false);
  });
});

describe("the finding stays actionable (TE-0811)", () => {
  it("skips an item on a terminal status", () => {
    expect(store.idx.items.get("WS-0004")?.meta.domains).toContain("teamengage");
    expect(appDomainFindings().map((f) => f.item)).not.toContain("WS-0004");
  });

  it("is dormant while no domain is flagged cross_cutting", () => {
    const file = join(plans, "workspace.yaml");
    const before = readFileSync(file, "utf8");
    expect(appDomainFindings().length).toBeGreaterThan(0);
    try {
      writeFileSync(file, before.replace(/cross_cutting: true/g, "cross_cutting: false"));
      expect(appDomainFindings()).toHaveLength(0);
    } finally {
      writeFileSync(file, before);
    }
  });
});

describe("dormant without the apps pack (TE-0767)", () => {
  it("propose stores only the given domains and validate stays silent", async () => {
    const h = mkdtempSync(join(tmpdir(), "te-app-domains-noapps-"));
    try {
      const r2 = join(h, "ws");
      const p2 = join(r2, ".teamengage");
      mkdirSync(join(p2, "claims"), { recursive: true });
      writeFileSync(
        join(p2, "workspace.yaml"),
        "name: ws2\nprefix: W2\nmode: overlay\ncommit: false\npacks: [teamengage]\n",
      );
      execFileSync("git", ["init", "-b", "main"], { cwd: p2 });
      execFileSync("git", ["config", "user.email", "t@t"], { cwd: p2 });
      execFileSync("git", ["config", "user.name", "t"], { cwd: p2 });
      execFileSync("git", ["add", "-A"], { cwd: p2 });
      execFileSync("git", ["commit", "-m", "init"], { cwd: p2 });
      const ws = resolveWorkspace(r2, { home: h });
      const store2 = new PlansStore(ws, "test", new FakeClock());
      await store2.init();
      const ops2 = new WorkspaceOps(
        { ws, store: store2 },
        new SessionRegistry("test", undefined, new FakeClock()),
        undefined,
        h,
        new FakeClock(),
      );
      const r = await ops2.propose(
        [{ type: "task", title: "anything", touches: ["nosuchrepo: src/**"], domains: ["test"] }],
        "human",
      );
      expect(ops2.index.get(r.ids[0])!.meta.domains).toEqual(["test"]);
      expect(validate(store2.idx).filter((f) => f.kind === "app_domain")).toHaveLength(0);
    } finally {
      rmSync(h, { recursive: true, force: true });
    }
  });
});

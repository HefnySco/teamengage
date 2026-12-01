import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, utimesSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../src/daemon/store/store.js";
import { PlansWatcher } from "../src/daemon/watch/watch.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { startDaemon, type DaemonHandle } from "../src/daemon/server/server.js";
import type { DaemonCtx } from "../src/daemon/server/context.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { EventBus } from "../src/daemon/api/events.js";
import { registerAgentRoutes, SESSION_HEADER, GENERAL_RULES_START, GENERAL_RULES_END } from "../src/agent/http.js";
import { agentsMdCheckCmd, agentsMdGlobalCmd, checkAgentsMdFiles } from "../src/cli/commands/agents-md.js";

/**
 * TE-0431: one source for the general rules — rules/*.rule.md renders into
 * a marked block in each IDE global file, an agent can only propose, and
 * `rules general` serves the active rules.
 */

function ruleDoc(id: string, title: string, state: string, applies: string[], text: string): string {
  return `---\nid: ${id}\ntitle: ${title}\nstatus: draft\nstate: ${state}\napplies: [${applies.join(", ")}]\nversion: 1\n---\n# ${title}\n\n${text}\n`;
}

describe("te agents-md general rules (TE-0431)", () => {
  let home: string;
  let root: string;
  let claude: string;
  let windsurf: string;

  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), "te-general-rules-cli-"));
    root = join(home, "Tasks");
    mkdirSync(join(home, ".teamengage"), { recursive: true });
    mkdirSync(join(root, "rules"), { recursive: true });
    mkdirSync(join(home, ".claude"), { recursive: true });
    mkdirSync(join(home, ".codeium", "windsurf", "memories"), { recursive: true });
    writeFileSync(join(home, ".teamengage", "workspaces.yaml"), `workspaces:\n  ws:\n    root: ${root}\n`);
    writeFileSync(join(root, "rules", "ste.rule.md"), ruleDoc("ste", "Speak STE", "active", ["all"], "Write short sentences."));
    writeFileSync(join(root, "rules", "claude-only.rule.md"), ruleDoc("claude-only", "Claude detail", "active", ["claude"], "Use Claude detail."));
    writeFileSync(join(root, "rules", "devin-only.rule.md"), ruleDoc("devin-only", "Devin detail", "active", ["devin"], "Use Devin detail."));
    writeFileSync(join(root, "rules", "draft-rule.rule.md"), ruleDoc("draft-rule", "Draft detail", "proposed", ["all"], "Do not serve this."));
    claude = join(home, ".claude", "CLAUDE.md");
    windsurf = join(home, ".codeium", "windsurf", "memories", "global_rules.md");
    writeFileSync(claude, "# Claude rules\n\nKeep this preface.\n\nKeep this suffix.\n");
    writeFileSync(windsurf, "# Devin rules\n\nKeep this too.\n");
  });

  afterAll(() => rmSync(home, { recursive: true, force: true }));

  it("--global --install writes only the marked block, filters applies, and is idempotent", () => {
    expect(agentsMdGlobalCmd(["--install"], home)).toBe(0);
    const c1 = readFileSync(claude, "utf8");
    const w1 = readFileSync(windsurf, "utf8");
    expect(c1).toContain("Keep this preface.");
    expect(c1).toContain("Keep this suffix.");
    expect(c1).toContain(GENERAL_RULES_START);
    expect(c1).toContain(GENERAL_RULES_END);
    expect(c1).toContain("### Speak STE\n\nWrite short sentences.");
    expect(c1).toContain("### Claude detail\n\nUse Claude detail.");
    expect(c1).not.toContain("Devin detail");
    expect(c1).not.toContain("Draft detail");
    expect(w1).toContain("### Speak STE");
    expect(w1).toContain("### Devin detail");
    expect(w1).not.toContain("Claude detail");
    expect(checkAgentsMdFiles(home, [root]).filter((f) => f.status.endsWith("rules"))).toHaveLength(0);

    const old = new Date("2020-01-01T00:00:00Z");
    utimesSync(claude, old, old);
    utimesSync(windsurf, old, old);
    const cm = statSync(claude).mtimeMs;
    const wm = statSync(windsurf).mtimeMs;
    expect(agentsMdGlobalCmd(["--install"], home)).toBe(0);
    expect(statSync(claude).mtimeMs).toBe(cm);
    expect(statSync(windsurf).mtimeMs).toBe(wm);
    expect(readFileSync(claude, "utf8")).toBe(c1);
    expect(readFileSync(windsurf, "utf8")).toBe(w1);
  });

  it("--check exits non-zero and names a file whose block differs", () => {
    writeFileSync(claude, readFileSync(claude, "utf8").replace("Write short sentences.", "Changed by hand."));
    const findings = checkAgentsMdFiles(home, [root]);
    expect(findings.find((f) => f.path === claude)?.status).toBe("stale-rules");
    expect(agentsMdCheckCmd([], home)).toBe(1);
    writeFileSync(claude, "# Claude rules\n\nno generated block here\n");
    expect(checkAgentsMdFiles(home, [root]).find((f) => f.path === claude)?.status).toBe("missing-rules");
    rmSync(windsurf);
    expect(checkAgentsMdFiles(home, [root]).find((f) => f.path === windsurf)?.status).toBe("missing-rules");
  });
});

describe("agent general-rule proposals and rules general (TE-0431)", () => {
  let home2: string;
  let root2: string;
  let plans: string;
  let ctx: DaemonCtx;
  let daemon: DaemonHandle;
  let watcher: PlansWatcher;

  const url = (p: string) => `${daemon.url}${p}`;

  async function call(
    method: "GET" | "POST",
    path: string,
    opts: { token?: string; body?: unknown } = {},
  ): Promise<{ status: number; text: string }> {
    const res = await fetch(url(path), {
      method,
      headers: {
        "content-type": "application/json",
        ...(opts.token ? { [SESSION_HEADER]: opts.token } : {}),
      },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
    return { status: res.status, text: await res.text() };
  }

  async function hello(agent: string): Promise<string> {
    const r = await call("POST", "/agent/hello", { body: { agent } });
    expect(r.status).toBe(200);
    const token = /^token (\S+)/.exec(r.text)?.[1];
    expect(token).toBeDefined();
    return token!;
  }

  beforeAll(async () => {
    home2 = mkdtempSync(join(tmpdir(), "te-general-rules-http-"));
    root2 = join(home2, "ws");
    plans = join(root2, ".teamengage");
    mkdirSync(join(plans, "items", "WS"), { recursive: true });
    writeFileSync(join(plans, "workspace.yaml"), "name: ws\nprefix: WS\nresources:\n  self: { kind: git, path: ., worktree: false }\n");
    writeFileSync(join(plans, "items", "WS", "WS-0001.md"), "---\nid: WS-0001\ntype: task\ntitle: x\nstatus: ready\nversion: 1\n---\n\n## Summary\nx\n");
    for (const a of [["init", "-b", "main"], ["config", "user.email", "t@t"], ["config", "user.name", "t"], ["add", "-A"], ["commit", "-m", "init"]]) {
      execFileSync("git", a, { cwd: plans });
    }
    const ws = resolveWorkspace(root2, { home: home2 });
    const store = new PlansStore(ws, "test");
    await store.init();
    watcher = new PlansWatcher(store, { debounceMs: 50 });
    ctx = {
      home: home2,
      machine: "test",
      workspaces: new Map([["ws", { ws, store, watcher }]]),
      sessions: new SessionRegistry("test"),
      bus: new EventBus(),
    };
    await watcher.start();
    daemon = await startDaemon({ home: home2, register: (app) => registerAgentRoutes(app, ctx) });
  }, 30_000);

  afterAll(async () => {
    await watcher.close();
    await daemon.close();
    rmSync(home2, { recursive: true, force: true });
  });

  it("an agent creates proposed only; active is refused; rules general serves active text", async () => {
    const token = await hello("rule-writer");
    const refused = await call("POST", "/agent/general-rule", {
      token,
      body: { title: "Activate me", text: "bad", state: "ACTIVE" },
    });
    expect(refused.status).toBe(403);
    expect(refused.text).toContain("human activates");

    const made = await call("POST", "/agent/general-rule", {
      token,
      body: { title: "Use short sentences", text: "Write one idea in each sentence.", applies: ["CLAUDE"] },
    });
    expect(made.status).toBe(200);
    expect(made.text).toContain("rule use-short-sentences proposed");
    const file = join(root2, "rules", "use-short-sentences.rule.md");
    expect(existsSync(file)).toBe(true);
    const before = readFileSync(file, "utf8");
    expect(before).toContain("state: proposed");
    expect(before).toContain("applies: [claude]");

    const inactive = await call("GET", "/agent/rules?topic=general", { token });
    expect(inactive.status).toBe(200);
    expect(inactive.text).toContain("no active general rules");

    // the human activates the document by editing its state
    writeFileSync(file, before.replace("state: proposed", "state: active"));
    const active = await call("GET", "/agent/rules?topic=general", { token });
    expect(active.status).toBe(200);
    expect(active.text).toContain("## Use short sentences");
    expect(active.text).toContain("Write one idea in each sentence.");
  }, 20_000);
});

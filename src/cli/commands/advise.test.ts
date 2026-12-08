import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, chmodSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../../daemon/store/store.js";
import { resolveWorkspace, teHome } from "../../core/config/config.js";
import { startDaemon, type DaemonHandle } from "../../daemon/server/server.js";
import type { DaemonCtx } from "../../daemon/server/context.js";
import { SessionRegistry } from "../../daemon/sessions/sessions.js";
import { EventBus, registerEventRoutes } from "../../daemon/api/events.js";
import { registerApiRoutes } from "../../daemon/api/api.js";
import { registerAgentRoutes, SESSION_HEADER } from "../../agent/http.js";
import { adviseCmd } from "./advise.js";
import { repoSkills, repoSkillsDir } from "./skills.js";

/**
 * `te advise` (TE-0364): prints the stored advice — one group per
 * recommended action, the inbox items with no advice last — and `--run`
 * starts the machine's run.advisor command with a prompt that names the
 * te-advise skill. The daemon stores the texts; it calls no model.
 */

let home: string;
let root: string;
let plans: string;
let ctx: DaemonCtx;
let daemon: DaemonHandle;

function item(id: string, status = "draft", extra = "") {
  return `---\nid: ${id}\ntype: task\ntitle: ${id}\nstatus: ${status}\nversion: 1\n${extra}---\n\n## Summary\n${id}\n`;
}

async function capture(fn: () => Promise<number>): Promise<{ code: number; text: string }> {
  const lines: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  const origWrite = process.stderr.write.bind(process.stderr);
  const origOut = process.stdout.write.bind(process.stdout);
  console.log = (...a: unknown[]) => lines.push(a.map(String).join(" "));
  console.error = (...a: unknown[]) => lines.push(a.map(String).join(" "));
  process.stderr.write = ((s: unknown) => {
    lines.push(String(s));
    return true;
  }) as typeof process.stderr.write;
  process.stdout.write = ((s: unknown) => {
    lines.push(String(s));
    return true;
  }) as typeof process.stdout.write;
  try {
    return { code: await fn(), text: lines.join("\n") };
  } finally {
    console.log = origLog;
    console.error = origErr;
    process.stdout.write = origOut;
    process.stderr.write = origWrite;
  }
}

async function call(
  method: "GET" | "POST",
  path: string,
  opts: { token?: string; body?: unknown } = {},
): Promise<{ status: number; text: string }> {
  const res = await fetch(`${daemon.url}${path}`, {
    method,
    headers: opts.token ? { [SESSION_HEADER]: opts.token } : {},
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  return { status: res.status, text: await res.text() };
}

async function hello(agent: string, model?: string): Promise<string> {
  const r = await call("POST", "/agent/hello", { body: { agent, ...(model ? { model } : {}) } });
  expect(r.status).toBe(200);
  return /^token (\S+)/.exec(r.text)![1];
}

const adviseOn = (token: string, id: string, body: Record<string, unknown>) =>
  call("POST", `/agent/advise/${id}`, { token, body });

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-advise-cmd-"));
  root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: WS\nresources:\n  self: { kind: git, path: ., worktree: false }\n",
  );
  writeFileSync(join(plans, "items", "WS", "WS-0001.md"), item("WS-0001", "draft"));
  writeFileSync(join(plans, "items", "WS", "WS-0002.md"), item("WS-0002", "in_review"));
  writeFileSync(join(plans, "items", "WS", "WS-0003.md"), item("WS-0003", "in_review"));
  writeFileSync(join(plans, "items", "WS", "WS-0004.md"), item("WS-0004", "draft"));
  writeFileSync(join(plans, "items", "WS", "WS-0005.md"), item("WS-0005", "draft"));
  writeFileSync(
    join(plans, "items", "WS", "WS-0009.md"),
    item(
      "WS-0009",
      "waiting",
      "question:\n  text: which?\n  options: [a, b]\n  asked_by: x\n  asked_at: 2026-10-10T00:00:00Z\n",
    ),
  );
  for (const [cwd, a] of [
    [plans, ["init", "-b", "main"]],
    [plans, ["config", "user.email", "t@t"]],
    [plans, ["config", "user.name", "t"]],
    [plans, ["add", "-A"]],
    [plans, ["commit", "-m", "init"]],
  ] as const) {
    execFileSync("git", [...a], { cwd });
  }
  const ws = resolveWorkspace(root, { home });
  const store = new PlansStore(ws, "test");
  await store.init();
  ctx = {
    home,
    machine: "test",
    workspaces: new Map([["ws", { ws, store }]]),
    sessions: new SessionRegistry("test"),
    bus: new EventBus(),
  };
  daemon = await startDaemon({
    home,
    register: (app) => {
      registerApiRoutes(app, ctx);
      registerEventRoutes(app, ctx.bus);
      registerAgentRoutes(app, ctx);
    },
  });
}, 30_000);

afterAll(async () => {
  await daemon.close();
  rmSync(home, { recursive: true, force: true });
});

describe("te advise", () => {
  it("prints the advice in one group per action, no-advice items last", async () => {
    const advisor = await hello("advisor", "model-a");
    const { WorkspaceOps } = await import("../../daemon/api/ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const ops = new WorkspaceOps(wsr, ctx.sessions, wsr.links, ctx.home);
    // WS-0004 carries a drop flag — the advisor may recommend keep (unflag_drop)
    await ops.flagDrop("WS-0004", ctx.sessions.hello("flagger"), "stale");
    expect(
      (
        await adviseOn(advisor, "WS-0002", {
          action: "accept",
          plain: "accept — the counter survives a reboot",
          reason: "tests pass and the diff is small",
          risk: "low",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await adviseOn(advisor, "WS-0001", {
          action: "approve_plan",
          plain: "approve — clear task, ready to start",
          reason: "acceptance is verifiable",
          risk: "medium",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await adviseOn(advisor, "WS-0009", {
          action: "answer",
          option: "b",
          plain: "answer b — it matches the question",
          reason: "b is what the task asked",
          risk: "low",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await adviseOn(advisor, "WS-0004", {
          action: "unflag_drop",
          plain: "keep — the flag was about an old version",
          reason: "the task is still wanted",
          risk: "high",
        })
      ).status,
    ).toBe(200);

    const { code, text } = await capture(() => adviseCmd([], home));
    expect(code).toBe(0);
    // one group per action, in the human's reading order; no-advice last
    const order = ["accept", "approve", "answer", "keep", "no advice"].map((g) =>
      text.indexOf(`\n${g}\n`) !== -1 ? text.indexOf(`\n${g}\n`) : text.indexOf(g),
    );
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // each line carries plain, risk and reason
    expect(text).toContain("WS-0002  accept — the counter survives a reboot — risk low — tests pass and the diff is small");
    expect(text).toContain("WS-0009  answer b — it matches the question → b — risk low — b is what the task asked");
    expect(text).toContain("WS-0004  keep — the flag was about an old version — risk high — the task is still wanted");
    // WS-0003 (in_review) and WS-0005 (draft) got none — they end the list
    const none = text.slice(text.indexOf("no advice"));
    expect(none).toContain("WS-0003");
    expect(none).toContain("WS-0005");
    expect(none).not.toContain("WS-0002");
  }, 15_000);

  it("--help prints the usage", async () => {
    const { code, text } = await capture(() => adviseCmd(["--help"], home));
    expect(code).toBe(0);
    expect(text).toContain("te advise");
    expect(text).toContain("--run");
  });

  it("--run with no run.advisor prints the setup steps and exits 1 before minting a session", async () => {
    writeFileSync(join(teHome(home), "machine.yaml"), "name: test\n");
    const started: string[] = [];
    ctx.sessions.onChange = (kind, s) => {
      if (kind === "start") started.push(s.agent);
    };
    try {
      const { code, text } = await capture(() => adviseCmd(["--run"], home));
      expect(code).toBe(1);
      expect(text).toContain("run.advisor");
      expect(text).toContain("machine.yaml");
      expect(text).toContain("te skills --install");
      expect(started.some((a) => a.endsWith("-advise"))).toBe(false);
    } finally {
      ctx.sessions.onChange = undefined;
    }
  });

  it("--run reports an advisor binary that is not on PATH by name", async () => {
    writeFileSync(
      join(teHome(home), "machine.yaml"),
      "name: test\nrun:\n  advisor: nosuch-te-cli -p\n",
    );
    const started: string[] = [];
    ctx.sessions.onChange = (kind, s) => {
      if (kind === "start") started.push(s.agent);
    };
    try {
      const { code, text } = await capture(() => adviseCmd(["--run"], home));
      expect(code).toBe(1);
      expect(text).toContain("nosuch-te-cli");
      expect(text).toContain("PATH");
      expect(started.some((a) => a.endsWith("-advise"))).toBe(false);
    } finally {
      ctx.sessions.onChange = undefined;
    }
  });

  it("--run reports skills drift for the advisor agent's skills dir", async () => {
    writeFileSync(
      join(teHome(home), "machine.yaml"),
      "name: test\nrun:\n  advisor: claude -p\n",
    );
    // no ~/.claude/skills under the test home — the te-* skills are not linked
    const { code, text } = await capture(() => adviseCmd(["--run"], home));
    expect(code).toBe(1);
    expect(text).toContain(join(home, ".claude", "skills"));
    expect(text).toContain("te skills --install");
  });

  it("--run proceeds once the advisor binary is on PATH and its skills are linked", async () => {
    const binDir = join(home, "bin");
    mkdirSync(binDir, { recursive: true });
    const stub = join(binDir, "claude");
    writeFileSync(stub, '#!/bin/sh\nprintf %s "$TE_PROMPT" > "$TE_OUTFILE"\n');
    chmodSync(stub, 0o755);
    const agentSkills = join(home, ".claude", "skills");
    mkdirSync(agentSkills, { recursive: true });
    for (const s of repoSkills(repoSkillsDir())) {
      symlinkSync(join(repoSkillsDir(), s), join(agentSkills, s));
    }
    writeFileSync(join(teHome(home), "machine.yaml"), "name: test\nrun:\n  advisor: claude\n");
    const outfile = join(home, "prompt3.txt");
    const oldPath = process.env.PATH;
    process.env.TE_OUTFILE = outfile;
    process.env.PATH = `${binDir}:${oldPath}`;
    try {
      const { code } = await capture(() => adviseCmd(["--run"], home));
      expect(code).toBe(0);
      expect(readFileSync(outfile, "utf8")).toContain("te-advise");
    } finally {
      process.env.PATH = oldPath;
      delete process.env.TE_OUTFILE;
    }
  }, 15_000);

  it("--run starts run.advisor with a prompt that names the te-advise skill", async () => {
    const outfile = join(home, "prompt.txt");
    writeFileSync(
      join(teHome(home), "machine.yaml"),
      `name: test\nrun:\n  advisor: sh -c 'printf %s "$TE_PROMPT" > "$TE_OUTFILE"'\n`,
    );
    process.env.TE_OUTFILE = outfile;
    try {
      const { code, text } = await capture(() => adviseCmd(["--run"], home));
      expect(code).toBe(0);
      expect(text).toContain("advise");
      expect(existsSync(outfile)).toBe(true);
      const prompt = readFileSync(outfile, "utf8");
      expect(prompt).toContain("te-advise");
      expect(prompt).toContain("X-TE-Session:");
    } finally {
      delete process.env.TE_OUTFILE;
    }
  }, 15_000);

  it("--run propagates the advisor's declared --model to the session", async () => {
    const outfile = join(home, "prompt2.txt");
    writeFileSync(
      join(teHome(home), "machine.yaml"),
      `name: test\nrun:\n  advisor: sh -c 'printf %s "$TE_PROMPT" > "$TE_OUTFILE"' --model MODEL-B\n`,
    );
    process.env.TE_OUTFILE = outfile;
    const started: Array<{ agent: string; model?: string }> = [];
    ctx.sessions.onChange = (kind, s) => {
      if (kind === "start") started.push({ agent: s.agent, model: s.model });
    };
    try {
      const { code } = await capture(() => adviseCmd(["--run"], home));
      expect(code).toBe(0);
      // the minted session declares the command's model, lowercased — the
      // daemon's same-model-as-submitter refusal keys on it
      const advisor = started.find((s) => s.agent.endsWith("-advise"));
      expect(advisor?.model).toBe("model-b");
    } finally {
      ctx.sessions.onChange = undefined;
      delete process.env.TE_OUTFILE;
    }
  }, 15_000);

  it("te-advise is a repo skill — te skills --install links it", () => {
    expect(repoSkills(repoSkillsDir())).toContain("te-advise");
  });
});

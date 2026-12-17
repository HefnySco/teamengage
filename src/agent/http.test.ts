import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, execFile } from "node:child_process";
import { promisify } from "node:util";
import { request } from "node:http";
import { createServer, type Server } from "node:net";
import { PlansStore } from "../daemon/store/store.js";
import { PlansWatcher } from "../daemon/watch/watch.js";
import { resolveWorkspace } from "../core/config/config.js";
import { startDaemon, type DaemonHandle } from "../daemon/server/server.js";
import type { DaemonCtx } from "../daemon/server/context.js";
import { SessionRegistry } from "../daemon/sessions/sessions.js";
import { EventBus } from "../daemon/api/events.js";
import { registerAgentRoutes, SESSION_HEADER } from "./http.js";
import { registerApiRoutes } from "../daemon/api/api.js";
import { daemonApi } from "../cli/client.js";
import { WorkspaceOps } from "../daemon/api/ops.js";
import {
  HELLO_RULES,
  TIER_RULES,
  ROLE_RULES,
  SOLO_RULES,
  ROLE_HELLO_RULES,
  RULES_POINTER,
} from "../mcp/tools/read.js";
import { aliasNoteLine } from "../mcp/server/mcp.js";
import { loadOpenerAuthor } from "../core/skills/author.js";

/**
 * Plain-HTTP agent API: the protocol an AI with only curl and a URL can use.
 * Same handlers as the MCP tools, so these tests focus on the HTTP layer —
 * discovery, sessions, arg parsing, status codes, and the browser guards.
 */

let home: string;
let plans: string;
let ctx: DaemonCtx;
let daemon: DaemonHandle;
let watcher: PlansWatcher;

const url = (p: string) => `${daemon.url}${p}`;
const dirty = () =>
  execFileSync("git", ["status", "--porcelain"], { cwd: plans, encoding: "utf8" }).trim();

async function call(
  method: "GET" | "POST",
  path: string,
  opts: { token?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; text: string }> {
  const res = await fetch(url(path), {
    method,
    headers: {
      ...(opts.token ? { [SESSION_HEADER]: opts.token } : {}),
      ...(opts.headers ?? {}),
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

/** Raw request with a forged Host header (fetch forbids setting Host). */
function rawGet(path: string, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: "127.0.0.1", port: daemon.port, path, method: "GET", headers: { host } },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      },
    );
    req.on("error", reject);
    req.end();
  });
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-agent-http-"));
  const root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: WS\nresources:\n  self: { kind: git, path: ., worktree: false }\n",
  );
  for (const n of [1, 2, 3]) {
    const id = `WS-000${n}`;
    writeFileSync(
      join(plans, "items", "WS", `${id}.md`),
      `---\nid: ${id}\ntype: task\ntitle: task ${n}\nstatus: ready\nversion: 1\ntargets: ["@self:src/f${n}.ts"]\n---\n\n## Summary\nx\n`,
    );
  }
  writeFileSync(
    join(plans, "items", "WS", "WS-0005.md"),
    `---\nid: WS-0005\ntype: task\ntitle: reviewable task\nstatus: ready\nversion: 1\ntargets: ["@self:src/f5.ts"]\n---\n\n## Summary\nx\n`,
  );
  writeFileSync(
    join(plans, "items", "WS", "WS-0006.md"),
    `---\nid: WS-0006\ntype: task\ntitle: tiered task\nstatus: ready\nversion: 1\ntier: standard\ntargets: ["@self:src/f6.ts"]\n---\n\n## Summary\nx\n`,
  );
  writeFileSync(
    join(plans, "items", "WS", "WS-0004.md"),
    `---\nid: WS-0004\ntype: epic\ntitle: epic 4\nstatus: ready\nversion: 1\n---\n\n## Summary\nplan\n`,
  );
  writeFileSync(
    join(plans, "items", "WS", "WS-0007.md"),
    `---\nid: WS-0007\ntype: task\ntitle: lesson task\nstatus: draft\nversion: 1\ndomains: [test-domain]\n---\n\n## Summary\nx\n`,
  );
  writeFileSync(
    join(plans, "items", "WS", "WS-0008.md"),
    `---\nid: WS-0008\ntype: task\ntitle: provides source\nstatus: ready\nversion: 1\ntier: heavy\ntargets: ["@self:src/f8.ts"]\n---\n\n## Summary\nx\n`,
  );
  writeFileSync(
    join(plans, "items", "WS", "WS-0009.md"),
    `---\nid: WS-0009\ntype: task\ntitle: dependent task\nstatus: draft\nversion: 1\ndepends_on: [WS-0008]\n---\n\n## Summary\nx\n`,
  );
  // TE-0286: one ready task per mail-block test — each gets its own session
  for (const n of ["0040", "0041", "0042"]) {
    const id = `WS-${n}`;
    writeFileSync(
      join(plans, "items", "WS", `${id}.md`),
      `---\nid: ${id}\ntype: task\ntitle: mail task ${n}\nstatus: ready\nversion: 1\ntargets: ["@self:src/m${n}.ts"]\n---\n\n## Summary\nx\n`,
    );
  }
  // GL-0324: peer questions — WS-0015 and WS-0016 get claimed + peer-asked in the tests
  for (const n of ["0015", "0016"]) {
    const id = `WS-${n}`;
    writeFileSync(
      join(plans, "items", "WS", `${id}.md`),
      `---\nid: ${id}\ntype: task\ntitle: peer task ${n}\nstatus: ready\nversion: 1\ntargets: ["@self:src/p${n}.ts"]\n---\n\n## Summary\nx\n`,
    );
  }
  // GL-0326: Touches-path overlap — WS-0010/WS-0011 share a path, WS-0012 is
  // done and WS-0014 dropped (not counted), WS-0013 names another repo
  for (const [n, status, touches] of [
    ["0010", "ready", "self: src/shared.ts"],
    ["0011", "ready", "self: src/shared.ts"],
    ["0012", "done", "self: src/shared.ts"],
    ["0013", "ready", "other: src/shared.ts"],
    ["0014", "dropped", "self: src/shared.ts"],
  ] as const) {
    const id = `WS-${n}`;
    writeFileSync(
      join(plans, "items", "WS", `${id}.md`),
      `---\nid: ${id}\ntype: task\ntitle: overlap ${n}\nstatus: ${status}\nversion: 1\n${n === "0010" ? 'targets: ["@self:src/t10.ts"]\n' : ""}---\n\n**Touches:** ${touches}\n\n## Summary\nx\n`,
    );
  }
  // TE-0197: an open bug and six done items on the shared path — the brief
  // shows the bug and caps history at 5 rows until more=history
  writeFileSync(
    join(plans, "items", "WS", "WS-0030.md"),
    `---\nid: WS-0030\ntype: bug\ntitle: shared path is broken\nstatus: ready\nversion: 1\n---\n\n**Touches:** self: src/shared.ts\n\n## Summary\nx\n`,
  );
  for (const n of [20, 21, 22, 23, 24, 25]) {
    const id = `WS-00${n}`;
    writeFileSync(
      join(plans, "items", "WS", `${id}.md`),
      `---\nid: ${id}\ntype: task\ntitle: past ${n}\nstatus: done\nversion: 1\n---\n\n**Touches:** self: src/shared.ts\n\n## Summary\nx\n`,
    );
  }
  for (const a of [
    ["init", "-b", "main"],
    ["config", "user.email", "t@t"],
    ["config", "user.name", "t"],
    ["add", "-A"],
    ["commit", "-m", "init"],
  ]) {
    execFileSync("git", a, { cwd: plans });
  }
  const ws = resolveWorkspace(root, { home });
  const store = new PlansStore(ws, "test");
  await store.init();
  watcher = new PlansWatcher(store, { debounceMs: 50 });
  ctx = {
    home,
    machine: "test",
    workspaces: new Map([["ws", { ws, store, watcher }]]),
    sessions: new SessionRegistry("test"),
    bus: new EventBus(),
  };
  await watcher.start();
  daemon = await startDaemon({
    home,
    register: (app) => {
      registerAgentRoutes(app, ctx);
      registerApiRoutes(app, ctx); // the daemonApi (te CLI client) checks need /api
    },
  });
}, 30_000);

afterAll(async () => {
  await watcher.close();
  await daemon.close();
  rmSync(home, { recursive: true, force: true });

  it("tiers: hidden/refused below tier; a stuck holder hands off and a fresh session reads the note", async () => {
    const light = (await call("POST", "/agent/hello", { body: { agent: "scout", tier: "light" } }))
      .text;
    expect(light).toMatch(/tier light/);
    const lt = /^token (\S+)/.exec(light)![1];
    expect((await call("GET", "/agent/next?limit=20", { token: lt })).text).not.toContain(
      "WS-0006",
    );
    const refused = await call("POST", "/agent/claim/WS-0006", { token: lt });
    expect(refused.status).toBe(409);
    expect(refused.text).toContain("standard-tier");
    const st = /^token (\S+)/.exec(
      (await call("POST", "/agent/hello", { body: { agent: "forge", tier: "standard" } })).text,
    )![1];
    expect(
      (await call("GET", "/agent/next?limit=20", { token: st })).text.split("\n")[0],
    ).toContain("WS-0006");
    expect((await call("POST", "/agent/claim/WS-0006", { token: st })).text).toMatch(/^claimed/);
    const h = await call("POST", "/agent/handoff/WS-0006", {
      token: st,
      body: {
        problem: "build fails: X undefined",
        tried: "renamed import",
        next: "check the barrel export",
      },
    });
    expect(h.text).toMatch(/^handed off WS-0006 → ready \(attempt 1, tier standard\)/);
    const st2 = /^token (\S+)/.exec(
      (await call("POST", "/agent/hello", { body: { agent: "forge", tier: "standard" } })).text,
    )![1];
    const brief = (await call("GET", "/agent/brief/WS-0006", { token: st2 })).text;
    expect(brief).toContain("1 failed attempt");
    expect(brief).toContain("check the barrel export");
  });
});

describe("plain-HTTP agent API", () => {
  it("GET /agent returns the short protocol text without any token", async () => {
    const r = await call("GET", "/agent");
    expect(r.status).toBe(200);
    // TE-0354: no role → the short text; the detail lives in the rules topics
    expect(r.text.length).toBeLessThanOrEqual(2000);
    expect(r.text).toContain("TeamEngage agent protocol");
    expect(r.text).toContain(`${daemon.url}/agent`);
    expect(r.text).toContain("rules <topic> for the detail");
  });

  it("GET /agent?role=<role> returns the full protocol guide", async () => {
    const r = await call("GET", "/agent?role=coder");
    expect(r.status).toBe(200);
    expect(r.text).toContain("RULES");
    expect(r.text).toContain(`${daemon.url}/agent/hello`);
    for (const tool of ["next", "brief", "claim", "log", "ask", "submit", "propose", "pid"]) {
      expect(r.text).toMatch(new RegExp(`^  ${tool}\\s`, "m"));
    }
    // GL-0346: the guide names the human layer's fields and their word limits
    expect(r.text).toContain("summary is required");
    expect(r.text).toContain("max 40 words");   // ask_human problem
    expect(r.text).toContain("max 25 words");   // review summary
    expect(r.text).toContain("ask_human");
    expect(r.text).toContain("walkthrough is\n     required on heavy-tier tasks only");
  });

  it("refuses browsers: any Origin header, or a non-loopback Host (DNS rebinding)", async () => {
    const o = await call("GET", "/agent", { headers: { origin: "https://evil.example" } });
    expect(o.status).toBe(403);
    expect(await rawGet("/agent", "evil.example")).toBe(403);
    expect(await rawGet("/agent", `localhost:${daemon.port}`)).toBe(200);
  });

  it("calls without a session token are 401 with a hint", async () => {
    const r = await call("GET", "/agent/next");
    expect(r.status).toBe(401);
    expect(r.text).toContain("POST /agent/hello");
  });

  it("pid attaches a process id to the caller's session; a bad pid is USAGE", async () => {
    const h = await call("POST", "/agent/hello", { body: { agent: "runner" } });
    expect(h.status).toBe(200);
    const token = /^token (\S+)/m.exec(h.text)![1];
    const sessionId = /^session (\S+)/m.exec(h.text)![1];
    for (const bad of [{ pid: "nope" }, { pid: 0 }, { pid: -3 }, {}]) {
      const r = await call("POST", "/agent/pid", { token, body: bad });
      expect(r.status).toBe(400);
      expect(r.text).toContain("ERROR USAGE");
    }
    const ok = await call("POST", "/agent/pid", { token, body: { pid: process.pid } });
    expect(ok.status).toBe(200);
    expect(ctx.sessions.get(sessionId)?.pid).toBe(process.pid);
  });

  it("hello with model lowercases and echoes it (GL-0360); no model still works", async () => {
    const h = await call("POST", "/agent/hello", {
      body: { agent: "claude", model: "Claude-Sonnet-5-5" },
    });
    expect(h.status).toBe(200);
    expect(h.text).toContain("model claude-sonnet-5-5");
    // model flows into submits/reviews — covered at the machine level
    const plain = await hello("gemini-cli");
    expect(plain).toBeTruthy();
  });

  it("full loop: hello → next → brief → claim → log → ask; errors map to HTTP codes", async () => {
    const t = await hello("gemini-cli");
    const next = await call("GET", "/agent/next?limit=2", { token: t });
    expect(next.status).toBe(200);
    // 2 items (query limit coerced to a number) + the alias note line (TE-0352)
    expect(next.text.trim().split("\n")).toHaveLength(3);
    expect(next.text.trimEnd().endsWith(aliasNoteLine("next"))).toBe(true);
    const brief = await call("GET", "/agent/brief/WS-0001", { token: t });
    expect(brief.text).toContain("WS-0001");
    expect((await call("POST", "/agent/claim/WS-0001", { token: t })).text).toMatch(
      /^claimed WS-0001/,
    );
    const log = await call("POST", "/agent/log/WS-0001", { token: t, body: { note: "halfway" } });
    expect(log.text.trim()).toBe("logged WS-0001");
    const ask = await call("POST", "/agent/ask/WS-0001", {
      token: t,
      body: { question: "A or B?", options: ["A", "B"] },
    });
    expect(ask.status).toBe(200);

    // another agent can't touch it; a missing item is 404; bad args are 400
    const other = await hello("cursor");
    expect((await call("POST", "/agent/claim/WS-0001", { token: other })).status).toBe(409);
    expect(
      (await call("POST", "/agent/log/WS-0001", { token: other, body: { note: "x" } })).status,
    ).toBe(403);
    expect((await call("GET", "/agent/brief/WS-9999", { token: other })).status).toBe(404);
    const bad = await call("POST", "/agent/log/WS-0001", { token: t, body: {} });
    expect(bad.status).toBe(400);
    expect(bad.text).toContain("note");
    expect((await call("POST", "/agent/nope", { token: t })).status).toBe(404);
    await new Promise((r) => setTimeout(r, 300));
    expect(dirty()).toBe("");
  });

  it("think records a weighed option in ## Thoughts — no claim needed (TE-0403)", async () => {
    const t = await hello("thinker");
    const r = await call("POST", "/agent/think/WS-0003", {
      token: t,
      body: {
        option: "a second daemon",
        verdict: "rejected",
        reason: "two daemons race the store queue",
      },
    });
    expect(r.status).toBe(200);
    expect(r.text).toContain("recorded on WS-0003");
    const item = readFileSync(join(plans, "items", "WS", "WS-0003.md"), "utf8");
    expect(item).toMatch(
      /## Thoughts\n+- \S+ thinker@test#\S+ rejected: a second daemon — two daemons race the store queue/,
    );
    // the record carries its provenance in the trailer
    expect(item).toMatch(/<!-- te:rec \S+ thinker@test#\S+ \S+ item:WS-0003 -->/);
    // over-40-word fields refuse with a reason
    const bad = await call("POST", "/agent/think/WS-0003", {
      token: t,
      body: { option: "x", verdict: "rejected", reason: "w ".repeat(41).trim() },
    });
    expect(bad.status).toBe(400);
    expect(bad.text).toContain("40 words");
    // brief lists it under the rejected-options block — no claim needed either
    const brief = (await call("GET", "/agent/brief/WS-0003", { token: t })).text;
    expect(brief).toContain("rejected options (newest first):");
    expect(brief).toContain("a second daemon — two daemons race the store queue");
    // more=thoughts pages the stored section
    const more = await call("GET", "/agent/brief/WS-0003?more=thoughts", { token: t });
    expect(more.text).toContain("a second daemon");
  });

  it("works with plain curl (form content-type body, path id)", async () => {
    // async: the daemon under test runs in this process — a sync spawn would
    // block the event loop it needs to answer curl
    const curl = async (...args: string[]) =>
      (await promisify(execFile)("curl", ["-s", ...args])).stdout;
    const t = await hello("claude-code");
    const out = await curl(
      "-X",
      "POST",
      url("/agent/claim/WS-0002"),
      "-H",
      `${SESSION_HEADER}: ${t}`,
    );
    expect(out).toMatch(/^claimed WS-0002/);
    const log = await curl(
      url("/agent/log/WS-0002"),
      "-H",
      `${SESSION_HEADER}: ${t}`,
      "-d",
      '{"note":"via curl"}',
    );
    expect(log.trim()).toBe("logged WS-0002");
  });

  it("bye ends the session; hello again resumes the claim", async () => {
    const t1 = await hello("devin");
    expect((await call("POST", "/agent/claim/WS-0003", { token: t1 })).text).toMatch(/^claimed/);
    expect((await call("POST", "/agent/bye", { token: t1 })).text.trim()).toBe("bye");
    expect((await call("GET", "/agent/next", { token: t1 })).status).toBe(401);
    // TE-0211: no label → nothing adopted, the dead claim is only listed
    const bare = await call("POST", "/agent/hello", { body: { agent: "devin" } });
    expect(bare.text).not.toContain("resume: WS-0003");
    expect(bare.text).toContain("resumable: WS-0003");
    const h = await call("POST", "/agent/hello", { body: { agent: "devin", label: "WS-0003" } });
    expect(h.text).toContain("resume: WS-0003");
    const t2 = /^token (\S+)/.exec(h.text)![1];
    expect(
      (await call("POST", "/agent/log/WS-0003", { token: t2, body: { note: "resumed" } })).status,
    ).toBe(200);
  });

  it("a live session's claims are not taken by a second hello of the same agent", async () => {
    // WS-0001 is held by the live gemini-cli session from the full-loop test
    const h = await call("POST", "/agent/hello", { body: { agent: "gemini-cli" } });
    expect(h.text).not.toContain("WS-0001");
  });

  it("AI peer review: a second session reviews a submission, issues sends broken work back, capped at 2 in a row", async () => {
    // the guide knows the tools (TE-0354: ?role= returns the full guide)
    const guide = await call("GET", "/agent?role=reviewer");
    for (const tool of ["review", "bounce", "withdraw", "supersede"]) {
      expect(guide.text).toMatch(new RegExp(`^  ${tool}\\s`, "m"));
    }
    const holder = await hello("worker");
    const reviewer = await hello("auditor");
    expect((await call("POST", "/agent/claim/WS-0005", { token: holder })).text).toMatch(
      /^claimed/,
    );
    // what and how are required — the human's two short lines
    const noWhat = await call("POST", "/agent/submit/WS-0005", {
      token: holder,
      body: { tests: "1 passed" },
    });
    expect(noWhat.status).toBe(400);
    expect(noWhat.text).toContain("what");
    expect(
      (
        await call("POST", "/agent/submit/WS-0005", {
          token: holder,
          body: { tests: "1 passed", walkthrough: "Changed the counter reset path." , what: "task done", how: "ran the steps" },
        })
      ).text,
    ).toMatch(/^in_review/);
    // summary is required — a review without it is a usage error, not a marker
    const noSummary = await call("POST", "/agent/review/WS-0005", {
      token: reviewer,
      body: { verdict: "ok" },
    });
    expect(noSummary.status).toBe(400);
    expect(noSummary.text).toContain("summary");
    // the holder may not review its own submission
    const own = await call("POST", "/agent/review/WS-0005", {
      token: holder,
      body: { verdict: "ok", summary: "looks fine" },
    });
    expect(own.status).toBe(403);
    expect(own.text).toContain("own submission");
    // a reviewer records a verdict — advisory, the item stays in review
    const ok = await call("POST", "/agent/review/WS-0005", {
      token: reviewer,
      body: {
        verdict: "ok",
        summary: "The change does what the task asked.",
        note: "evidence checks out",
      },
    });
    expect(ok.text.trim()).toBe("reviewed WS-0005: ok");
    expect((await call("GET", "/agent/brief/WS-0005", { token: reviewer })).text).toContain(
      "in_review",
    );
    // broken work goes back to the holder on an issues verdict (claim kept, holder resubmits)
    for (let n = 1; n <= 2; n++) {
      const back = await call("POST", "/agent/review/WS-0005", {
        token: reviewer,
        body: { verdict: "issues", note: `tests red (${n})`, summary: `The tests are failing (${n}).`, ask_human: {
                  problem: "tests are red after the change",
                  recommendation: "revert or fix the failing path, then resubmit",
                  options: ["send it back", "I will check"],
                }, lesson: { text: "none" } },
      });
      expect(back.status).toBe(200);
      expect(back.text).toContain("sent back to the holder");
      const resubmit = await call("POST", "/agent/submit/WS-0005", {
        token: holder,
        body: { notes: "fixed", walkthrough: "Fixed the red tests.", what: "task done", how: "ran the steps", lesson: { text: "none" } },
      });
      expect(resubmit.text).toMatch(/^in_review/);
    }
    // capped at 2: a third issues verdict stays in_review for the human —
    // and the /agent/bounce compat alias maps to the same review call
    const capped = await call("POST", "/agent/bounce/WS-0005", {
      token: reviewer,
      body: { reason: "still red", summary: "The tests still fail.", ask_human: {
                problem: "tests are red after the change",
                recommendation: "revert or fix the failing path, then resubmit",
                options: ["send it back", "I will check"],
              }, lesson: { text: "none" } },
    });
    expect(capped.status).toBe(200);
    expect(capped.text).toContain("WS-0005");
    const brief = await call("GET", "/agent/brief/WS-0005", { token: reviewer });
    expect(brief.text).toContain("in_review");
    // the holder pulls its own submission back — another session is refused
    const steal = await call("POST", "/agent/withdraw/WS-0005", { token: reviewer });
    expect(steal.status).toBe(403);
    const back = await call("POST", "/agent/withdraw/WS-0005", { token: holder });
    expect(back.status).toBe(200);
    expect(back.text).toContain("in_progress");
    expect((await call("GET", "/agent/brief/WS-0005", { token: holder })).text).toContain(
      "in_progress",
    );
    // put it back in review so the next tests find the pool they expect
    expect(
      (
        await call("POST", "/agent/submit/WS-0005", {
          token: holder,
          body: { notes: "resubmitted after withdraw", walkthrough: "Same work.", what: "task done", how: "ran the steps", lesson: { text: "none" } },
        })
      ).text,
    ).toMatch(/^in_review/);
    // DE-0251: the withdraw did not reset the send-back cap — this issues
    // verdict is the fourth in a row (≥ cap), so the item stays in_review
    // for the human instead of going back to the holder
    const afterWithdraw = await call("POST", "/agent/review/WS-0005", {
      token: reviewer,
      body: { verdict: "issues", note: "red again", summary: "The tests fail again after the resubmit.", ask_human: {
                problem: "tests are red after the change",
                recommendation: "revert or fix the failing path, then resubmit",
                options: ["send it back", "I will check"],
              }, lesson: { text: "none" } },
    });
    expect(afterWithdraw.status).toBe(200);
    expect(afterWithdraw.text).not.toContain("sent back to the holder");
    expect((await call("GET", "/agent/brief/WS-0005", { token: reviewer })).text).toContain(
      "in_review",
    );
    await new Promise((r) => setTimeout(r, 300));
    expect(dirty()).toBe("");
  });

  it("epics are plans: next skips them and claim is refused", async () => {
    const t = await hello("epic-check");
    const next = await call("GET", "/agent/next?limit=10", { token: t });
    expect(next.text).not.toContain("WS-0004");
    const claim = await call("POST", "/agent/claim/WS-0004", { token: t });
    expect(claim.status).toBe(409);
    expect(claim.text).toContain("epics are plans");
    // brief still works — epics are readable, just not claimable
    const brief = await call("GET", "/agent/brief/WS-0004", { token: t });
    expect(brief.status).toBe(200);
    expect(brief.text).toContain("WS-0004");
    expect(brief.text).toContain("plan:");
  });

  it("roles: hello takes one — reviewer gets others' submissions, coder/no-role the ready pool, bad role is USAGE", async () => {
    // an unknown role is refused with USAGE (GL-0323)
    const bad = await call("POST", "/agent/hello", { body: { agent: "joker", role: "king" } });
    expect(bad.status).toBe(400);
    expect(bad.text).toContain("USAGE");

    // no role: next is the ready pool, unchanged — no in_review items, no epics
    const plain = await hello("plain");
    const plainNext = (await call("GET", "/agent/next?limit=20", { token: plain })).text;
    expect(plainNext).toContain("WS-0006"); // handed off to ready in the tier test
    expect(plainNext).not.toContain("WS-0005"); // in_review
    expect(plainNext).not.toContain("WS-0004"); // epic

    // coder behaves the same as no role
    const coder = await hello("builder");
    void coder;
    const coderText = (
      await call("POST", "/agent/hello", { body: { agent: "builder", role: "coder" } })
    ).text;
    const ct = /^token (\S+)/.exec(coderText)![1];
    expect((await call("GET", "/agent/next?limit=20", { token: ct })).text).toContain("WS-0006");

    // reviewer: only in_review items it did not submit — WS-0005 (worker's)
    const revText = (
      await call("POST", "/agent/hello", { body: { agent: "peer", role: "reviewer" } })
    ).text;
    expect(revText).toContain("role reviewer");
    const rev = /^token (\S+)/.exec(revText)![1];
    let rNext = (await call("GET", "/agent/next?limit=20", { token: rev })).text;
    expect(rNext).toContain("WS-0005");
    expect(rNext).not.toContain("WS-0006");

    // its own submission leaves the pool once it becomes the holder
    expect((await call("POST", "/agent/claim/WS-0006", { token: rev })).text).toMatch(/^claimed/);
    expect(
      (
        await call("POST", "/agent/submit/WS-0006", {
          token: rev,
          body: { tests: "1 passed", walkthrough: "Changed the thing." , what: "task done", how: "ran the steps" },
        })
      ).text,
    ).toMatch(/^in_review/);
    rNext = (await call("GET", "/agent/next?limit=20", { token: rev })).text;
    expect(rNext).toContain("WS-0005");
    expect(rNext).not.toContain("WS-0006");

    // planner: the fixture has no unreferenced ideas or light drafts — empty pool
    const planText = (
      await call("POST", "/agent/hello", { body: { agent: "pm", role: "planner" } })
    ).text;
    const pt = /^token (\S+)/.exec(planText)![1];
    expect((await call("GET", "/agent/next?limit=20", { token: pt })).text).toContain(
      "nothing ready",
    );
  });

  it("the HTTP hello gives the same text as the MCP hello — one rule line for the role (TE-0351)", async () => {
    const r = await call("POST", "/agent/hello", {
      body: { agent: "http-coder", role: "coder" },
    });
    expect(r.status).toBe(200);
    const body = r.text.replace(/^token \S+\n/, "");
    expect(body).toContain(ROLE_HELLO_RULES.coder);
    // TE-0352: hello is an alias — the reply ends with the note naming start
    expect(body).toContain(RULES_POINTER);
    expect(body.trimEnd().endsWith(aliasNoteLine("hello"))).toBe(true);
    // none of the moved rule blocks: no reviewer/planner/tier/autonomy text
    expect(body).not.toContain(HELLO_RULES);
    expect(body).not.toContain(TIER_RULES);
    expect(body).not.toContain(ROLE_RULES);
    expect(body).not.toContain(SOLO_RULES);
    // no role: the general line instead
    const plain = await call("POST", "/agent/hello", { body: { agent: "http-plain" } });
    expect(plain.text).toContain(HELLO_RULES);
    expect(plain.text).not.toContain("role coder:");
  });

  it("touches overlap: claim succeeds but warns, brief warns; done/dropped/other repos don't count", async () => {
    const t = await hello("overlapper");
    // two ready items share self: src/shared.ts — claiming one warns about the other
    const claim = await call("POST", "/agent/claim/WS-0010", { token: t });
    expect(claim.status).toBe(200);
    expect(claim.text).toMatch(/^claimed WS-0010/);
    expect(claim.text).toMatch(/warn:.*WS-0011 touches self: src\/shared\.ts/);
    expect(claim.text).not.toContain("WS-0012"); // done — not counted
    expect(claim.text).not.toContain("WS-0014"); // dropped — not counted
    expect(claim.text).not.toContain("WS-0013"); // same path, different repo
    // brief shows the same warning (WS-0010 is now in_progress, still counted)
    const brief = await call("GET", "/agent/brief/WS-0011", { token: t });
    expect(brief.text).toMatch(/warn:.*WS-0010 touches self: src\/shared\.ts/);
  });
});

describe("shared lessons per domain (GL-0322)", () => {
  it("an agent lesson waits in the inbox; the human accepts it; brief shows it", async () => {
    const t = await hello("prof");

    // TE-0182: the lesson lands as a pending candidate — no line yet
    const ok = await call("POST", "/agent/lesson", {
      token: t,
      body: { domain: "test-domain", text: "run npm build before npm test — dist must be fresh" },
    });
    expect(ok.status).toBe(200);
    expect(ok.text).toContain("lesson #1 for #test-domain waits in the inbox");
    expect(existsSync(join(plans, "lessons", "test-domain.md"))).toBe(false);

    // the human accepts it — the line lands under the offering session
    const wsr = ctx.workspaces.get("ws")!;
    const ops = new WorkspaceOps(wsr, ctx.sessions, wsr.links, ctx.home);
    const settled = await ops.settleLesson(1, "approved");
    expect(settled.domain).toBe("test-domain");
    const file = readFileSync(join(plans, "lessons", "test-domain.md"), "utf8");
    expect(file).toMatch(/- \d{4}-\d{2}-\d{2} prof@test#\w+ — run npm build before npm test/);

    // an unknown domain is refused with INVALID
    const bad = await call("POST", "/agent/lesson", {
      token: t,
      body: { domain: "no-such-domain", text: "x" },
    });
    expect(bad.status).toBeGreaterThanOrEqual(400);
    expect(bad.text).toContain("INVALID");

    // brief of an item with that domain lists the lesson
    const brief = await call("GET", "/agent/brief/WS-0007", { token: t });
    expect(brief.text).toContain("run npm build before npm test");
  });

  it("a 'none' lesson text is refused and records no candidate (TE-0822)", async () => {
    const t = await hello("none-lesson");
    const wsr = ctx.workspaces.get("ws")!;
    const ops = new WorkspaceOps(wsr, ctx.sessions, wsr.links, ctx.home);
    const before = (await ops.pendingLessons()).length;
    for (const text of ["none", "None", "none — nothing surprised me", "none: nothing to add"]) {
      const r = await call("POST", "/agent/lesson", {
        token: t,
        body: { domain: "test-domain", text },
      });
      expect(r.status).toBeGreaterThanOrEqual(400);
    }
    // a real lesson that starts with 'none of' still lands
    const ok = await call("POST", "/agent/lesson", {
      token: t,
      body: { domain: "test-domain", text: "none of the tests caught it — check the fixture" },
    });
    expect(ok.status).toBe(200);
    const after = await ops.pendingLessons();
    expect(after.length).toBe(before + 1);
    expect(after.find((p) => p.text.includes("none of the tests"))?.domain).toBe("test-domain");
  });

  it("a lesson may name its source item — the inbox links to it; an unknown source is refused", async () => {
    const t = await hello("src-lesson");
    const ok = await call("POST", "/agent/lesson", {
      token: t,
      body: { domain: "test-domain", text: "names the item it came out of", source: "ws-0007" },
    });
    expect(ok.status).toBe(200);
    const wsr = ctx.workspaces.get("ws")!;
    const ops = new WorkspaceOps(wsr, ctx.sessions, wsr.links, ctx.home);
    const pending = await ops.pendingLessons();
    const p = pending.find((x) => x.text.includes("names the item"));
    expect(p?.source).toBe("WS-0007");

    const bad = await call("POST", "/agent/lesson", {
      token: t,
      body: { domain: "test-domain", text: "x", source: "WS-9999" },
    });
    expect(bad.status).toBeGreaterThanOrEqual(400);
    expect(bad.text).toContain("USAGE");
  });
});

describe("publish task outputs (GL-0325)", () => {
  it("submit with provides lists the lines in a dependent's brief dep block", async () => {
    const t = /^token (\S+)/.exec(
      (await call("POST", "/agent/hello", { body: { agent: "big", tier: "heavy" } })).text,
    )![1];
    expect((await call("POST", "/agent/claim/WS-0008", { token: t })).text).toMatch(/^claimed/);
    const sub = await call("POST", "/agent/submit/WS-0008", {
      token: t,
      body: {
        walkthrough: "added the things",
        provides: ["GET /api/lessons route", "lessons/<domain>.md files"],
        tests: "4 passed",
        what: "task done", how: "ran the steps",
      },
    });
    expect(sub.text).toMatch(/^in_review/);
    // the Evidence lines landed in the item file
    const file = readFileSync(join(plans, "items", "WS", "WS-0008.md"), "utf8");
    expect(file).toContain("- provides: GET /api/lessons route");
    expect(file).toContain("- provides: lessons/<domain>.md files");
    // and a dependent's brief lists them under the dep outcome
    const brief = await call("GET", "/agent/brief/WS-0009", { token: t });
    expect(brief.text).toContain("dep WS-0008 in_review");
    expect(brief.text).toContain("provides: GET /api/lessons route");
    expect(brief.text).toContain("provides: lessons/<domain>.md files");
  });
});

describe("peer questions (GL-0324)", () => {
  it("a peer answers before the human: question stays with the holder, answer lands in brief", async () => {
    const holder = await hello("q-holder");
    expect((await call("POST", "/agent/claim/WS-0015", { token: holder })).text).toMatch(
      /^claimed/,
    );
    const ask = await call("POST", "/agent/ask/WS-0015", {
      token: holder,
      body: { question: "which field?", to: "peer" },
    });
    expect(ask.status).toBe(200);
    expect(ask.text).toContain("peer question on WS-0015");
    // the item stays with its holder — still in_progress, still theirs
    const hb = await call("GET", "/agent/brief/WS-0015", { token: holder });
    expect(hb.text).toContain("WS-0015 in_progress");
    expect(hb.text).toContain("open peer question");
    // the holder cannot answer its own question
    expect(
      (await call("POST", "/agent/answer_peer/WS-0015", { token: holder, body: { answer: "me" } }))
        .status,
    ).toBe(403);
    // a lower-tier session cannot answer a standard-tier question
    const light = /^token (\S+)/.exec(
      (await call("POST", "/agent/hello", { body: { agent: "lite", tier: "light" } })).text,
    )![1];
    expect(
      (await call("POST", "/agent/answer_peer/WS-0015", { token: light, body: { answer: "x" } }))
        .status,
    ).toBe(403);
    // an eligible peer sees the question in next and answers it
    const peer = /^token (\S+)/.exec(
      (await call("POST", "/agent/hello", { body: { agent: "peer", tier: "standard" } })).text,
    )![1];
    const next = (await call("GET", "/agent/next?limit=20", { token: peer })).text;
    expect(next).toContain("peer questions");
    expect(next).toContain("WS-0015");
    const ans = await call("POST", "/agent/answer_peer/WS-0015", {
      token: peer,
      body: { answer: "use field X" },
    });
    expect(ans.status).toBe(200);
    expect(ans.text).toContain("answered peer question");
    // the holder sees the answer in brief; it also landed in ## Notes
    const hb2 = await call("GET", "/agent/brief/WS-0015", { token: holder });
    expect(hb2.text).toContain("peer answer by");
    expect(hb2.text).toContain("use field X");
    const file = readFileSync(join(plans, "items", "WS", "WS-0015.md"), "utf8");
    expect(file).toContain("## Notes");
    expect(file).toContain("use field X");
  });

  it("with no answer after peer_answer_after the item goes to waiting (fake clock)", async () => {
    const holder = await hello("q-holder-2");
    expect((await call("POST", "/agent/claim/WS-0016", { token: holder })).text).toMatch(
      /^claimed/,
    );
    await call("POST", "/agent/ask/WS-0016", {
      token: holder,
      body: { question: "stale?", to: "peer" },
    });
    const wsr = ctx.workspaces.get("ws")!;
    const ops = new WorkspaceOps(wsr, ctx.sessions, wsr.links, ctx.home);
    // fresh question — nothing moves (default peer_answer_after is 30m)
    expect(await ops.peerAnswerSweep(new Date())).toEqual([]);
    // 31 minutes later — the question becomes the human's
    expect(await ops.peerAnswerSweep(new Date(Date.now() + 31 * 60_000))).toEqual(["WS-0016"]);
    const brief = (await call("GET", "/agent/brief/WS-0016", { token: holder })).text;
    expect(brief).toContain("WS-0016 waiting");
    expect(brief).toContain("open question for the human");
  });
});

describe("role overview (TE-0196)", () => {
  it("overview?role= gives the role's pool, counts and top ids — compact, filtered like next", async () => {
    const viewer = await hello("ov-agent");

    // coder pool: ready tasks the session can claim (epic excluded, free targets)
    const coder = await call("GET", "/agent/overview?role=coder", { token: viewer });
    expect(coder.status).toBe(200);
    expect(coder.text.split("\n").filter(Boolean).length).toBeLessThanOrEqual(15);
    expect(coder.text).toContain("claimable:");
    expect(coder.text).toMatch(/^top: /m);

    // reviewer pool: a submission by this session never lists for it
    const wsr = ctx.workspaces.get("ws")!;
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await wsr.store.createItems([{ type: "task", title: "overview review me" }], human);
    const reviewable = ids[0];
    const ops = new WorkspaceOps(wsr, ctx.sessions, wsr.links, ctx.home);
    await ops.approve(reviewable);
    const sub = await hello("ov-submitter");
    expect((await call("POST", `/agent/claim/${reviewable}`, { token: sub })).text).toMatch(/^claimed/);
    const sub_r = await call("POST", `/agent/submit/${reviewable}`, {
      token: sub,
      body: { summary: "made the change" },
    });
    expect(sub_r.status).toBe(200);
    const own = await call("GET", "/agent/overview?role=reviewer", { token: sub });
    expect(own.text).not.toContain(reviewable);
    const rev = await call("GET", "/agent/overview?role=reviewer", { token: viewer });
    expect(rev.text).toMatch(/^reviewable: \d+ \(light \d+, standard \d+, heavy \d+, untiered \d+\)$/m);
    // the four tier buckets must add up to the total
    const counts = /^reviewable: (\d+) \(light (\d+), standard (\d+), heavy (\d+), untiered (\d+)\)$/m.exec(
      rev.text,
    )!;
    expect(Number(counts[2]) + Number(counts[3]) + Number(counts[4]) + Number(counts[5])).toBe(
      Number(counts[1]),
    );
    expect(rev.text).toContain(reviewable);
    expect(rev.text.split("\n").filter(Boolean).length).toBeLessThanOrEqual(15);

    // a read-only caller gets the same role split without a session: the
    // review pool never turns into the coder pool, and the call creates none
    const sessionsBefore = ctx.sessions.list().length;
    const anonRev = await call("GET", "/agent/overview?role=reviewer");
    expect(anonRev.status).toBe(200);
    expect(anonRev.text).toContain("overview reviewer");
    expect(anonRev.text).toContain("read-only: no session");
    expect(anonRev.text).toContain(reviewable);
    expect(anonRev.text).not.toContain("claimable:");
    const anonCoder = await call("GET", "/agent/overview?role=coder");
    expect(anonCoder.status).toBe(200);
    const claimable = Number(/^claimable: (\d+)/m.exec(anonCoder.text)?.[1] ?? 0);
    expect(claimable).toBeGreaterThan(0);
    expect(anonCoder.text).not.toContain(reviewable);
    expect(ctx.sessions.list()).toHaveLength(sessionsBefore);

    // review_models still gates the pool: an anonymous overview asks for a
    // signed-in model, and a signed-in reviewer keeps its model restriction
    const savedReviewModels = wsr.ws.config.review_models;
    wsr.ws.config.review_models = { deep: "opus", quick: "haiku", deep_from_tier: "heavy" };
    try {
      const gated = await call("GET", "/agent/overview?role=reviewer");
      expect(gated.text).toContain("reviewable: unknown — reviewer session needs a declared model");
      expect(gated.text).not.toContain(reviewable);
      const wrongHello = await call("POST", "/agent/hello", {
        body: { agent: "wrong-model", role: "reviewer", model: "other" },
      });
      const wrongToken = /^token (\S+)/.exec(wrongHello.text)![1];
      const wrong = await call("GET", "/agent/overview?role=reviewer", { token: wrongToken });
      expect(wrong.text).not.toContain(reviewable);
      const rightHello = await call("POST", "/agent/hello", {
        body: { agent: "right-model", role: "reviewer", model: "haiku" },
      });
      const rightToken = /^token (\S+)/.exec(rightHello.text)![1];
      const right = await call("GET", "/agent/overview?role=reviewer", { token: rightToken });
      expect(right.text).toContain(reviewable);
    } finally {
      wsr.ws.config.review_models = savedReviewModels;
    }

    // planner pool: sources + drafts to vet
    const plan = await call("GET", "/agent/overview?role=planner", { token: viewer });
    expect(plan.text).toContain("to plan:");

    // rules endpoint: the protocol lines hello prints
    const rules = await call("GET", "/agent/rules", { token: viewer });
    expect(rules.status).toBe(200);
    expect(rules.text).toContain("claim before code");
    expect(rules.text).toContain("never push");
  });
});

describe("brief context (TE-0197)", () => {
  it("brief shows open bugs on the item's paths, similar items ranked, history behind more=", async () => {
    const t = await hello("brief-ctx");

    const b = await call("GET", "/agent/brief/WS-0010", { token: t });
    expect(b.status).toBe(200);
    expect(b.text).toContain("open bugs on these paths");
    expect(b.text).toContain('WS-0030 ready "shared path is broken"');
    // TE-0405: 7 done items share the path — the default brief shows the
    // top 3 ranked similar rows; the flat list folds behind more=history
    const histRows = (text: string) =>
      text.split("\n").filter((l) => /^ {2}WS-\d{4} /.test(l) && !l.startsWith("  WS-0030 "));
    expect(histRows(b.text).length).toBe(3);
    expect(b.text).toContain("(7 history — brief WS-0010 more=history)");

    const full = await call("GET", "/agent/brief/WS-0010?more=history", { token: t });
    // the 7 history rows print over the same page — the 3 similar rows
    // still show, so 10 `  WS-…` lines in all
    expect(histRows(full.text).length).toBe(10);
    const fullBugs = await call("GET", "/agent/brief/WS-0010?more=bugs", { token: t });
    expect(fullBugs.text).toContain("WS-0030");

    // an item with no path overlap shows neither section
    const clean = await call("GET", "/agent/brief/WS-0006", { token: t });
    expect(clean.text).not.toContain("open bugs on these paths");
    expect(clean.text).not.toContain("history (done items");
  });
});

describe("lesson harvest question (TE-0404)", () => {
  it("an easy submit needs no answer; a retried one is refused until it answers; metrics counts lessons", async () => {
    const wsr = ctx.workspaces.get("ws")!;
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await wsr.store.createItems(
      [
        { type: "task", title: "easy task" },
        { type: "task", title: "hard task" },
      ],
      human,
    );
    const [easy, hard] = ids;
    const ops = new WorkspaceOps(wsr, ctx.sessions, wsr.links, ctx.home);
    await ops.approve(easy);
    await ops.approve(hard);
    const base = (await ops.metrics()).lessons_after_hard ?? { hard_submits: 0, lessons_left: 0 };

    const a = await hello("nudge-easy");
    expect((await call("POST", `/agent/claim/${easy}`, { token: a })).text).toMatch(/^claimed/);
    const s1 = await call("POST", `/agent/submit/${easy}`, {
      token: a,
      body: { summary: "first try" },
    });
    expect(s1.status).toBe(200);
    expect(s1.text).not.toContain("What cost you time");

    const b = await hello("nudge-hard");
    expect((await call("POST", `/agent/claim/${hard}`, { token: b })).text).toMatch(/^claimed/);
    const h = await call("POST", `/agent/handoff/${hard}`, {
      token: b,
      body: { problem: "stuck on X", tried: "approach Y", next: "try Z" },
    });
    expect(h.status).toBe(200);
    const b2 = await hello("nudge-hard");
    expect((await call("POST", `/agent/claim/${hard}`, { token: b2 })).text).toMatch(/^claimed/);
    // the retried submit is refused with the harvest question
    const refused = await call("POST", `/agent/submit/${hard}`, {
      token: b2,
      body: { summary: "second try" },
    });
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(refused.text).toContain("What cost you time, or what surprised you?");
    // 'none' is a legal answer — the submit lands and stores no candidate
    const pendingBefore = (await ops.pendingLessons()).length;
    const s2 = await call("POST", `/agent/submit/${hard}`, {
      token: b2,
      body: { summary: "second try", lesson: { text: "none" } },
    });
    expect(s2.status).toBe(200);
    expect((await ops.pendingLessons()).length).toBe(pendingBefore);

    let m = await ops.metrics();
    expect(m.lessons_after_hard).toEqual({
      hard_submits: base.hard_submits + 1,
      lessons_left: base.lessons_left,
    });
    const lr = await call("POST", "/agent/lesson", {
      token: b2,
      body: { domain: "test-domain", text: "always check the handoff note first" },
    });
    expect(lr.status).toBe(200);
    m = await ops.metrics();
    expect(m.lessons_after_hard).toEqual({
      hard_submits: base.hard_submits + 1,
      lessons_left: base.lessons_left + 1,
    });
  });
});

describe("start — one setup call (TE-0350)", () => {
  const mkItem = async (id: string, extra = "") => {
    const p = join(plans, "items", "WS", `${id}.md`);
    const content = `---\nid: ${id}\ntype: task\ntitle: ${id}\nstatus: ready\nversion: 1\ntargets: ["@self:src/${id.toLowerCase()}.ts"]\n${extra}---\n\n## Summary\nx\n`;
    // the watcher would read a direct write as a human edit and bump the
    // version mid-claim — mark it as our own so it only re-indexes (TE-0688)
    watcher.markOwnWrite(p, content);
    writeFileSync(p, content);
    await ctx.workspaces.get("ws")!.store.idx.upsertFile(p);
  };

  it("start with an item id mints the token, claims and returns the brief — the path form works too", async () => {
    await mkItem("WS-0060");
    const r = await call("POST", "/agent/start", {
      body: { agent: "http-start", item: "WS-0060" },
    });
    expect(r.status).toBe(200);
    const lines = r.text.split("\n");
    expect(lines[0]).toMatch(/^token \S+/);
    expect(lines[1]).toMatch(/^session http-start@test#\w{4} on test/);
    expect(r.text).toMatch(/^claimed WS-0060 v\d+ holder=http-start@test#/m);
    expect(r.text).toMatch(/^paths: self=/m);
    expect(r.text).toMatch(/^WS-0060 in_progress /m);
    const token = lines[0].slice("token ".length);
    // the minted token answers later calls
    expect((await call("GET", "/agent/next?limit=1", { token })).status).toBe(200);
    // WS-0060 is in progress and held by the caller's session
    const held = ctx.workspaces.get("ws")!.store.idx.get("WS-0060")!.claim!;
    expect(held.holder).toMatch(/^http-start@test#/);

    // a sessioned start claims through the same handler — the id in the path
    await mkItem("WS-0061");
    const again = await call("POST", "/agent/start/WS-0061", { token });
    expect(again.status).toBe(200);
    expect(again.text).not.toMatch(/^token /m);
    expect(again.text).toMatch(/^claimed WS-0061 /m);
    expect(again.text).toMatch(/^WS-0061 in_progress /m);
  });

  it("a refused claim returns the token, the session line and the claim refusal — no brief", async () => {
    await mkItem("WS-0062");
    const holder = await hello("http-holder");
    const held = await call("POST", "/agent/claim/WS-0062", { token: holder });
    expect(held.status, held.text).toBe(200);
    expect(held.text).toMatch(/^claimed WS-0062 /);
    expect(ctx.workspaces.get("ws")!.store.idx.get("WS-0062")!.claim?.holder).toMatch(
      /^http-holder@test#/,
    );

    const r = await call("POST", "/agent/start/WS-0062", { body: { agent: "http-late" } });
    expect(r.status, r.text).toBe(409);
    expect(r.text).toMatch(
      /^token \S+\nsession http-late@test#\w{4} on test label WS-0062\nERROR CLAIM_REFUSED: already claimed by http-holder@/,
    );
    // TE-0343: the refusal names the call to make next
    expect(r.text).toMatch(/^next: query \{/m);
    expect(r.text).not.toContain("summary:");
  });
});

describe("fixed port", () => {
  it("falls back to a random port when the preferred one is taken", async () => {
    const blocker: Server = createServer();
    await new Promise<void>((r) => blocker.listen(0, "127.0.0.1", () => r()));
    const busy = (blocker.address() as { port: number }).port;
    const h2 = mkdtempSync(join(tmpdir(), "te-port-"));
    const d = await startDaemon({ home: h2, port: busy });
    expect(d.portFallback).toBe(true);
    expect(d.port).not.toBe(busy);
    await d.close();
    blocker.close();
    rmSync(h2, { recursive: true, force: true });
  });
});

describe("pending mail rides every agent reply (TE-0286)", () => {
  const ops = () => {
    const wsr = ctx.workspaces.get("ws")!;
    return new WorkspaceOps(wsr, ctx.sessions, wsr.links, home);
  };

  it("a log call by a session with a queued message returns the block, marks it delivered via=reply, then stops", async () => {
    const token = await hello("mail-block");
    expect((await call("POST", "/agent/claim/WS-0040", { token })).status).toBe(200);
    const m = await ops().tell("WS-0040", "human", "check the antenna plug", {});
    expect(m.state).toBe("queued");

    const r = await call("POST", "/agent/log/WS-0040", { token, body: { note: "wip" } });
    expect(r.status).toBe(200);
    const lines = r.text.split("\n");
    expect(lines[0]).toBe(
      `MESSAGE FROM THE HUMAN (${m.id}, normal): check the antenna plug — answer with ack ${m.id} {reply}`,
    );
    expect(lines[1]).toBe("logged WS-0040");
    const stored = (await ops().messagesOf("WS-0040")).find((x) => x.id === m.id);
    expect(stored).toMatchObject({ state: "delivered", delivered_via: "reply" });

    // delivered once — the next call carries no block for the same message
    const r2 = await call("POST", "/agent/log/WS-0040", { token, body: { note: "wip2" } });
    expect(r2.text).not.toContain("MESSAGE FROM THE HUMAN");
    expect(r2.text).toBe("logged WS-0040\n");
  });

  it("an error reply keeps its ERROR first line and carries the block under it", async () => {
    const token = await hello("mail-block-err");
    expect((await call("POST", "/agent/claim/WS-0041", { token })).status).toBe(200);
    await ops().tell("WS-0041", "human", "stop the flux run", {});

    // missing note → USAGE error; the block sits under the ERROR line
    const r = await call("POST", "/agent/log/WS-0041", { token, body: {} });
    expect(r.status).toBe(400);
    const lines = r.text.split("\n");
    expect(lines[0]).toMatch(/^ERROR USAGE:/);
    expect(lines[1]).toMatch(/^MESSAGE FROM THE HUMAN \(M-\d+, urgent\): stop the flux run/);
  });

  it("hello and bye carry no block, a status-line reply keeps line 1, and the te CLI client stays JSON", async () => {
    const token = await hello("mail-block-quiet");
    expect((await call("POST", "/agent/claim/WS-0042", { token })).status).toBe(200);
    await ops().tell("WS-0042", "human", "hello there", {});

    // hello: `token …` stays the first line — the parse callers rely on holds
    const h = await call("POST", "/agent/hello", { body: { agent: "mail-block-quiet-2" } });
    expect(h.text).toMatch(/^token \S+/);

    // a status-line reply keeps its first line; the block sits under it
    const p = await call("POST", "/agent/pid", { token, body: { pid: 4321 } });
    const pl = p.text.split("\n");
    expect(pl[0]).toBe("pid 4321");
    expect(pl[1]).toMatch(/^MESSAGE FROM THE HUMAN \(M-\d+, normal\): hello there/);

    // the te CLI client (daemonApi) talks JSON to /api — a text block can
    // never leak there while this session has mail in flight
    process.env.TE_SESSION = token;
    try {
      const items = await daemonApi("GET", "/api/items", undefined, home);
      expect(Array.isArray(items)).toBe(true);
    } finally {
      delete process.env.TE_SESSION;
    }

    // bye stays clean — and delivers nothing for the ended session
    const b = await call("POST", "/agent/bye", { token });
    expect(b.text).toBe("bye\n");
  });

  it("advise is an HTTP-only call — named in the guide, guarded like every call, stored via ops", async () => {
    // TE-0362: the guide lists advise next to bye/pid; there is no MCP tool
    const guide = await call("GET", "/agent?role=coder");
    expect(guide.text).toMatch(/^ {2}advise\s/m);
    expect(guide.text).toContain("HTTP only");
    // sessionless → 401; bad args → a usage error, not an unknown-tool 404
    expect(
      (
        await call("POST", "/agent/advise/WS-0007", {
          body: { action: "hold", plain: "p", reason: "r", risk: "low" },
        })
      ).status,
    ).toBe(401);
    const t = await hello("advice-prober");
    const bad = await call("POST", "/agent/advise/WS-0007", { token: t, body: {} });
    expect(bad.status).toBe(400);
    expect(bad.text).toContain("advise");
    // WS-0007 is an unclaimed draft — `hold` is an action the human may take now
    const ok = await call("POST", "/agent/advise/WS-0007", {
      token: t,
      body: { action: "hold", plain: "hold it", reason: "scope is unclear", risk: "low" },
    });
    expect(ok.status).toBe(200);
    expect(ok.text.trim()).toBe("advised WS-0007: hold");
    expect(
      JSON.parse(readFileSync(join(plans, "advice", "test", "WS-0007.json"), "utf8")),
    ).toMatchObject({ item: "WS-0007", action: "hold", machine: "test" });
    // and the human reads it grouped under the recommended action
    const grouped = (await daemonApi("GET", "/api/advice", undefined, home)) as Record<
      string,
      Array<{ item: string }>
    >;
    expect(grouped.hold?.map((r) => r.item)).toContain("WS-0007");
  });
});

describe("opener-skill author endpoints (TE-0825)", () => {
  it("opener-text stores a valid submission, refuses a bad one and keeps the old text", async () => {
    const t = await hello("opener-author-test");
    // sessionless → 401
    expect(
      (await call("POST", "/agent/opener-text", { body: { purpose: "p", triggers: "t" } })).status,
    ).toBe(401);
    // an App-shaped name that is not an App → refused, old text untouched
    const bad = await call("POST", "/agent/opener-text", {
      token: t,
      body: { purpose: "uses ghost_app here", triggers: "Use for /te-ws." },
    });
    expect(bad.status).toBe(400);
    expect(bad.text).toContain("ghost_app");
    expect(bad.text).toContain("ERROR REFUSED");
    // a clean submission lands in the plans dir and re-renders the skill
    const ok = await call("POST", "/agent/opener-text", {
      token: t,
      body: {
        purpose: "Product work for the ws workspace.",
        triggers: "Use for /te-ws and when the user names ws.",
        example: "fix the map",
      },
    });
    expect(ok.status).toBe(200);
    expect(ok.text).toContain("opener text stored");
    const file = loadOpenerAuthor(plans);
    expect(file.agent?.purpose).toBe("Product work for the ws workspace.");
    expect(file.last_run?.result).toBe("ok");
    // the generated skill picked the authored text up — <teHome>/generated/skills
    const skill = readFileSync(
      join(home, ".teamengage", "generated", "skills", "te-ws", "SKILL.md"),
      "utf8",
    );
    expect(skill).toContain("Product work for the ws workspace.");
    expect(skill).toContain("## Example");
    expect(file.agent?.example).toBe("fix the map");
  });

  it("opener-miss records a wrong opening for the next run", async () => {
    const t = await hello("opener-miss-test");
    const bad = await call("POST", "/agent/opener-miss", { token: t, body: { words: "only words" } });
    expect(bad.status).toBe(400);
    const ok = await call("POST", "/agent/opener-miss", {
      token: t,
      body: { words: "the map thing", opened: "de_comm", correct: "de_cam" },
    });
    expect(ok.status).toBe(200);
    const file = loadOpenerAuthor(plans);
    expect(file.misses?.at(-1)).toMatchObject({
      words: "the map thing",
      opened: "de_comm",
      correct: "de_cam",
    });
  });

  it("opener-run answers with the run request and the last ledger line", async () => {
    const t = await hello("opener-run-test");
    const r = await call("POST", "/agent/opener-run", { token: t, body: {} });
    expect(r.status).toBe(200);
    // this ctx has no dispatchers — the endpoint reports that, not an error
    expect(r.text).toContain("no dispatcher");
    expect(r.text).toContain("last run:");
  });
});

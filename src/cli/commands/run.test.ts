import { describe, it, expect } from "vitest";
import { pickNext, agentName, promptFor, inboxEntries, parseDispatchFilter, runCmd, type RunState, type RunItem } from "./run.js";
import { RunConfig } from "../../core/model/workspace.js";
import { SYSTEM_CLOCK } from "../../core/clock/clock.js";
import { actorOfCommand, type AdmissionContext } from "../../core/dispatch/selector.js";

const cfg = (over: Partial<RunConfig> = {}) => RunConfig.parse({ coder: "devin -p --", reviewer: "claude -p", ...over });
const st = (over: Partial<RunState> = {}): RunState => ({
  running: new Map(),
  fixes: new Map(),
  tried: new Set(),
  started: 0,
  ...over,
});
const here = { holder: "devin", machine: "work" };
const item = (id: string, status: string, over: Partial<RunItem> = {}): RunItem => ({ id, status, title: id, ...over });

describe("pickNext", () => {
  it("reviews a fresh submission before starting new work", () => {
    const items = [item("A-1", "in_review", { claim: here }), item("A-2", "ready")];
    expect(pickNext(cfg(), st(), items, ["A-2"], "work")).toEqual({ id: "A-1", mode: "review" });
  });

  it("leaves review to the human when no reviewer is configured", () => {
    const items = [item("A-1", "in_review", { claim: here })];
    expect(pickNext(cfg({ reviewer: undefined }), st(), items, [], "work")).toBeUndefined();
  });

  it("never reviews work whose branch is on another machine", () => {
    const items = [item("A-1", "in_review", { claim: { holder: "x", machine: "home" } })];
    expect(pickNext(cfg(), st(), items, [], "work")).toBeUndefined();
  });

  it("sends an issues review back for a fix, up to fix_rounds", () => {
    const items = [item("A-1", "in_review", { claim: here, ai_review: { verdict: "issues" } })];
    expect(pickNext(cfg(), st(), items, [], "work")).toEqual({ id: "A-1", mode: "fix" });
    expect(pickNext(cfg(), st({ fixes: new Map([["A-1", 1]]) }), items, [], "work")).toBeUndefined();
  });

  it("an ok review is the human's (accept), not the run's", () => {
    const items = [item("A-1", "in_review", { claim: here, ai_review: { verdict: "ok" } })];
    expect(pickNext(cfg(), st(), items, [], "work")).toBeUndefined();
  });

  it("takes over an in_progress item whose holder session died", () => {
    const dead = { holder: "claude@work#aa11", machine: "work", dead: true };
    const items = [item("A-1", "in_progress", { claim: dead })];
    expect(pickNext(cfg(), st(), items, [], "work")).toEqual({ id: "A-1", mode: "takeover" });
    // a dead claim already rebound by hello (same agent name) stays a resume
    const same = { holder: "devin@work#bb22", machine: "work", dead: true };
    expect(pickNext(cfg(), st(), [item("A-2", "in_progress", { claim: same })], [], "work")).toEqual({ id: "A-2", mode: "resume" });
    // live holder, dead claim on another machine, tried — not picked
    expect(pickNext(cfg(), st(), [item("A-3", "in_progress", { claim: { ...dead, dead: false } })], [], "work")).toBeUndefined();
    expect(pickNext(cfg(), st(), [item("A-3b", "in_progress", { claim: { ...same, dead: false } })], [], "work")).toBeUndefined();
    expect(pickNext(cfg(), st(), [item("A-4", "in_progress", { claim: { ...dead, machine: "home" } })], [], "work")).toBeUndefined();
    expect(pickNext(cfg(), st({ tried: new Set(["A-1"]) }), items, [], "work")).toBeUndefined();
  });

  it("respects concurrency, running items, tried items, --max and a pending claim", () => {
    const ready = ["A-1", "A-2"];
    expect(pickNext(cfg(), st({ running: new Map([["A-1", "work"]]) }), [], ready, "work")).toBeUndefined();
    expect(pickNext(cfg({ concurrency: 2 }), st({ running: new Map([["A-1", "work"]]) }), [], ready, "work")).toEqual({ id: "A-2", mode: "work" });
    expect(pickNext(cfg(), st({ tried: new Set(["A-1"]) }), [], ready, "work")).toEqual({ id: "A-2", mode: "work" });
    expect(pickNext(cfg(), st({ started: 1 }), [], ready, "work", 1)).toBeUndefined();
    expect(pickNext(cfg({ concurrency: 3 }), st({ pendingClaim: "A-9" }), [], ready, "work")).toBeUndefined();
  });

  it("filters candidates by ID wildcard, plan subtree, and status suffix", () => {
    const plan = item("PL-1032", "ready", { type: "epic" });
    const planTask = item("MP-0005", "ready", { type: "task", parent: "PL-1032" });
    const seReview = item("SE-0102", "in_review", { claim: here });
    const seFix = item("SE-0103", "in_review", { claim: here, ai_review: { verdict: "issues" } });
    const otherReview = item("GL-0099", "in_review", { claim: here });
    const all = [plan, planTask, otherReview, seReview, seFix];
    const ready = ["GL-0001", "MP-0005"];

    const reviewFilter = parseDispatchFilter("SE-01xx:inreview");
    expect(pickNext(cfg(), st(), all, ready, "work", Infinity, undefined, reviewFilter)).toEqual({
      id: "SE-0102",
      mode: "review",
    });
    expect(
      pickNext(
        cfg({ concurrency: 2 }),
        st({ running: new Map([["SE-0102", "review"]]) }),
        [plan, planTask, otherReview, seFix],
        ready,
        "work",
        Infinity,
        undefined,
        reviewFilter,
      ),
    ).toEqual({
      id: "SE-0103",
      mode: "fix",
    });

    const planFilter = parseDispatchFilter("Plan PL-1032:ready");
    expect(pickNext(cfg(), st(), all, ready, "work", Infinity, undefined, planFilter)).toEqual({
      id: "MP-0005",
      mode: "work",
    });
  });

  it("applies admission gates: dispatch_blocked, max_attempts, takeover grace, minted resume, reviewer model", () => {
    const adm = (over: Partial<AdmissionContext> = {}): AdmissionContext => ({
      machine: "work",
      actors: [],
      clock: SYSTEM_CLOCK,
      maxAttempts: 5,
      fixRounds: 1,
      fixes: new Map(),
      mintedSessions: new Set(),
      isLive: () => false,
      takeoverGraceMs: 15 * 60_000,
      ...over,
    });
    // actors come from the configured commands, as run.ts builds them
    const pick = (
      items: RunItem[],
      ready: string[],
      context = adm(),
      config = cfg(),
    ) =>
      pickNext(config, st(), items, ready, "work", Infinity, undefined, undefined, {
        ...context,
        actors: context.actors.length
          ? context.actors
          : [
              ...(config.coder
                ? [actorOfCommand(config.coder, { machine: "work", role: "coder" })]
                : []),
              ...(config.reviewer
                ? [actorOfCommand(config.reviewer, { machine: "work", role: "reviewer" })]
                : []),
            ],
      });

    // a blocked item and an item at the attempt cap are skipped, not picked
    const gated = [
      item("A-1", "ready", { dispatch_blocked: { reason: "two failed runs", at: "2026-01-01T00:00:00Z" } }),
      item("A-2", "ready", { attempts: 5 }),
      item("A-3", "ready"),
    ];
    expect(pick(gated, ["A-1", "A-2", "A-3"])).toMatchObject({ id: "A-3", mode: "work" });
    // and every candidate is refused when all are gated
    expect(pick(gated.slice(0, 2), ["A-1", "A-2"])).toBeUndefined();

    // a just-dead claim waits out takeover_grace_after, an old one takes over
    const freshDead = {
      holder: "claude@work#aa11",
      machine: "work",
      dead: true,
      dead_since: new Date().toISOString(),
    };
    expect(pick([item("A-4", "in_progress", { claim: freshDead })], [])).toBeUndefined();
    const staleDead = { ...freshDead, dead_since: new Date(Date.now() - 60 * 60_000).toISOString() };
    expect(pick([item("A-4", "in_progress", { claim: staleDead })], [])).toMatchObject({
      id: "A-4",
      mode: "takeover",
    });

    // resume admits only holders this run minted; an unminted dead claim is takeover
    const mine = { holder: "devin@work#bb22", machine: "work", dead: true, dead_since: staleDead.dead_since };
    expect(pick([item("A-5", "in_progress", { claim: mine })], [])).toMatchObject({
      id: "A-5",
      mode: "takeover",
    });
    expect(
      pick([item("A-5", "in_progress", { claim: mine })], [], adm({ mintedSessions: new Set(["devin@work#bb22"]) })),
    ).toMatchObject({ id: "A-5", mode: "resume" });

    // a reviewer declaring the submitter's model is refused; another model passes
    const review = [item("A-6", "in_review", { claim: here, submitted_model: "swe-2-high" })];
    expect(pick(review, [], adm(), cfg({ reviewer: "claude -p --model swe-2-high" }))).toBeUndefined();
    expect(pick(review, [], adm(), cfg({ reviewer: "claude -p --model sonnet" }))).toMatchObject({
      id: "A-6",
      mode: "review",
    });
  });

  it("runCmd rejects invalid --filter syntax with exit code 2", async () => {
    const { mkdtempSync, writeFileSync, rmSync, mkdirSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const tempHome = mkdtempSync(join(tmpdir(), "te-run-filter-"));
    try {
      mkdirSync(join(tempHome, ".teamengage"), { recursive: true });
      writeFileSync(
        join(tempHome, ".teamengage", "machine.yaml"),
        'name: test\nrun:\n  coder: "echo"\n',
      );
      const code = await runCmd(["--dry-run", "--filter", "SE-01*:done"], tempHome);
      expect(code).toBe(2);
    } finally {
      rmSync(tempHome, { recursive: true, force: true });
    }
  });
});

describe("helpers", () => {
  it("names the agent after its command", () => {
    expect(agentName("devin -p --model swe-2-high --")).toBe("devin");
    expect(agentName("/usr/local/bin/claude -p")).toBe("claude");
    expect(agentName("~/bin/swift.sh 1")).toBe("swift");
    // a configured name carrying @<machine> or #hex is cut, not merged (TE-0193)
    expect(agentName("devin@mhefnyDT")).toBe("devin");
    expect(agentName("devin@mhefnyDT#828f -p")).toBe("devin");
  });

  it("prompts carry the id, the protocol url and the one-line reply", () => {
    const p = promptFor("fix", "GL-7", "devin", "http://127.0.0.1:4747");
    expect(p).toContain("te-work");
    expect(p).toContain("takeover");
    expect(p).toContain("http://127.0.0.1:4747/agent");
    expect(promptFor("review", "GL-7", "claude", "http://x")).toContain('"GL-7 ok"');
  });

  it("inbox entries are keyed by kind and id", () => {
    const m = inboxEntries({
      drafts: ["A-3"],
      questions: [{ id: "A-1", question: { text: "which port?" } }],
      reviews: ["A-2"],
      claims: [],
      drop_flags: [],
    });
    expect([...m.keys()]).toEqual(["q:A-1", "r:A-2", "d:A-3"]);
    expect(m.get("q:A-1")).toBe("A-1 asks: which port?");
  });
});

// TE-0519: te run must hand the agent the daemon's own base URL as TE_URL,
// the same contract dispatch uses — a fake daemon on a random port proves it.
describe("runCmd spawn env", () => {
  it("exports the bound daemon URL as TE_URL to the spawned agent", async () => {
    const { createServer } = await import("node:http");
    const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { ensureDaemonDeps } = await import("../client.js");

    const tempHome = mkdtempSync(join(tmpdir(), "te-run-teurl-"));
    const wsRoot = join(tempHome, "wsroot");
    mkdirSync(wsRoot, { recursive: true });
    const outFile = join(tempHome, "env.out");
    const agentScript = join(tempHome, "agent.sh");
    writeFileSync(
      agentScript,
      ["#!/usr/bin/env bash", '{ echo "te_url=$TE_URL"; echo "item=$TE_ITEM"; } > "$1"', "exit 0"].join("\n"),
      { mode: 0o755 },
    );
    mkdirSync(join(tempHome, ".teamengage"), { recursive: true });
    writeFileSync(
      join(tempHome, ".teamengage", "machine.yaml"),
      `name: test\nrun:\n  coder: "${agentScript} ${outFile}"\n`,
    );

    const item = { id: "RUN-0001", status: "ready", title: "RUN-0001" };
    let nextServed = false;
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const json = (body: unknown, status = 200) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (req.method === "GET" && url.pathname === "/api/workspace") {
        return json({ name: "ws", root: wsRoot, machine: "test", autonomy: "solo" });
      }
      if (req.method === "GET" && url.pathname === "/api/handoff") return json({ behind: 0 });
      if (req.method === "GET" && url.pathname === "/api/items") return json([item]);
      if (req.method === "GET" && url.pathname === "/api/next") {
        const first = !nextServed;
        nextServed = true;
        return json(first ? [{ meta: { id: item.id } }] : []);
      }
      if (req.method === "GET" && url.pathname === "/api/sessions") return json([]);
      if (req.method === "POST" && url.pathname === "/agent/hello") {
        res.writeHead(200, { "content-type": "text/plain" });
        return res.end("token tok-run\nsession s-run\n");
      }
      if (req.method === "POST" && (url.pathname === "/agent/pid" || url.pathname === "/agent/bye")) {
        return json({});
      }
      return json({ error: "not_found", message: url.pathname }, 404);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    const oldRunning = ensureDaemonDeps.runningDaemon;
    ensureDaemonDeps.runningDaemon = async () => ({
      pid: process.pid,
      port,
      token: "tok-api",
      started: new Date().toISOString(),
    });
    try {
      const code = await runCmd([], tempHome);
      expect(code).toBe(0);
      const deadline = Date.now() + 8000;
      for (;;) {
        try {
          if (readFileSync(outFile, "utf8").includes("te_url=")) break;
        } catch {
          /* not written yet */
        }
        if (Date.now() > deadline) throw new Error("agent never recorded TE_URL");
        await new Promise((r) => setTimeout(r, 50));
      }
      const env = readFileSync(outFile, "utf8");
      expect(env).toContain(`te_url=http://127.0.0.1:${port}`);
      expect(env).toContain("item=RUN-0001");
    } finally {
      ensureDaemonDeps.runningDaemon = oldRunning;
      server.close();
      rmSync(tempHome, { recursive: true, force: true });
    }
  }, 30_000);
});

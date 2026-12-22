import { describe, it, expect } from "vitest";
import {
  pickNext,
  agentName,
  promptFor,
  inboxEntries,
  parseDispatchFilter,
  runCmd,
  runCommandActors,
  runSetupCheck,
  devinScopeProblems,
  markdownTaskFileCount,
  type RunState,
  type RunItem,
} from "./run.js";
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

  it("selects the same ordered tiered coder command the dispatcher selects for the item", () => {
    const config = RunConfig.parse({
      coder: [
        { command: "opus -p", tier: "heavy" },
        { command: "swe -p", tier: "heavy" },
        { command: "flash -p", tier: "standard" },
      ],
      reviewer: "claude -p",
    });
    const { actors, actorCommands } = runCommandActors(config, "work");
    const admission: AdmissionContext = {
      machine: "work",
      actors,
      clock: SYSTEM_CLOCK,
      maxAttempts: 5,
      fixRounds: 1,
      fixes: new Map(),
      mintedSessions: new Set(),
      isLive: () => false,
      takeoverGraceMs: 15 * 60_000,
    };
    const pickFor = (id: string, tier: string) =>
      pickNext(
        config,
        st(),
        [item(id, "ready", { tier })],
        [id],
        "work",
        Infinity,
        undefined,
        undefined,
        admission,
      );

    const heavy = pickFor("A-7", "heavy");
    const standard = pickFor("A-8", "standard");
    expect(heavy?.actor).toBeTruthy();
    expect(standard?.actor).toBeTruthy();
    expect(actorCommands.get(heavy!.actor!)).toBe("opus -p");
    expect(actorCommands.get(standard!.actor!)).toBe("flash -p");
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


async function captureStdout(fn: () => Promise<number>): Promise<{ code: number; text: string }> {
  const chunks: string[] = [];
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: unknown) => (chunks.push(String(chunk)), true)) as typeof process.stdout.write;
  try {
    return { code: await fn(), text: chunks.join("") };
  } finally {
    process.stdout.write = original;
  }
}

describe("first-task readiness", () => {
  const ws = { name: "ws", root: "/tmp/definitely-missing-te-ws", machine: "work", autonomy: "strict" };

  it("reports an absent coder, a missing executable, manual review and a same-model reviewer", async () => {
    const absent = runSetupCheck(RunConfig.parse({}), ws);
    expect(absent.problems.join("\n")).toContain("coder is not configured");
    expect(absent.problems.join("\n")).toContain("machine.yaml");
    expect(absent.problems.join("\n")).toContain("workspace root");
    expect(absent.notes.join("\n")).toContain("manual review");

    const missing = runSetupCheck(RunConfig.parse({ coder: "definitely-missing-te-agent" }), ws);
    expect(missing.problems.join("\n")).toContain("is not on PATH");
    expect(missing.problems.join("\n")).toContain("fix run.coder");

    const conflict = runSetupCheck(
      RunConfig.parse({ coder: "echo --model same-model", reviewer: "echo --model same-model" }),
      ws,
    );
    expect(conflict.problems.join("\n")).toContain("same model family");
    expect(conflict.problems.join("\n")).toContain("different model family");

    const familyConflict = runSetupCheck(
      RunConfig.parse({ coder: "echo --model swe-2-flash-medium", reviewer: "echo --model swe-2-high" }),
      ws,
    );
    expect(familyConflict.problems.join("\n")).toContain("same model family");
    expect(familyConflict.problems.join("\n")).toContain("swe-2-flash-medium");
    expect(familyConflict.problems.join("\n")).toContain("swe-2-high");

    const constrained = { ...ws, review_models: { deep: "deep-model", quick: "quick-model" } };
    const mismatch = runSetupCheck(
      RunConfig.parse({ coder: "echo --model coder-model", reviewer: "echo --model other-model" }),
      constrained,
    );
    expect(mismatch.problems.join("\n")).toContain("workspace review_models");
    expect(mismatch.problems.join("\n")).toContain("fix run.reviewer or review_models");
  });

  it("reports a workspace root without workspace configuration", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const root = mkdtempSync(join(tmpdir(), "te-run-invalid-ws-"));
    try {
      const check = runSetupCheck(RunConfig.parse({ coder: "echo" }), { ...ws, root });
      expect(check.problems.join("\n")).toContain("workspace configuration");
      expect(check.problems.join("\n")).toContain("te validate --ws ws");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reports missing Devin write scope without installing it", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const root = mkdtempSync(join(tmpdir(), "te-run-scope-"));
    try {
      mkdirSync(join(root, ".teamengage"), { recursive: true });
      writeFileSync(join(root, ".teamengage", "workspace.yaml"), "name: ws\nprefix: WS\n");
      const problems = devinScopeProblems({ name: "ws", root });
      expect(problems.join("\n")).toContain("Devin write scope is not installed");
      expect(problems.join("\n")).toContain("te devin-scope --install");
      expect(existsSync(join(root, ".devin", "config.local.json"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("counts markdown task files without counting instruction files or simple companions twice", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const root = mkdtempSync(join(tmpdir(), "te-run-tasks-"));
    try {
      writeFileSync(join(root, "AGENTS.md"), "rules\n");
      writeFileSync(join(root, "CLAUDE.md"), "@AGENTS.md\n");
      writeFileSync(join(root, "README.md"), "readme\n");
      writeFileSync(join(root, "TASK-001-first.md"), "# First\n");
      writeFileSync(join(root, "TASK-001-first.simple.md"), "plain\n");
      mkdirSync(join(root, "part"), { recursive: true });
      writeFileSync(join(root, "part", "TASK-002-second.md"), "# Second\n");
      expect(markdownTaskFileCount(root)).toBe(2);
      expect(markdownTaskFileCount(root, ["part/**"])).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("names the explicit item, its inputs and paths, and starts no agent", async () => {
    const { createServer } = await import("node:http");
    const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { ensureDaemonDeps } = await import("../client.js");

    const tempHome = mkdtempSync(join(tmpdir(), "te-run-ready-"));
    const wsRoot = join(tempHome, "wsroot");
    mkdirSync(join(wsRoot, ".teamengage"), { recursive: true });
    writeFileSync(join(wsRoot, ".teamengage", "workspace.yaml"), "name: ws\nprefix: WS\nmode: overlay\n");
    const marker = join(tempHome, "agent-started");
    const agentScript = join(tempHome, "agent.sh");
    const reviewerScript = join(tempHome, "reviewer.sh");
    writeFileSync(agentScript, `#!/usr/bin/env bash\necho started > "${marker}"\n`, { mode: 0o755 });
    writeFileSync(reviewerScript, `#!/usr/bin/env bash\necho started > "${marker}"\n`, { mode: 0o755 });
    mkdirSync(join(tempHome, ".teamengage"), { recursive: true });
    const machineYaml = join(tempHome, ".teamengage", "machine.yaml");
    writeFileSync(
      machineYaml,
      `name: test\nrun:\n  coder: "${agentScript} --model coder-model"\n  reviewer: "${reviewerScript} --model reviewer-model"\n`,
    );
    const machineBefore = readFileSync(machineYaml, "utf8");

    const item = {
      id: "RUN-0001",
      status: "ready",
      title: "first task",
      targets: ["@repo:src/index.ts"],
    };
    let helloCalls = 0;
    let handoffCalls = 0;
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const json = (body: unknown, status = 200) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (req.method === "GET" && url.pathname === "/api/workspace") {
        return json({ name: "ws", root: wsRoot, machine: "test", autonomy: "strict" });
      }
      if (req.method === "GET" && url.pathname === "/api/handoff") {
        handoffCalls++;
        return json({ behind: 0 });
      }
      if (req.method === "GET" && url.pathname === "/api/items") return json([item]);
      if (req.method === "GET" && url.pathname === "/api/next") return json([{ meta: { id: item.id } }]);
      if (req.method === "GET" && url.pathname === "/api/sessions") return json([]);
      if (req.method === "POST" && url.pathname === "/agent/hello") {
        helloCalls++;
        return json({}, 500);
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
      const out = await captureStdout(() => runCmd(["--dry-run", "--filter", "RUN-0001"], tempHome));
      expect(out.code).toBe(0);
      expect(out.text).toContain("readiness for ws on test");
      expect(out.text).toContain(`workspace: ws · task folder ${wsRoot}`);
      expect(out.text).toContain("coder: agent (model coder-model)");
      expect(out.text).toContain("reviewer: reviewer (model reviewer-model) — automatic review");
      expect(out.text).toContain("first runnable: RUN-0001");
      expect(out.text).toContain("TE_ITEM=RUN-0001");
      expect(out.text).toContain(`working directory ${wsRoot}`);
      expect(out.text).toContain("target locks: @repo:src/index.ts");
      expect(out.text).toContain("does not prove the agent can sign in");
      expect(helloCalls).toBe(0);
      expect(handoffCalls).toBe(0);
      expect(existsSync(marker)).toBe(false);
      expect(readFileSync(machineYaml, "utf8")).toBe(machineBefore);
      expect(existsSync(join(tempHome, ".teamengage", "runs"))).toBe(false);
    } finally {
      ensureDaemonDeps.runningDaemon = oldRunning;
      server.close();
      rmSync(tempHome, { recursive: true, force: true });
    }
  }, 30_000);

  it("selects the same ordered reviewer as the dispatcher for the same item", async () => {
    const { createServer } = await import("node:http");
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { ensureDaemonDeps } = await import("../client.js");

    const tempHome = mkdtempSync(join(tmpdir(), "te-run-reviewer-order-"));
    const wsRoot = join(tempHome, "wsroot");
    mkdirSync(join(wsRoot, ".teamengage"), { recursive: true });
    writeFileSync(join(wsRoot, ".teamengage", "workspace.yaml"), "name: ws\nprefix: WS\nmode: overlay\n");
    const script = (name: string) => {
      const path = join(tempHome, name);
      writeFileSync(path, "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
      return path;
    };
    const coder = `${script("coder-agent")} --model gemini-3-pro`;
    const sonnet = `${script("sonnet-review")} --model claude-sonnet-5-6`;
    const swe = `${script("swe-review")} --model swe-2-1-high`;
    mkdirSync(join(tempHome, ".teamengage"), { recursive: true });
    writeFileSync(
      join(tempHome, ".teamengage", "machine.yaml"),
      `name: test\nrun:\n  coder: ${JSON.stringify(coder)}\n  reviewer:\n    - ${JSON.stringify(sonnet)}\n    - ${JSON.stringify(swe)}\n`,
    );

    let submittedModel = "swe-2-flash-medium";
    const reviewItem = () => ({
      id: "RUN-0002",
      status: "in_review",
      title: "review me",
      submitted_model: submittedModel,
      claim: { holder: "author@test#aa11", machine: "test" },
    });
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const json = (body: unknown, status = 200) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (req.method === "GET" && url.pathname === "/api/workspace") {
        return json({ name: "ws", root: wsRoot, machine: "test", autonomy: "strict" });
      }
      if (req.method === "GET" && url.pathname === "/api/items") return json([reviewItem()]);
      if (req.method === "GET" && url.pathname === "/api/next") return json([]);
      if (req.method === "GET" && url.pathname === "/api/sessions") return json([]);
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
      const sweWork = await captureStdout(() => runCmd(["--dry-run", "--filter", "RUN-0002"], tempHome));
      expect(sweWork.code).toBe(0);
      expect(sweWork.text).toContain('would review RUN-0002 "review me" with sonnet-review');

      submittedModel = "claude-sonnet-5-6";
      const sonnetWork = await captureStdout(() => runCmd(["--dry-run", "--filter", "RUN-0002"], tempHome));
      expect(sonnetWork.code).toBe(0);
      expect(sonnetWork.text).toContain('would review RUN-0002 "review me" with swe-review');
    } finally {
      ensureDaemonDeps.runningDaemon = oldRunning;
      server.close();
      rmSync(tempHome, { recursive: true, force: true });
    }
  }, 30_000);

  it("uses workspace.yaml reviewer entries before machine.yaml, in the dispatcher's order", async () => {
    const { createServer } = await import("node:http");
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { ensureDaemonDeps } = await import("../client.js");

    const tempHome = mkdtempSync(join(tmpdir(), "te-run-workspace-reviewers-"));
    const wsRoot = join(tempHome, "wsroot");
    mkdirSync(join(wsRoot, ".teamengage"), { recursive: true });
    const script = (name: string) => {
      const path = join(tempHome, name);
      writeFileSync(path, "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
      return path;
    };
    const coder = `${script("coder-agent")} --model gemini-3-pro`;
    const workspaceSonnet = `${script("workspace-sonnet-review")} --model claude-sonnet-5-6`;
    const workspaceSwe = `${script("workspace-swe-review")} --model swe-2-1-high`;
    const machineReviewer = `${script("machine-review")} --model gemini-3-flash`;
    writeFileSync(
      join(wsRoot, ".teamengage", "workspace.yaml"),
      `name: ws\nprefix: WS\nmode: overlay\ndispatch:\n  agents:\n    - role: reviewer\n      command: ${JSON.stringify(workspaceSonnet)}\n    - role: reviewer\n      command: ${JSON.stringify(workspaceSwe)}\n`,
    );
    mkdirSync(join(tempHome, ".teamengage"), { recursive: true });
    writeFileSync(
      join(tempHome, ".teamengage", "machine.yaml"),
      `name: test\nrun:\n  coder: ${JSON.stringify(coder)}\n  reviewer: ${JSON.stringify(machineReviewer)}\n`,
    );

    let submittedModel = "swe-2-flash-medium";
    const reviewItem = () => ({
      id: "RUN-0003",
      status: "in_review",
      title: "review me",
      submitted_model: submittedModel,
      claim: { holder: "author@test#aa11", machine: "test" },
    });
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const json = (body: unknown, status = 200) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (req.method === "GET" && url.pathname === "/api/workspace") {
        return json({ name: "ws", root: wsRoot, machine: "test", autonomy: "strict" });
      }
      if (req.method === "GET" && url.pathname === "/api/items") return json([reviewItem()]);
      if (req.method === "GET" && url.pathname === "/api/next") return json([]);
      if (req.method === "GET" && url.pathname === "/api/sessions") return json([]);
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
      const first = await captureStdout(() => runCmd(["--dry-run", "--filter", "RUN-0003"], tempHome));
      expect(first.code).toBe(0);
      expect(first.text).toContain('would review RUN-0003 "review me" with workspace-sonnet-review');
      expect(first.text).not.toContain("machine-review");

      submittedModel = "claude-sonnet-5-6";
      const backup = await captureStdout(() => runCmd(["--dry-run", "--filter", "RUN-0003"], tempHome));
      expect(backup.code).toBe(0);
      expect(backup.text).toContain('would review RUN-0003 "review me" with workspace-swe-review');
      expect(backup.text).not.toContain("machine-review");
    } finally {
      ensureDaemonDeps.runningDaemon = oldRunning;
      server.close();
      rmSync(tempHome, { recursive: true, force: true });
    }
  }, 30_000);

  it("selects the dispatcher's reviewer command for the same workspace item", async () => {
    const { execFileSync } = await import("node:child_process");
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { ensureDaemonDeps } = await import("../client.js");
    const { resolveWorkspace } = await import("../../core/config/config.js");
    const { commandModel } = await import("../../core/dispatch/selector.js");
    const { Dispatcher } = await import("../../daemon/dispatch/dispatch.js");
    const { SessionRegistry } = await import("../../daemon/sessions/sessions.js");
    const { PlansStore } = await import("../../daemon/store/store.js");

    const comparePick = async (submittedModel: string, backupWins: boolean) => {
      const tempHome = mkdtempSync(join(tmpdir(), "te-run-dispatch-compare-"));
      try {
        const wsRoot = join(tempHome, "wsroot");
        const plans = join(wsRoot, ".teamengage");
        mkdirSync(join(plans, "items", "WS"), { recursive: true });
        const script = (name: string) => {
          const path = join(tempHome, name);
          writeFileSync(path, "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
          return path;
        };
        const coder = `${script("coder-agent")} --model gemini-3-pro`;
        const workspaceFirst = `${script("workspace-first-review")} --model claude-sonnet-5-6`;
        const workspaceBackup = `${script("workspace-backup-review")} --model swe-2-1-high`;
        const machineReviewer = `${script("machine-fallback-review")} --model gemini-3-flash`;
        const expectedCommand = backupWins ? workspaceBackup : workspaceFirst;
        const configured = [workspaceFirst, workspaceBackup, machineReviewer];
        mkdirSync(join(tempHome, ".teamengage"), { recursive: true });
        writeFileSync(
          join(tempHome, ".teamengage", "machine.yaml"),
          `name: test\nrun:\n  coder: ${JSON.stringify(coder)}\n  reviewer: ${JSON.stringify(machineReviewer)}\n`,
        );
        writeFileSync(join(tempHome, ".teamengage", "workspaces.yaml"), `workspaces:\n  ws:\n    root: ${wsRoot}\n`);
        writeFileSync(
          join(plans, "workspace.yaml"),
          `name: ws\nprefix: WS\nresources:\n  self: { kind: git, path: ., worktree: false }\ndispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n  agents:\n    - { role: reviewer, command: ${JSON.stringify(workspaceFirst)} }\n    - { role: reviewer, command: ${JSON.stringify(workspaceBackup)} }\n`,
        );
        writeFileSync(
          join(plans, "items", "WS", "WS-0001.md"),
          `---\nid: WS-0001\ntype: task\ntitle: compare reviewer pick\nstatus: in_review\nsubmitted_model: ${submittedModel}\nversion: 1\n---\n\n## Summary\nx\n`,
        );
        mkdirSync(join(plans, "claims"), { recursive: true });
        writeFileSync(
          join(plans, "claims", "WS-0001.yaml"),
          `item: WS-0001\nholder: author@test#aa11\nactor: agent\nmachine: test\ntargets: []\nclaimed_at: ${new Date().toISOString()}\nlast_seen: ${new Date().toISOString()}\n`,
        );
        execFileSync("git", ["init", "-b", "main"], { cwd: plans });
        execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
        execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
        execFileSync("git", ["add", "-A"], { cwd: plans });
        execFileSync("git", ["commit", "-m", "init"], { cwd: plans });

        const loaded = resolveWorkspace(wsRoot, { home: tempHome });
        const store = new PlansStore(loaded, "test");
        await store.init();
        const runtime = { ws: loaded, store };
        const sessions = new SessionRegistry("test");
        const dispatcher = new Dispatcher(runtime, sessions, tempHome);
        const dispatchPick = dispatcher.report().next.find((pick) => pick.id === "WS-0001");
        const dispatchCommand = configured.find(
          (command) => agentName(command) === dispatchPick?.agent && commandModel(command) === dispatchPick?.model,
        );
        expect(dispatchCommand).toBe(expectedCommand);

        const oldRunning = ensureDaemonDeps.runningDaemon;
        ensureDaemonDeps.runningDaemon = async () => undefined;
        try {
          const out = await captureStdout(() => runCmd(["--dry-run", "--filter", "WS-0001"], tempHome));
          expect(out.code).toBe(0);
          const runCommand = configured.find((command) => out.text.includes(`with ${agentName(command)}`));
          expect(runCommand).toBe(expectedCommand);
          expect(runCommand).toBe(dispatchCommand);
        } finally {
          ensureDaemonDeps.runningDaemon = oldRunning;
        }
      } finally {
        rmSync(tempHome, { recursive: true, force: true });
      }
    };

    await comparePick("gemini-3-pro", false);
    await comparePick("claude-sonnet-5-6", true);
  }, 30_000);

  it("reads a registered workspace without starting the daemon", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { ensureDaemonDeps } = await import("../client.js");

    const tempHome = mkdtempSync(join(tmpdir(), "te-run-offline-"));
    const wsRoot = join(tempHome, "wsroot");
    const plans = join(wsRoot, ".teamengage");
    mkdirSync(join(plans, "items", "WS"), { recursive: true });
    writeFileSync(join(plans, "workspace.yaml"), "name: ws\nprefix: WS\nmode: overlay\n");
    writeFileSync(
      join(plans, "items", "WS", "WS-0001.md"),
      "---\nid: WS-0001\ntype: task\ntitle: offline first\nstatus: ready\ntargets: [\"@repo:src/index.ts\"]\nversion: 1\n---\n\n## Summary\noffline first\n",
    );
    mkdirSync(join(tempHome, ".teamengage"), { recursive: true });
    writeFileSync(join(tempHome, ".teamengage", "machine.yaml"), 'name: test\nrun:\n  coder: "echo"\n');
    writeFileSync(join(tempHome, ".teamengage", "workspaces.yaml"), `workspaces:\n  ws:\n    root: ${wsRoot}\n`);
    const machineBefore = readFileSync(join(tempHome, ".teamengage", "machine.yaml"), "utf8");
    const registryBefore = readFileSync(join(tempHome, ".teamengage", "workspaces.yaml"), "utf8");
    const workspaceBefore = readFileSync(join(plans, "workspace.yaml"), "utf8");

    let spawns = 0;
    const oldRunning = ensureDaemonDeps.runningDaemon;
    const oldSpawn = ensureDaemonDeps.spawnDaemon;
    ensureDaemonDeps.runningDaemon = async () => undefined;
    ensureDaemonDeps.spawnDaemon = () => {
      spawns++;
      return undefined;
    };
    try {
      const out = await captureStdout(() => runCmd(["--dry-run", "--filter", "WS-0001"], tempHome));
      expect(out.code).toBe(0);
      expect(out.text).toContain("readiness for ws on test");
      expect(out.text).toContain("no daemon was running");
      expect(out.text).toContain("first runnable: WS-0001");
      expect(out.text).toContain("target locks: @repo:src/index.ts");
      expect(spawns).toBe(0);
      expect(readFileSync(join(tempHome, ".teamengage", "machine.yaml"), "utf8")).toBe(machineBefore);
      expect(readFileSync(join(tempHome, ".teamengage", "workspaces.yaml"), "utf8")).toBe(registryBefore);
      expect(readFileSync(join(plans, "workspace.yaml"), "utf8")).toBe(workspaceBefore);
      expect(existsSync(join(tempHome, ".teamengage", "daemon.json"))).toBe(false);
      expect(existsSync(join(tempHome, ".teamengage", "runs"))).toBe(false);
    } finally {
      ensureDaemonDeps.runningDaemon = oldRunning;
      ensureDaemonDeps.spawnDaemon = oldSpawn;
      rmSync(tempHome, { recursive: true, force: true });
    }
  }, 30_000);

  it("reports an invalid offline workspace before any task action and starts no daemon", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { ensureDaemonDeps } = await import("../client.js");

    const tempHome = mkdtempSync(join(tmpdir(), "te-run-invalid-offline-"));
    const wsRoot = join(tempHome, "wsroot");
    mkdirSync(wsRoot, { recursive: true });
    mkdirSync(join(tempHome, ".teamengage"), { recursive: true });
    writeFileSync(join(tempHome, ".teamengage", "machine.yaml"), 'name: test\nrun:\n  coder: "echo"\n');
    writeFileSync(join(tempHome, ".teamengage", "workspaces.yaml"), `workspaces:\n  ws:\n    root: ${wsRoot}\n`);

    let spawns = 0;
    const oldRunning = ensureDaemonDeps.runningDaemon;
    const oldSpawn = ensureDaemonDeps.spawnDaemon;
    ensureDaemonDeps.runningDaemon = async () => undefined;
    ensureDaemonDeps.spawnDaemon = () => {
      spawns++;
      return undefined;
    };
    try {
      const out = await captureStdout(() => runCmd(["--dry-run"], tempHome));
      expect(out.code).toBe(1);
      expect(out.text).toContain("workspace configuration");
      expect(out.text).toContain("repair the workspace root problem");
      expect(out.text).not.toContain("TASK-001-introduce-the-project.md");
      expect(out.text).not.toContain("te import");
      expect(spawns).toBe(0);
    } finally {
      ensureDaemonDeps.runningDaemon = oldRunning;
      ensureDaemonDeps.spawnDaemon = oldSpawn;
      rmSync(tempHome, { recursive: true, force: true });
    }
  }, 30_000);

  it("names import as the next step when markdown tasks wait without records", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { ensureDaemonDeps } = await import("../client.js");

    const tempHome = mkdtempSync(join(tmpdir(), "te-run-unimported-"));
    const wsRoot = join(tempHome, "wsroot");
    mkdirSync(join(wsRoot, ".teamengage"), { recursive: true });
    writeFileSync(join(wsRoot, ".teamengage", "workspace.yaml"), "name: ws\nprefix: WS\nmode: overlay\n");
    writeFileSync(join(wsRoot, "TASK-001-first.md"), "# First\n\nDo one small thing.\n");
    mkdirSync(join(tempHome, ".teamengage"), { recursive: true });
    writeFileSync(join(tempHome, ".teamengage", "machine.yaml"), 'name: test\nrun:\n  coder: "echo"\n');
    writeFileSync(join(tempHome, ".teamengage", "workspaces.yaml"), `workspaces:\n  ws:\n    root: ${wsRoot}\n`);

    const oldRunning = ensureDaemonDeps.runningDaemon;
    ensureDaemonDeps.runningDaemon = async () => undefined;
    try {
      const out = await captureStdout(() => runCmd(["--dry-run"], tempHome));
      expect(out.code).toBe(0);
      expect(out.text).toContain("1 markdown task file(s) wait for import");
      expect(out.text).toContain("te import");
      expect(out.text).not.toContain("task folder is empty");
    } finally {
      ensureDaemonDeps.runningDaemon = oldRunning;
      rmSync(tempHome, { recursive: true, force: true });
    }
  }, 30_000);

  it("an empty workspace gets a starter-task instruction, not an approval instruction", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { ensureDaemonDeps } = await import("../client.js");

    const tempHome = mkdtempSync(join(tmpdir(), "te-run-empty-"));
    const wsRoot = join(tempHome, "wsroot");
    mkdirSync(join(wsRoot, ".teamengage"), { recursive: true });
    writeFileSync(join(wsRoot, ".teamengage", "workspace.yaml"), "name: ws\nprefix: WS\nmode: overlay\n");
    mkdirSync(join(tempHome, ".teamengage"), { recursive: true });
    writeFileSync(join(tempHome, ".teamengage", "machine.yaml"), 'name: test\nrun:\n  coder: "echo"\n');
    writeFileSync(join(tempHome, ".teamengage", "workspaces.yaml"), `workspaces:\n  ws:\n    root: ${wsRoot}\n`);

    let spawns = 0;
    const oldRunning = ensureDaemonDeps.runningDaemon;
    const oldSpawn = ensureDaemonDeps.spawnDaemon;
    ensureDaemonDeps.runningDaemon = async () => undefined;
    ensureDaemonDeps.spawnDaemon = () => {
      spawns++;
      return undefined;
    };
    try {
      const out = await captureStdout(() => runCmd(["--dry-run"], tempHome));
      expect(out.code).toBe(0);
      expect(out.text).toContain("reviewer: you — manual review");
      expect(out.text).toContain("workspace has no task records");
      expect(out.text).toContain("task folder is empty");
      expect(out.text).toContain("TASK-001-introduce-the-project.md");
      expect(out.text).toContain("approve the real ID it prints");
      expect(out.text).not.toContain("te approve");
      expect(spawns).toBe(0);
    } finally {
      ensureDaemonDeps.runningDaemon = oldRunning;
      ensureDaemonDeps.spawnDaemon = oldSpawn;
      rmSync(tempHome, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("helpers", () => {
  it("names the agent after its command", () => {
    expect(agentName("devin -p --model swe-2-high --")).toBe("devin");
    expect(agentName("/usr/local/bin/claude -p")).toBe("claude");
    expect(agentName("~/bin/swift.sh 1")).toBe("swift");
    // a configured name carrying @<machine> or #hex is cut, not merged (TE-0193)
    expect(agentName("devin@myDesk")).toBe("devin");
    expect(agentName("devin@myDesk#828f -p")).toBe("devin");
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

describe("runCmd hello model", () => {
  const helloBodyFor = async (coderArgs: string): Promise<Record<string, unknown>> => {
    const { createServer } = await import("node:http");
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { ensureDaemonDeps } = await import("../client.js");

    const tempHome = mkdtempSync(join(tmpdir(), "te-run-hello-model-"));
    const wsRoot = join(tempHome, "wsroot");
    mkdirSync(wsRoot, { recursive: true });
    const agentScript = join(tempHome, "agent.sh");
    writeFileSync(agentScript, "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
    mkdirSync(join(tempHome, ".teamengage"), { recursive: true });
    const command = `${agentScript}${coderArgs ? ` ${coderArgs}` : ""}`;
    writeFileSync(join(tempHome, ".teamengage", "machine.yaml"), `name: test\nrun:\n  coder: "${command}"\n`);

    const item = { id: "RUN-0001", status: "ready", title: "RUN-0001" };
    let nextServed = false;
    let body: Record<string, unknown> | undefined;
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const json = (response: unknown, status = 200) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(response));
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
        const chunks: Buffer[] = [];
        req.on("data", (chunk) => chunks.push(chunk as Buffer));
        req.on("end", () => {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
          res.writeHead(200, { "content-type": "text/plain" });
          res.end("token tok-run\nsession s-run\n");
        });
        return;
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
      expect(body).toBeDefined();
      return body!;
    } finally {
      ensureDaemonDeps.runningDaemon = oldRunning;
      server.close();
      rmSync(tempHome, { recursive: true, force: true });
    }
  };

  it("passes the coder command's --model in the hello body", async () => {
    const body = await helloBodyFor("--model coder-model");
    expect(body).toMatchObject({
      agent: "agent",
      role: "coder",
      label: "RUN-0001",
      model: "coder-model",
    });
  });

  it("leaves the model field out when the coder command declares none", async () => {
    const body = await helloBodyFor("");
    expect(body).toMatchObject({
      agent: "agent",
      role: "coder",
      label: "RUN-0001",
    });
    expect(body).not.toHaveProperty("model");
  });

  it("opens the live review with the first permitted backup reviewer's command and model (TE-0872)", async () => {
    const { createServer } = await import("node:http");
    const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { ensureDaemonDeps } = await import("../client.js");

    const tempHome = mkdtempSync(join(tmpdir(), "te-run-reviewer-backup-"));
    const wsRoot = join(tempHome, "wsroot");
    mkdirSync(wsRoot, { recursive: true });
    const script = (name: string) => {
      const path = join(tempHome, name);
      writeFileSync(path, `#!/usr/bin/env bash\necho ${name} >> ${join(tempHome, "started.txt")}\nexit 0\n`, {
        mode: 0o755,
      });
      return path;
    };
    const coder = `${script("coder-agent")} --model gemini-3-pro`;
    const sonnet = `${script("sonnet-review")} --model claude-sonnet-5-6`;
    const swe = `${script("swe-review")} --model swe-2-1-high`;
    mkdirSync(join(tempHome, ".teamengage"), { recursive: true });
    writeFileSync(
      join(tempHome, ".teamengage", "machine.yaml"),
      `name: test\nrun:\n  coder: ${JSON.stringify(coder)}\n  reviewer:\n    - ${JSON.stringify(sonnet)}\n    - ${JSON.stringify(swe)}\n`,
    );

    let reviewed = false;
    const item = () => ({
      id: "RUN-0002",
      status: "in_review",
      title: "review me",
      submitted_model: "claude-sonnet-5-6",
      claim: { holder: "author@test#aa11", machine: "test" },
      ...(reviewed
        ? {
            ai_review: {
              verdict: "ok",
              summary: "ok",
              reviewed_by: "rev@test#bbbb",
              reviewed_at: "2026-11-23T00:00:00.000Z",
            },
          }
        : {}),
    });
    let body: Record<string, unknown> | undefined;
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const json = (response: unknown, status = 200) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(response));
      };
      if (req.method === "GET" && url.pathname === "/api/workspace") {
        return json({ name: "ws", root: wsRoot, machine: "test", autonomy: "strict" });
      }
      if (req.method === "GET" && url.pathname === "/api/handoff") return json({ behind: 0 });
      if (req.method === "GET" && url.pathname === "/api/items") return json([item()]);
      if (req.method === "GET" && url.pathname === "/api/next") return json([]);
      if (req.method === "GET" && url.pathname === "/api/sessions") return json([]);
      if (req.method === "POST" && url.pathname === "/agent/hello") {
        const chunks: Buffer[] = [];
        req.on("data", (chunk) => chunks.push(chunk as Buffer));
        req.on("end", () => {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
          res.writeHead(200, { "content-type": "text/plain" });
          res.end("token tok-run\nsession s-run\n");
        });
        return;
      }
      if (req.method === "POST" && url.pathname === "/agent/pid") {
        reviewed = true;
        return json({});
      }
      if (req.method === "POST" && url.pathname === "/agent/bye") return json({});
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
      expect(body).toMatchObject({
        agent: "swe-review-review",
        role: "reviewer",
        label: "RUN-0002",
        model: "swe-2-1-high",
      });
      const started = join(tempHome, "started.txt");
      expect(existsSync(started)).toBe(true);
      expect(readFileSync(started, "utf8")).toBe("swe-review\n");
    } finally {
      ensureDaemonDeps.runningDaemon = oldRunning;
      server.close();
      rmSync(tempHome, { recursive: true, force: true });
    }
  }, 30_000);
});

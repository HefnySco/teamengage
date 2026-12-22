import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { copyFileSync, mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import YAML from "yaml";
import { startDaemon, type DaemonHandle } from "../server/server.js";
import { registerUiRoutes, resolveTagline } from "./ui.js";
import { registerApiRoutes } from "./api.js";
import { PlansStore } from "../store/store.js";
import { PlansWatcher } from "../watch/watch.js";
import { resolveWorkspace } from "../../core/config/config.js";
import type { DaemonCtx } from "../server/context.js";
import { SessionRegistry } from "../sessions/sessions.js";
import { EventBus } from "./events.js";
import * as webPack from "../../../web/pack.js";
import * as webI18n from "../../../web/i18n.js";

let home: string;
let daemon: DaemonHandle;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-ui-"));
  daemon = await startDaemon({ home, register: (app) => registerUiRoutes(app) });
});

afterAll(async () => {
  await daemon.close();
  rmSync(home, { recursive: true, force: true });
});

describe("UI serving (UI-0001)", () => {
  it("/ui serves index.html with token auth", async () => {
    const res = await fetch(`${daemon.url}/ui?token=${daemon.token}`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("TeamEngage");
    expect(html).toContain("/assets/app.js");
    expect(html).toMatch(/v\d+\.\d+\.\d+/); // __TE_VERSION__ replaced
  });

  it("cookie token authenticates API + assets", async () => {
    const res = await fetch(`${daemon.url}/assets/app.js`, {
      headers: { cookie: `te_token=${daemon.token}` },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("javascript");
  });

  it("rejects without token; blocks traversal", async () => {
    expect((await fetch(`${daemon.url}/ui`)).status).toBe(401);
    const t = await fetch(`${daemon.url}/assets/..%2Fapp.js?token=${daemon.token}`);
    expect(t.status).toBe(404);
  });

  it("the team page carries the dispatch levers and the pause reason on the dot (TE-0209)", async () => {
    const res = await fetch(`${daemon.url}/assets/app.js`, {
      headers: { cookie: `te_token=${daemon.token}` },
    });
    expect(res.status).toBe(200);
    const js = await res.text();
    for (const marker of [
      "dispatch-pause",
      "dispatch-resume",
      "dispatch-block",
      "dispatch-unblock",
      "dispatch-reset",
      "paused",
    ]) {
      expect(js).toContain(marker);
    }
  });

  it("the team page uses the in-app dialogs — no native browser prompts (TE-0226)", async () => {
    const res = await fetch(`${daemon.url}/assets/app.js`, {
      headers: { cookie: `te_token=${daemon.token}` },
    });
    expect(res.status).toBe(200);
    const js = await res.text();
    expect(js).not.toMatch(/window\.(prompt|confirm|alert)\s*\(/);
  });

  it("the interactive artifact viewer carries Run, approval state and both languages (TE-0876)", async () => {
    const res = await fetch(`${daemon.url}/assets/app.js`, {
      headers: { cookie: `te_token=${daemon.token}` },
    });
    expect(res.status).toBe(200);
    const js = await res.text();
    for (const marker of [
      "/api/artifacts/approval",
      "mode=interactive",
      "art-interactive",
      "artInteractiveRun",
      "artInteractiveSafety",
      "artInteractiveApproval",
      "allow-scripts allow-forms",
    ]) {
      expect(js).toContain(marker);
    }
    const cssRes = await fetch(`${daemon.url}/assets/app.css`, {
      headers: { cookie: `te_token=${daemon.token}` },
    });
    expect(cssRes.status).toBe(200);
    expect(await cssRes.text()).toContain(".art-interactive");
    for (const key of [
      "artInteractiveRun",
      "artInteractiveSafety",
      "artInteractiveApproval",
      "artInteractiveApproved",
      "artInteractiveNotApproved",
      "artInteractiveFirstRun",
    ]) {
      expect(webI18n.UI_STRINGS[key]?.en, key).toBeTruthy();
      expect(webI18n.UI_STRINGS[key]?.ar, key).toBeTruthy();
    }
  });

  it("the folder sidebar carries trees, moves, undo, filing trails and both languages (TE-0529)", async () => {
    const res = await fetch(`${daemon.url}/assets/app.js`, {
      headers: { cookie: `te_token=${daemon.token}` },
    });
    expect(res.status).toBe(200);
    const js = await res.text();
    for (const marker of [
      "folder-sidebar",
      "folder-unfiled",
      "folder-context-menu",
      "folder-move-dialog",
      "folder-move-search",
      "folder-item-check",
      "application/x-te-item",
      "folder-item-trail",
      "filed-chip",
      "partof-link",
    ]) {
      expect(js).toContain(marker);
    }
    const cssRes = await fetch(`${daemon.url}/assets/app.css`, {
      headers: { cookie: `te_token=${daemon.token}` },
    });
    expect(cssRes.status).toBe(200);
    const css = await cssRes.text();
    for (const marker of [".folder-sidebar", ".folder-context-menu", ".folder-move-option", ".filed-chip", ".partof-link"]) {
      expect(css).toContain(marker);
    }
  });

  it("the inbox carries the grouped reviewer-selection rows (TE-0873)", async () => {
    const res = await fetch(`${daemon.url}/assets/app.js`, {
      headers: { cookie: `te_token=${daemon.token}` },
    });
    expect(res.status).toBe(200);
    const js = await res.text();
    for (const marker of [
      "reviewer-conflict-",
      "reviewer_conflicts",
      "/api/dispatch/reviewer-selection",
      "reviewerSelectionSaved",
      "humanPermittedReview",
    ]) {
      expect(js).toContain(marker);
    }
    for (const key of [
      "reviewerSelection",
      "reviewerConflict",
      "reviewerConflictTitle",
      "reviewerCoderModel",
      "undeclaredModel",
      "reviewerSelect",
      "reviewPersonally",
      "reviewerSelectionSaved",
      "humanPermittedReview",
      "humanPermittedReviewTitle",
    ]) {
      expect(webI18n.UI_STRINGS[key]?.en, key).toBeTruthy();
      expect(webI18n.UI_STRINGS[key]?.ar, key).toBeTruthy();
    }
  });

  it("folder labels have English and Arabic strings (TE-0529)", () => {
    for (const key of [
      "folders",
      "unfiled",
      "newFolder",
      "renameFolder",
      "deleteFolder",
      "moveTo",
      "searchFolders",
      "noFoldersYet",
      "filedIn",
      "partOf",
      "undo",
      "selectForMove",
      "folderMoveHelp",
    ]) {
      expect(webI18n.UI_STRINGS[key]?.en, key).toBeTruthy();
      expect(webI18n.UI_STRINGS[key]?.ar, key).toBeTruthy();
    }
  });

  it("the team page carries the admission refusal styles (TE-0224)", async () => {
    const res = await fetch(`${daemon.url}/assets/app.js`, {
      headers: { cookie: `te_token=${daemon.token}` },
    });
    expect(res.status).toBe(200);
    const js = await res.text();
    for (const marker of ["of-refused", "dispatch-refused-tag"]) {
      expect(js).toContain(marker);
    }
  });

  it("the team page carries the per-run stop nub and the discover button (TE-0230)", async () => {
    const res = await fetch(`${daemon.url}/assets/app.js`, {
      headers: { cookie: `te_token=${daemon.token}` },
    });
    expect(res.status).toBe(200);
    const js = await res.text();
    for (const marker of ["of-stop", "dispatch-discover"]) {
      expect(js).toContain(marker);
    }
  });

  it("your desk carries the inline answer and accept popovers (TE-0231)", async () => {
    const res = await fetch(`${daemon.url}/assets/app.js`, {
      headers: { cookie: `te_token=${daemon.token}` },
    });
    expect(res.status).toBe(200);
    const js = await res.text();
    for (const marker of ["of-act", "of-docwrap", "of-pop", "ai_review", "accept_waiting"]) {
      expect(js).toContain(marker);
    }
  });

  it("the front desk carries the queue levers and the summary panel (TE-0232/TE-0291)", async () => {
    const res = await fetch(`${daemon.url}/assets/app.js`, {
      headers: { cookie: `te_token=${daemon.token}` },
    });
    expect(res.status).toBe(200);
    const js = await res.text();
    for (const marker of ["of-qlev", "of-qv", "of-qpop", "of-sum", "te.team.summary"]) {
      expect(js).toContain(marker);
    }
  });
});

// the Ops pages read /api/ops/* under the same te_token cookie as every
// other UI call — prove the ops routes answer that auth shape (GL-0276)
describe("ops UI API (GL-0276)", () => {
  let home2: string;
  let daemon2: DaemonHandle;
  let watcher: PlansWatcher;
  let ctx2: DaemonCtx;
  const cookie = () => ({ cookie: `te_token=${daemon2.token}` });

  beforeAll(async () => {
    home2 = mkdtempSync(join(tmpdir(), "te-ui-ops-"));
    const root = join(home2, "ws");
    const plans = join(root, ".teamengage");
    mkdirSync(join(plans, "items", "WS"), { recursive: true });
    writeFileSync(
      join(plans, "workspace.yaml"),
      `name: ws\nprefix: WS\ntargets:\n  stage: { title: staging, service: auth, env: staging, probe: 'echo v1.0.0', machine: box, app: myapp }\n  slow: { title: slow, service: auth, env: prod, probe: 'sleep 5', probe_timeout_ms: 200 }\n  unprobed: { title: no probe, service: auth, env: dev }\n  panel: { machine: box, app: sideapp, probe: 'touch ${home2}/probe-ran' }\n  far: { machine: airgapped, app: farapp, probe: 'touch ${home2}/far-ran' }\n`,
    );
    mkdirSync(join(root, "ops"), { recursive: true });
    mkdirSync(join(root, "machines"), { recursive: true });
    mkdirSync(join(root, "envs"), { recursive: true });
    const doc = (fm: Record<string, unknown>, body = "") => `---\n${YAML.stringify(fm)}---\n${body}`;
    writeFileSync(join(root, "machines", "lap.machine.md"), doc({ id: "lap", host: hostname(), tier: "dev", roles: ["runner"], rules: ["never cut over by hand"] }, "the laptop\n"));
    writeFileSync(join(root, "machines", "box.machine.md"), doc({ id: "box", host: "box.local", tier: "prod", ssh: { user: "pi", key: "~/.ssh/box" }, apps: [{ name: "myapp", port: 8080, env: "prod" }, { name: "sideapp", port: 8081 }] }));
    writeFileSync(join(root, "machines", "airgapped.machine.md"), doc({ id: "airgapped", host: "airgapped.local", tier: "prod", apps: [{ name: "farapp", port: 9000 }] }));
    // pin env work on the runner — no wifi match in a test process (GL-0337)
    writeFileSync(join(root, "machines", "lap.machine.local"), "env: work\n");
    writeFileSync(
      join(root, "envs", "work.env.md"),
      doc({
        id: "work",
        network: ["HOME-WIFI"],
        machines: [{ id: "lap", row: 0 }, { id: "box", row: 1 }],
        reach: [
          { from: "lap", to: "box", via: "ssh" },
          { from: "box", to: "lap", via: "ssh" },
        ],
      }),
    );
    writeFileSync(
      join(root, "ops", "demo.playbook.yaml"),
      YAML.stringify({ name: "demo", target: "stage", version_from: "a", steps: [{ id: "a", kind: "cmd", run: "true" }] }),
    );
    for (const a of [
      ["init", "-b", "main"],
      ["config", "user.email", "t@t"],
      ["config", "user.name", "t"],
      ["add", "-A"],
      ["commit", "-m", "init"],
    ]) {
      execFileSync("git", a, { cwd: plans });
    }
    const ws = resolveWorkspace(root, { home: home2 });
    const store = new PlansStore(ws, "test");
    await store.init();
    watcher = new PlansWatcher(store, { debounceMs: 50 });
    const ctx: DaemonCtx = {
      home: home2,
      machine: "test",
      workspaces: new Map([["ws", { ws, store, watcher }]]),
      sessions: new SessionRegistry("test"),
      bus: new EventBus(),
    };
    ctx2 = ctx;
    await watcher.start();
    daemon2 = await startDaemon({ home: home2, register: (app) => { registerUiRoutes(app, ctx); registerApiRoutes(app, ctx); } });
  }, 30_000);

  afterAll(async () => {
    await watcher.close();
    await daemon2.close();
    rmSync(home2, { recursive: true, force: true });
  });

  it("/api/ops/* answer the cookie auth the UI uses", async () => {
    const pbs = await fetch(`${daemon2.url}/api/ops/playbooks`, { headers: cookie() });
    expect(pbs.status).toBe(200);
    expect((await pbs.json())[0].playbook.name).toBe("demo");
    const tgts = await fetch(`${daemon2.url}/api/ops/targets`, { headers: cookie() });
    expect((await tgts.json()).stage.title).toBe("staging");
    const jobs = await fetch(`${daemon2.url}/api/ops/jobs`, { headers: cookie() });
    expect(jobs.status).toBe(200);
    expect(await jobs.json()).toEqual([]);
    // no token → the same 401 the UI banner catches
    expect((await fetch(`${daemon2.url}/api/ops/jobs`)).status).toBe(401);
  });

  it("job list filters and job detail serve the ops page", async () => {
    const start = await fetch(`${daemon2.url}/api/ops/start`, {
      method: "POST",
      headers: { ...cookie(), "content-type": "application/json" },
      body: JSON.stringify({ playbook: "demo" }),
    });
    expect(start.status).toBe(200);
    const job = await start.json();
    const filtered = await fetch(`${daemon2.url}/api/ops/jobs?playbook=demo&status=running&machine=test`, { headers: cookie() });
    const list = await filtered.json();
    expect(list.map((j: { id: string }) => j.id)).toContain(job.id);
    const detail = await fetch(`${daemon2.url}/api/ops/job/${job.id}`, { headers: cookie() });
    const j = await detail.json();
    expect(j.steps[0].id).toBe("a");
    expect(j.playbook_sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  // GL-0278: the target probe is the one command the daemon runs — human-only,
  // 30 s ceiling (probe_timeout_ms shrinks it for the test), result stored
  // machine-local under <home>/ops-probes/
  it("POST /api/ops/probe runs the target probe and stores the result machine-local", async () => {
    const r = await fetch(`${daemon2.url}/api/ops/probe/stage`, { method: "POST", headers: cookie() });
    expect(r.status).toBe(200);
    const probe = await r.json();
    expect(probe.ok).toBe(true);
    expect(probe.version).toBe("v1.0.0");
    expect(probe.by).toBe("human");
    // stored under the daemon home — machine-local, not in the plans dir
    expect(JSON.parse(readFileSync(join(home2, ".teamengage", "ops-probes", "stage.json"), "utf8")).version).toBe("v1.0.0");
    const list = await fetch(`${daemon2.url}/api/ops/probes`, { headers: cookie() });
    expect((await list.json()).stage.version).toBe("v1.0.0");
  });

  // GL-0334: `te ops watch` posts results it ran — the daemon stamps
  // by: "watch" + the machine and stores; it never runs the command itself
  it("POST /api/ops/probe/:target/result stores a watch result — the daemon runs nothing", async () => {
    const r = await fetch(`${daemon2.url}/api/ops/probe/stage/result`, {
      method: "POST",
      headers: { ...cookie(), "content-type": "application/json" },
      body: JSON.stringify({ ts: new Date().toISOString(), ok: true, timeout: false, version: "v9.watch", output: "watch ran this" }),
    });
    expect(r.status).toBe(200);
    const stored = JSON.parse(readFileSync(join(home2, ".teamengage", "ops-probes", "stage.json"), "utf8"));
    expect(stored.by).toBe("watch");
    expect(stored.machine).toBe("test");
    expect(stored.version).toBe("v9.watch");
    // unknown target / no probe refuse the same as the run endpoint
    expect((await fetch(`${daemon2.url}/api/ops/probe/nosuch/result`, { method: "POST", headers: { ...cookie(), "content-type": "application/json" }, body: "{}" })).status).toBe(404);
    expect((await fetch(`${daemon2.url}/api/ops/probe/unprobed/result`, { method: "POST", headers: { ...cookie(), "content-type": "application/json" }, body: "{}" })).status).toBe(400);
  });

  // GL-0335: per-target history rows + derived stats
  it("GET /api/ops/targets/:id/probes serves the history and the last ok→fail time", async () => {
    for (const [ok, ts] of [[true, "2026-01-01T00:00:01Z"], [true, "2026-01-01T00:00:02Z"], [false, "2026-01-01T00:00:03Z"]] as const) {
      const r = await fetch(`${daemon2.url}/api/ops/probe/stage/result`, {
        method: "POST",
        headers: { ...cookie(), "content-type": "application/json" },
        body: JSON.stringify({ ts, ok, timeout: false, version: "v1", output: "" }),
      });
      expect(r.status).toBe(200);
    }
    const r = await fetch(`${daemon2.url}/api/ops/targets/stage/probes`, { headers: cookie() });
    const body = (await r.json()) as { history: Array<{ ts: string; ok: boolean }>; stats: { ok_ratio: number; last_state_change?: string } };
    expect(body.history.length).toBeGreaterThanOrEqual(3);
    expect(body.stats.last_state_change).toBe("2026-01-01T00:00:03Z");
    expect(body.stats.ok_ratio).toBeGreaterThan(0);
  });

  // GL-0337: no reach edge lap→airgapped in the pinned env 'work' — the
  // probe answers not_reachable, runs nothing, stores nothing
  it("a target with no reach edge answers not_reachable — no run, no stored result", async () => {
    const r = await fetch(`${daemon2.url}/api/ops/probe/far`, { method: "POST", headers: cookie() });
    expect(r.status).toBe(200);
    const body = (await r.json()) as { not_reachable?: string };
    expect(body.not_reachable).toBe("work");
    expect(existsSync(join(home2, "far-ran"))).toBe(false); // the command never ran
    expect(existsSync(join(home2, ".teamengage", "ops-probes", "far.json"))).toBe(false); // nothing stored
    const reach = await (await fetch(`${daemon2.url}/api/ops/reach`, { headers: cookie() })).json();
    expect(reach.env).toBe("work");
    expect(reach.unreachable).toContain("far");
    expect(reach.unreachable).not.toContain("stage"); // lap→box edge exists
    // the machine panel carries the grey state and the env name
    const air = await (await fetch(`${daemon2.url}/api/ops/machines/airgapped`, { headers: cookie() })).json();
    const app = air.deployed.find((a: { name: string }) => a.name === "farapp");
    expect(app.state).toBe("not_reachable");
    expect(app.targets[0].not_reachable).toBe("work");
  });

  // GL-0339: `te ops exec` under an agent session (X-TE-Session = a live
  // session id) records that session as the step actor and on the job
  // step record; no header stays "human"
  it("a step result records the real actor — agent session or human", async () => {
    // earlier tests leave a running job holding the target lock — abort it
    for (const j of await (await fetch(`${daemon2.url}/api/ops/jobs?status=running`, { headers: cookie() })).json()) {
      await fetch(`${daemon2.url}/api/ops/abort/${j.id}`, { method: "POST", headers: cookie() });
    }
    const s = ctx2.sessions.hello("step-agent");
    const startJob = async () => {
      const r = await fetch(`${daemon2.url}/api/ops/start`, {
        method: "POST",
        headers: { ...cookie(), "content-type": "application/json" },
        body: JSON.stringify({ playbook: "demo" }),
      });
      return (await r.json()) as { id: string };
    };
    const postStep = async (jobId: string, sessionId?: string) => {
      const r = await fetch(`${daemon2.url}/api/ops/step/${jobId}`, {
        method: "POST",
        headers: { ...cookie(), "content-type": "application/json", ...(sessionId ? { "x-te-session": sessionId } : {}) },
        body: JSON.stringify({ step: "a", status: "passed" }),
      });
      return (await r.json()) as { steps: Array<{ session?: string }> };
    };

    const agentJob = await startJob();
    const j1 = await postStep(agentJob.id, s.id);
    if (!("steps" in j1)) throw new Error(`postStep → ${JSON.stringify(j1)} start→${JSON.stringify(agentJob)}`);
    expect(j1.steps[0].session).toBe(s.id);

    const humanJob = await startJob();
    const j2 = await postStep(humanJob.id);
    expect(j2.steps[0].session).toBeUndefined();

    // the ops.step.result events carry the same actors
    const dir = join(home2, "ws", ".teamengage", "events", "test");
    const lines = readdirSync(dir).flatMap((f) =>
      readFileSync(join(dir, f), "utf8").split("\n").filter(Boolean),
    );
    const events = lines.map((l) => JSON.parse(l) as { action: string; actor: string; data?: { job?: string } });
    const stepResults = events.filter((e) => e.action === "ops.step.result");
    expect(stepResults.find((e) => e.data?.job === agentJob.id)?.actor).toBe(s.id);
    expect(stepResults.find((e) => e.data?.job === humanJob.id)?.actor).toBe("human");
  });

  it("a probe over the timeout is killed and marked timeout", async () => {
    const r = await fetch(`${daemon2.url}/api/ops/probe/slow`, { method: "POST", headers: cookie() });
    expect(r.status).toBe(200);
    const probe = await r.json();
    expect(probe.timeout).toBe(true);
    expect(probe.ok).toBe(false);
  });

  it("an agent session cannot start a probe through the UI API", async () => {
    // a session identity on the human route refuses
    const withSession = await fetch(`${daemon2.url}/api/ops/probe/stage`, {
      method: "POST",
      headers: { ...cookie(), "x-te-session": "agent-session-1" },
    });
    expect(withSession.status).toBe(403);
    // a session token is not the daemon token — the auth hook refuses it
    const bearer = await fetch(`${daemon2.url}/api/ops/probe/stage`, {
      method: "POST",
      headers: { authorization: "Bearer agent-session-1" },
    });
    expect(bearer.status).toBe(401);
    // a target without a probe command, and an unknown target, refuse cleanly
    expect((await fetch(`${daemon2.url}/api/ops/probe/unprobed`, { method: "POST", headers: cookie() })).status).toBe(400);
    expect((await fetch(`${daemon2.url}/api/ops/probe/nosuch`, { method: "POST", headers: cookie() })).status).toBe(404);
  });

  it("a probe that prints a different version than the ledger gives the drift condition", async () => {
    // the earlier test left a running job holding the stage lock — abort it
    for (const j of await (await fetch(`${daemon2.url}/api/ops/jobs?status=running`, { headers: cookie() })).json()) {
      await fetch(`${daemon2.url}/api/ops/abort/${j.id}`, { method: "POST", headers: cookie() });
    }
    // finish a demo job with version v2.0.0 — the ledger value for target stage
    const start = await fetch(`${daemon2.url}/api/ops/start`, {
      method: "POST",
      headers: { ...cookie(), "content-type": "application/json" },
      body: JSON.stringify({ playbook: "demo" }),
    });
    expect(start.status).toBe(200);
    const job = await start.json();
    const step = await fetch(`${daemon2.url}/api/ops/step/${job.id}`, {
      method: "POST",
      headers: { ...cookie(), "content-type": "application/json" },
      body: JSON.stringify({ step: "a", exit_code: 0, output: "v2.0.0\n" }),
    });
    expect((await step.json()).version).toBe("v2.0.0");
    const probe = await (await fetch(`${daemon2.url}/api/ops/probe/stage`, { method: "POST", headers: cookie() })).json();
    expect(probe.version).toBe("v1.0.0");
    // the matrix's drift rule: stored probe version ≠ ledger version
    expect(probe.version).not.toBe("v2.0.0");
  });

  // GL-0289: the machines API serves the GL-0286 files; env probes are
  // human-only like target probes and answer not_expected on the wrong wifi
  it("/api/ops/machines and /api/ops/envs serve the fixture data", async () => {
    const ms = await (await fetch(`${daemon2.url}/api/ops/machines`, { headers: cookie() })).json();
    expect(ms.runner).toBe("lap");
    expect(ms.machines.map((m: { id: string }) => m.id).sort()).toEqual(["airgapped", "box", "lap"]);
    const box = await (await fetch(`${daemon2.url}/api/ops/machines/box`, { headers: cookie() })).json();
    expect(box.host).toBe("box.local");
    const envs = await (await fetch(`${daemon2.url}/api/ops/envs`, { headers: cookie() })).json();
    expect(envs.envs[0].id).toBe("work");
    const env = await (await fetch(`${daemon2.url}/api/ops/envs/work`, { headers: cookie() })).json();
    expect(env.machines.map((p: { id: string }) => p.id).sort()).toEqual(["box", "lap"]);
    expect(env.machines.find((p: { id: string }) => p.id === "box").machine.host).toBe("box.local");
    expect(env.reach[0]).toMatchObject({ from: "lap", to: "box", via: "ssh" });
    expect(Array.isArray(env.probes)).toBe(true);
  });

  // GL-0305: the deployed join — apps × targets × last succeeded job ×
  // stored probe, computed by TeamEngage; reading it runs no probe
  it("GET machines/<id> and envs/<id> return deployed — last job + stored probe, no probe runs", async () => {
    const box = await (await fetch(`${daemon2.url}/api/ops/machines/box`, { headers: cookie() })).json();
    const myapp = box.deployed.find((a: { name: string }) => a.name === "myapp");
    // the earlier test left job v2.0.0 succeeded and probe v1.0.0 on stage — drift
    expect(myapp.state).toBe("drift");
    expect(myapp.targets[0].drift).toBe(true);
    expect(myapp.targets[0].job).toMatchObject({ version: "v2.0.0", machine: "test" });
    expect(myapp.targets[0].job.finished).toBeTruthy();
    expect(myapp.targets[0].probe).toMatchObject({ version: "v1.0.0", ok: true });
    const sideapp = box.deployed.find((a: { name: string }) => a.name === "sideapp");
    expect(sideapp.state).toBe("unknown"); // target 'panel' has no job and no stored probe
    const lap = await (await fetch(`${daemon2.url}/api/ops/machines/lap`, { headers: cookie() })).json();
    expect(lap.deployed).toEqual([]); // lap has no apps
    const env = await (await fetch(`${daemon2.url}/api/ops/envs/work`, { headers: cookie() })).json();
    const ebox = env.machines.find((p: { id: string }) => p.id === "box").machine;
    expect(ebox.deployed.find((a: { name: string }) => a.name === "myapp").state).toBe("drift");
    // reading the panel ran no probe: the 'panel' probe's sentinel file does not exist
    expect(existsSync(join(home2, "probe-ran"))).toBe(false);
    expect(existsSync(join(home2, ".teamengage", "ops-probes", "panel.json"))).toBe(false);
  });

  it("POST /api/ops/envs/:id/probe is human-only; the wrong wifi answers not_expected without ssh", async () => {
    // an agent session identity refuses — same rule as target probes
    const withSession = await fetch(`${daemon2.url}/api/ops/envs/work/probe`, {
      method: "POST",
      headers: { ...cookie(), "x-te-session": "agent-session-1" },
    });
    expect(withSession.status).toBe(403);
    // the fixture env names HOME-WIFI — this machine is not on it, so no command runs
    const r = await fetch(`${daemon2.url}/api/ops/envs/work/probe`, { method: "POST", headers: cookie() });
    expect(r.status).toBe(200);
    const results = await r.json();
    expect(results).toHaveLength(2);
    expect(results[0]).toMatchObject({ env: "work", from: "lap", to: "box", via: "ssh", status: "not_expected", reason: "needs network HOME-WIFI", output: "" });
    // GL-0301: the box→lap edge does not run from this machine — not_probed, nothing executed
    expect(results[1]).toMatchObject({ env: "work", from: "box", to: "lap", via: "ssh", status: "not_probed", output: "" });
    expect(results[1].reason).toContain("not probed from here");
    // stored machine-local under <home>/ops-probes/reach/
    const stored = JSON.parse(readFileSync(join(home2, ".teamengage", "ops-probes", "reach", "work.json"), "utf8"));
    expect(stored[0].status).toBe("not_expected");
    expect(stored[1].status).toBe("not_probed");
    const env = await (await fetch(`${daemon2.url}/api/ops/envs/work`, { headers: cookie() })).json();
    expect(env.probes[0].reason).toBe("needs network HOME-WIFI");
    expect(env.probes[1].status).toBe("not_probed");
    expect((await fetch(`${daemon2.url}/api/ops/envs/ghost/probe`, { method: "POST", headers: cookie() })).status).toBe(404);
  });

  // GL-0297: a human note keeps the words in the file and opens one ready
  // task that touches only that file; a playbook note never changes the
  // playbook YAML (its sha256 stays) and is a key task (no auto-accept)
  const note = (path: string, text: string, headers: Record<string, string> = {}) =>
    fetch(`${daemon2.url}${path}`, {
      method: "POST",
      headers: { ...cookie(), "content-type": "application/json", ...headers },
      body: JSON.stringify({ text }),
    });
  const item = async (id: string) =>
    ((await (await fetch(`${daemon2.url}/api/items`, { headers: cookie() })).json()) as Array<Record<string, unknown>>).find((i) => i.id === id);

  it("POST /api/ops/machines/:id/notes appends a pending note and opens one ready task on that file", async () => {
    const r = await note("/api/ops/machines/box/notes", "box holds the IMX500 camera on /dev/video0\nnever unplug it while de_camera runs");
    expect(r.status).toBe(200);
    const out = await r.json();
    expect(out.file).toBe("machines/box.machine.md");
    const text = readFileSync(join(home2, "ws", "machines", "box.machine.md"), "utf8");
    expect(text).toContain("## Human notes");
    expect(text).toContain(`### note ${out.ts} · pending · ${out.item}`);
    expect(text).toContain("never unplug it while de_camera runs");
    const it = await item(out.item);
    expect(it?.status).toBe("ready");
    expect(it?.title).toBe("Apply note to machine box"); // the task text itself: noteTaskDraft in notes.test.ts
    const box = await (await fetch(`${daemon2.url}/api/ops/machines/box`, { headers: cookie() })).json();
    expect(box.human_notes).toHaveLength(1);
    expect(box.human_notes[0]).toMatchObject({ ts: out.ts, state: "pending", item: out.item });
    expect(box.notes).not.toContain("Human notes");
    const listed = await (await fetch(`${daemon2.url}/api/ops/machines/box/notes`, { headers: cookie() })).json();
    expect(listed[0].text).toContain("IMX500");
  });

  it("POST /api/ops/playbooks/:id/notes writes ops/<name>.notes.md and leaves the playbook sha256 as it was", async () => {
    const before = await (await fetch(`${daemon2.url}/api/ops/playbooks`, { headers: cookie() })).json();
    const sha = before.find((l: { playbook?: { name: string } }) => l.playbook?.name === "demo").sha256;
    const r = await note("/api/ops/playbooks/demo/notes", "add a check step that the remote disk has 1 GB free");
    expect(r.status).toBe(200);
    const out = await r.json();
    expect(out.file).toBe("ops/demo.notes.md");
    expect(readFileSync(join(home2, "ws", "ops", "demo.notes.md"), "utf8")).toContain(`### note ${out.ts} · pending · ${out.item}`);
    const after = await (await fetch(`${daemon2.url}/api/ops/playbooks`, { headers: cookie() })).json();
    expect(after.find((l: { playbook?: { name: string } }) => l.playbook?.name === "demo").sha256).toBe(sha);
    const it = await item(out.item);
    expect(it?.status).toBe("ready");
    expect(it?.unblocks_on).toBe("done");
  });

  it("note endpoints are human-only, need text, and 404 on an unknown machine or playbook", async () => {
    expect((await note("/api/ops/machines/box/notes", "x", { "x-te-session": "agent-session-1" })).status).toBe(403);
    expect((await note("/api/ops/playbooks/demo/notes", "x", { "x-te-session": "agent-session-1" })).status).toBe(403);
    expect((await note("/api/ops/machines/box/notes", "   ")).status).toBe(400);
    expect((await note("/api/ops/machines/ghost/notes", "x")).status).toBe(404);
    expect((await note("/api/ops/playbooks/ghost/notes", "x")).status).toBe(404);
  });
});

/**
 * TE-0266: the web views — headless rendering is not available (preact + DOM),
 * so the automated contract is the wiring: every hash route resolves to a
 * defined component, and every `/api/…` path the web code calls is a route
 * the daemon registers. The visual check per view stays MANUAL in
 * docs/FEATURES.md. Source scans only — no daemon needed.
 */
describe("web view wiring (TE-0266)", () => {
  const here = dirname(fileURLToPath(import.meta.url)); // src/daemon/api
  const repoRoot = join(here, "..", "..", "..");
  const appSrc = readFileSync(join(repoRoot, "web", "app.js"), "utf8");
  const webSrc = ["app.js", "advice.js", "discussions.js", "dialogs.js", "markdown.js", "ops-floor.js", "views/common.js", "views/list.js", "views/tree.js"]
    .map((f) => readFileSync(join(repoRoot, "web", f), "utf8"))
    .join("\n");

  it("every hash route maps to a defined component; an item id falls back to ItemView", () => {
    const routesBlock = /const routes = \{([^}]+)\}/.exec(appSrc);
    expect(routesBlock, "routes table not found in web/app.js").not.toBeNull();
    const entries = [...routesBlock![1].matchAll(/(\w+):\s*(\w+)/g)].map((m) => [m[1], m[2]]);
    // TE-0544: plans and ideas left the map — a bare route name a pack
    // declares as a view renders the generic screen in web/views/
    expect(entries.map(([r]) => r).sort()).toEqual(
      ["inbox", "board", "team", "discussions", "graph", "diagrams", "activity", "metrics", "sync", "ops", "domains", "artifacts", "glossary", "advice", "memory", "archive"].sort(),
    );
    for (const [r, comp] of entries) {
      expect(webSrc, `#/${r} → ${comp} is not defined`).toMatch(new RegExp(`\\b${comp}\\s*=`));
    }
    // #/item/<id> resolves through the unknown-route fallback
    expect(appSrc).toContain("routes[name] ?? (itemId ? ItemView : Inbox)");
    expect(webSrc).toMatch(/const ItemView\s*=/);
  });

  it("every /api path the web code calls matches a registered daemon route", () => {
    // registered routes: literal app.get/post paths, route("M", path) and
    // act(name) → POST /api/items/:id/<name>, plus any other "/api" literal
    // (opsapi builds machine/playbook notes paths from a `base` constant)
    const daemonSrc = ["api.ts", "opsapi.ts", "ui.ts", "events.ts"]
      .map((f) => readFileSync(join(here, f), "utf8"))
      .join("\n");
    const registered = new Set<string>();
    for (const m of daemonSrc.matchAll(/app\.(?:get|post|put|delete|patch)\(\s*"([^"]+)"/g)) registered.add(m[1]);
    for (const m of daemonSrc.matchAll(/\bact\(\s*"([^"]+)"/g)) registered.add(`/api/items/:id/${m[1]}`);
    for (const m of daemonSrc.matchAll(/\broute\(\s*"(?:GET|POST|PUT|DELETE|PATCH)",\s*"([^"]+)"/g)) registered.add(m[1]);
    for (const m of daemonSrc.matchAll(/"(\/api\/[^"?]*)"/g)) registered.add(m[1]);

    // normalize a web call path: drop the query, each template hole is a param
    const norm = (p: string) =>
      p
        .split("?")[0]
        .replace(/\$\{[^}]*\}/g, ":x")
        .split("${")[0];
    const match = (call: string, route: string) => {
      const a = call.split("/").filter(Boolean);
      const b = route.split("/").filter(Boolean);
      return a.length === b.length && a.every((seg, i) => seg === b[i] || seg === ":x" || b[i].startsWith(":"));
    };
    const calls = new Set<string>();
    // only string/template literals — comments can mention /api paths too
    for (const m of webSrc.matchAll(/(["'`])(\/api\/[^"'`]*)\1/g)) calls.add(m[2]);
    expect(calls.size).toBeGreaterThan(30);
    const unrouted = [...calls].map(norm).filter((p) => ![...registered].some((r) => match(p, r)));
    expect(unrouted).toEqual([]);
  });
});

// TE-0394 / K6: GET /api/pack — the route the web labels itself from.
// The workspace's own pack file (plansDir/packs/<name>/pack.yaml) adds one
// status the shipped pack does not have; the route must serve it and the
// web's pack store must draw it — board column, label and badge class —
// with no web code change.
describe("pack UI API (TE-0394)", () => {
  let home3: string;
  let daemon3: DaemonHandle;
  const cookie = () => ({ cookie: `te_token=${daemon3.token}` });

  beforeAll(async () => {
    home3 = mkdtempSync(join(tmpdir(), "te-ui-pack-"));
    const root = join(home3, "ws2");
    const plans = join(root, ".teamengage");
    mkdirSync(join(plans, "items", "W2"), { recursive: true });
    mkdirSync(join(plans, "packs", "teamengage"), { recursive: true });
    writeFileSync(join(plans, "workspace.yaml"), `name: ws2\nprefix: W2\npacks: [teamengage]\n`);
    const shipped = YAML.parse(
      readFileSync(
        join(dirname(fileURLToPath(import.meta.url)), "..", "..", "packs", "teamengage", "pack.yaml"),
        "utf8",
      ),
    );
    shipped.statuses.push({ id: "triaged", phase: "ready", display: { label: "triaged!", color: "info" } });
    shipped.turn.agent.push("triaged");
    writeFileSync(join(plans, "packs", "teamengage", "pack.yaml"), YAML.stringify(shipped));
    // TE-0579: the pack's plans view names screens/plans.js — the fixture
    // pack folder must carry it or pack load refuses the missing screen
    mkdirSync(join(plans, "packs", "teamengage", "screens"), { recursive: true });
    copyFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "..", "..", "packs", "teamengage", "screens", "plans.js"),
      join(plans, "packs", "teamengage", "screens", "plans.js"),
    );
    for (const a of [
      ["init", "-b", "main"],
      ["config", "user.email", "t@t"],
      ["config", "user.name", "t"],
      ["add", "-A"],
      ["commit", "-m", "init"],
    ]) {
      execFileSync("git", a, { cwd: plans });
    }
    const ws = resolveWorkspace(root, { home: home3 });
    const store = new PlansStore(ws, "test");
    await store.init();
    const ctx: DaemonCtx = {
      home: home3,
      machine: "test",
      workspaces: new Map([["ws2", { ws, store }]] as never),
      sessions: new SessionRegistry("test"),
      bus: new EventBus(),
    };
    daemon3 = await startDaemon({ home: home3, register: (app) => { registerUiRoutes(app, ctx); registerApiRoutes(app, ctx); } });
  }, 30_000);

  afterAll(async () => {
    await daemon3.close();
    rmSync(home3, { recursive: true, force: true });
  });

  it("serves the loaded packs' display vocabulary — a pack's added status included", async () => {
    const res = await fetch(`${daemon3.url}/api/pack`, { headers: cookie() });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.primary).toBe("teamengage");
    const te = body.packs.teamengage;
    expect(te.statuses.find((s: { id: string }) => s.id === "done")).toMatchObject({
      phase: "done",
      terminal: true,
      display: { color: "success" },
    });
    expect(te.types.find((t: { id: string }) => t.id === "epic").display.kind).toBe("plan");
    expect(te.transitions.length).toBeGreaterThan(0);
    expect(te.transitions.some((t: { ui?: unknown }) => t.ui)).toBe(true);
    expect(te.relations.length).toBeGreaterThan(0);
    expect(te.ui.action_groups).toEqual(["triage", "dispatch", "review", "claim", "life", "danger", "restore", "file"]);
    expect(body.kernel.finding_states).toEqual(["done", "skipped"]);
    // the status the workspace pack added arrives with its label+colour
    expect(te.statuses.find((s: { id: string }) => s.id === "triaged")).toMatchObject({
      phase: "ready",
      display: { label: "triaged!", color: "info" },
    });
    // and the web's pack store draws it — a board column with the pack's
    // own label and badge class, no web code change
    webPack.setPackData(body);
    expect(webPack.statuses()).toContain("triaged");
    expect(webPack.statusLabel("triaged")).toBe("triaged!");
    expect(webPack.statusBadge("triaged")).toBe("text-bg-info");
    expect(webPack.phaseOf("triaged")).toBe("ready");
    expect(webPack.actionGroups()).toContain("dispatch");
    expect(webPack.typeKind("epic")).toBe("plan");
  });
});

// TE-0625: the instance tagline — meta.tagline on the served workspaces'
// packs, resolved once at start and embedded in the page for the header
// and the tab title. A stub ctx feeds resolveTagline directly; a real
// daemon proves the served HTML carries the literal.
describe("instance tagline (TE-0625)", () => {
  const stubCtx = (...packs: { name: string; tagline?: unknown }[]): DaemonCtx =>
    ({
      workspaces: new Map(
        packs.map((p, i) => [
          `ws${i}`,
          { store: { idx: { loadedPacks: () => [{ name: p.name, meta: { title: "T", tagline: p.tagline } }] } } },
        ]),
      ),
    }) as never;

  it("resolveTagline: no ctx and no tagline answer undefined", () => {
    expect(resolveTagline(undefined)).toBeUndefined();
    expect(resolveTagline(stubCtx({ name: "teamengage" }))).toBeUndefined();
    expect(resolveTagline(stubCtx({ name: "a" }, { name: "b" }))).toBeUndefined();
  });

  it("resolveTagline: one pack's tagline is the instance tagline", () => {
    expect(resolveTagline(stubCtx({ name: "teamengage", tagline: "Forge" }))).toBe("Forge");
    expect(
      resolveTagline(stubCtx({ name: "pmo", tagline: { en: "Bridge", ar: "جسر" } })),
    ).toEqual({ en: "Bridge", ar: "جسر" });
  });

  it("resolveTagline: agreeing packs answer the shared tagline, silently", () => {
    const spy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      expect(
        resolveTagline(stubCtx({ name: "a", tagline: "Forge" }, { name: "b", tagline: "Forge" })),
      ).toBe("Forge");
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("resolveTagline: disagreeing packs keep the first registered workspace and log one note", () => {
    const spy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      expect(
        resolveTagline(
          stubCtx(
            { name: "teamengage", tagline: "Forge" },
            { name: "pmo", tagline: "Bridge" },
            { name: "other", tagline: "Else" },
          ),
        ),
      ).toBe("Forge");
      expect(spy).toHaveBeenCalledTimes(1);
      expect(String(spy.mock.calls[0][0])).toMatch(/meta\.tagline/);
      expect(String(spy.mock.calls[0][0])).toContain("Forge");
    } finally {
      spy.mockRestore();
    }
  });

  it("the served page embeds the tagline literal — and null without one", async () => {
    const home4 = mkdtempSync(join(tmpdir(), "te-ui-tagline-"));
    const home5 = mkdtempSync(join(tmpdir(), "te-ui-notagline-"));
    const withTagline = stubCtx({ name: "teamengage", tagline: "Forge" });
    const d1 = await startDaemon({ home: home4, register: (app) => registerUiRoutes(app, withTagline) });
    const d2 = await startDaemon({ home: home5, register: (app) => registerUiRoutes(app) });
    try {
      const html1 = await (await fetch(`${d1.url}/ui?token=${d1.token}`)).text();
      expect(html1).toContain('window.__TE_TAGLINE__ = "Forge";');
      expect(html1).toContain('id="te-tagline"');
      expect(html1).not.toContain("__TE_TAGLINE_JSON__");
      const html2 = await (await fetch(`${d2.url}/ui?token=${d2.token}`)).text();
      expect(html2).toContain("window.__TE_TAGLINE__ = null;");
      expect(html2).toContain('id="te-tagline"');
    } finally {
      await d1.close();
      await d2.close();
      rmSync(home4, { recursive: true, force: true });
      rmSync(home5, { recursive: true, force: true });
    }
  });
});

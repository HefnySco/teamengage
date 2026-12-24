import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import {
  mkdtempSync,
  rmSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  chmodSync,
  renameSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { Dispatcher } from "../src/daemon/dispatch/dispatch.js";
import { FakeClock, type Clock } from "../src/core/clock/clock.js";
import { resolveWorkspace, type LoadedWorkspace } from "../src/core/config/config.js";
import { PlansStore } from "../src/daemon/store/store.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import type { DaemonCtx, WorkspaceRuntime } from "../src/daemon/server/context.js";
import { startDaemon, type DaemonHandle } from "../src/daemon/server/server.js";
import { EventBus } from "../src/daemon/api/events.js";
import { registerApiRoutes } from "../src/daemon/api/api.js";
import { WorkspaceOps } from "../src/daemon/api/ops.js";
import {
  batchMembershipsFromBatches,
  matchesDispatchFilter,
  parseDispatchFilter,
  type RunItem,
} from "../src/core/dispatch/selector.js";
import type { Batch } from "../src/core/batch/batch.js";

/**
 * TEO-0018 — the night run end to end: confirm swaps the dispatch filter
 * and the custom fixed steward onto `batch:` with the night's powers and
 * saves the old values on the batch; light/full lose the members they
 * covered for the night; seat actions on non-members name the batch in
 * their refusal; grown drafts approve only for #bug or a member's
 * dependency; a grown member on an offline machine waits with the reason
 * on its parent; the end rules close the batch; close restores every
 * saved value and marks unfinished members `from batch B-NNNN`; a daemon
 * restart mid-night keeps the batch open and the steward running.
 */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface SeedItem {
  id: string;
  type?: string;
  status?: string;
  domains?: string[];
  depends_on?: string[];
  targets?: string[];
  touches?: string[];
  parent?: string;
  question?: { text: string; to?: "peer" };
  dispatch_blocked?: { reason: string };
  unblocks_on?: string;
  extra?: string[];
}

let home: string;
let sessions: SessionRegistry;
let ctx: DaemonCtx;
let daemon: DaemonHandle;
let api: (path: string, init?: RequestInit) => Promise<Response>;
const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
const activeDispatchers: Dispatcher[] = [];
let stewardScriptSeq = 0;

async function makeWs(
  config: string,
  seedItems: SeedItem[],
  clock?: Clock,
  extras?: { machines?: Record<string, string>; envs?: Record<string, string>; locals?: Record<string, string> },
): Promise<WorkspaceRuntime> {
  const root = join(home, `ws-${Math.random().toString(36).slice(2, 7)}`);
  const plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    `name: ws\nprefix: WS\npacks: [teamengage]\n${config}`,
  );
  for (const item of seedItems) {
    const lines = [
      `id: ${item.id}`,
      `type: ${item.type ?? "task"}`,
      `title: ${item.id} title`,
      `status: ${item.status ?? "ready"}`,
    ];
    // every array value is quoted — a bare `app: path` reads as a yaml map
    // inside flow brackets and a bare `@x` is a reserved yaml character
    const quoted = (values: string[]) => values.map((v) => JSON.stringify(v)).join(", ");
    if (item.domains) lines.push(`domains: [${quoted(item.domains)}]`);
    if (item.depends_on) lines.push(`depends_on: [${quoted(item.depends_on)}]`);
    if (item.targets) lines.push(`targets: [${quoted(item.targets)}]`);
    if (item.touches) lines.push(`touches: [${quoted(item.touches)}]`);
    if (item.parent) lines.push(`parent: ${JSON.stringify(item.parent)}`);
    if (item.question) {
      lines.push(
        "question:",
        `  text: ${item.question.text}`,
        ...(item.question.to ? [`  to: ${item.question.to}`] : []),
        "  asked_by: agent@test#1234",
        '  asked_at: "2026-11-23T00:00:00.000Z"',
      );
    }
    if (item.dispatch_blocked) {
      lines.push(
        "dispatch_blocked:",
        `  reason: ${item.dispatch_blocked.reason}`,
        '  at: "2026-11-23T00:00:00.000Z"',
      );
    }
    if (item.unblocks_on) lines.push(`unblocks_on: ${item.unblocks_on}`);
    if (item.extra) lines.push(...item.extra);
    lines.push("version: 1");
    writeFileSync(
      join(plans, "items", "WS", `${item.id}.md`),
      `---\n${lines.join("\n")}\n---\n\n## Summary\nx\n`,
    );
  }
  // one App document so approval has a Touches target to bind to
  mkdirSync(join(root, "apps"), { recursive: true });
  writeFileSync(
    join(root, "apps", "testapp.app.md"),
    "---\nid: testapp\ntitle: test app\nstatus: active\nkind: module\ndomains: [testing]\n---\n\nthe test app\n",
  );
  for (const [name, text] of Object.entries(extras?.machines ?? {})) {
    mkdirSync(join(root, "machines"), { recursive: true });
    writeFileSync(join(root, "machines", `${name}.machine.md`), text);
  }
  for (const [name, text] of Object.entries(extras?.locals ?? {})) {
    mkdirSync(join(root, "machines"), { recursive: true });
    writeFileSync(join(root, "machines", `${name}.machine.local`), text);
  }
  for (const [name, text] of Object.entries(extras?.envs ?? {})) {
    mkdirSync(join(root, "envs"), { recursive: true });
    writeFileSync(join(root, "envs", `${name}.env.md`), text);
  }
  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });
  const ws: LoadedWorkspace = resolveWorkspace(root, { home });
  const store = new PlansStore(ws, "test", clock);
  await store.init();
  return { ws, store };
}

function dispatcher(wsr: WorkspaceRuntime): Dispatcher {
  const instance = new Dispatcher(wsr, sessions, home, (kind, data) => events.push({ kind, data }));
  activeDispatchers.push(instance);
  return instance;
}

function fakeSteward(): string {
  const dir = join(home, "bin");
  mkdirSync(dir, { recursive: true });
  const script = join(dir, `fake-steward-night-${++stewardScriptSeq}`);
  writeFileSync(script, `#!/bin/sh\necho "seat alive under $TE_MANDATE ($TE_STEWARD_RUN)"\nexec sleep 120\n`);
  chmodSync(script, 0o755);
  return script;
}

function fakeCoder(): string {
  const dir = join(home, "bin");
  mkdirSync(dir, { recursive: true });
  const script = join(dir, `fake-coder-night-${process.pid}`);
  const staged = `${script}.tmp`;
  writeFileSync(staged, '#!/bin/sh\necho "fake-coder alive on $TE_ITEM"\nexec sleep 120\n');
  chmodSync(staged, 0o755);
  renameSync(staged, script);
  return script;
}

function writeMachineRunCoder(command: string): void {
  mkdirSync(join(home, ".teamengage"), { recursive: true });
  writeFileSync(
    join(home, ".teamengage", "machine.yaml"),
    `name: test\nrun:\n  coder: "${command}"\n  concurrency: 2\n  nice: 0\n`,
  );
}

function writeMachineRunSteward(command: string): void {
  mkdirSync(join(home, ".teamengage"), { recursive: true });
  writeFileSync(
    join(home, ".teamengage", "machine.yaml"),
    `name: test\nrun:\n  steward: "${command}"\n  nice: 0\n`,
  );
}

async function untilEvent(kind: string, count: number, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (events.filter((entry) => entry.kind === kind).length < count && Date.now() < deadline) {
    await sleep(40);
  }
}

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  api(path, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

const errText = async (res: Response) => {
  const j = (await res.json()) as { error?: string; message?: string };
  return `${j.error ?? ""} ${j.message ?? ""}`;
};

const seeds = (ids: string[]) => ids.map((id) => ({ id, reason: `${id} runs tonight` }));

async function proposeAndConfirm(ids: string[], endRules: Record<string, unknown>, powers?: string[]): Promise<string> {
  const r = await post("/api/batches?ws=ws", {
    seeds: seeds(ids),
    end_rules: endRules,
    ...(powers ? { powers } : {}),
  });
  expect(r.status).toBe(200);
  const { batch } = (await r.json()) as { batch: Batch };
  const c = await post(`/api/batches/${batch.id}/confirm?ws=ws`, {});
  expect(c.status).toBe(200);
  return batch.id;
}

interface MandateWire {
  id: string;
  fixed?: string;
  scope: string;
  powers: string[];
  state: string;
}

async function fixedSlot(slot: string): Promise<MandateWire> {
  const body = (await (await api(`/api/mandates?ws=ws`)).json()) as { mandates: MandateWire[] };
  const m = body.mandates.find((x) => x.fixed === slot);
  expect(m, `fixed steward ${slot}`).toBeDefined();
  return m!;
}

async function batchState(id: string): Promise<Batch> {
  const r = await api(`/api/batches/${id}?ws=ws`);
  expect(r.status).toBe(200);
  // the single-get route answers the batch record itself, no wrapper
  return (await r.json()) as Batch;
}

/** Flip one item's status on disk and reindex — a done or in-review seed
 *  cannot join a batch, so the tests move members after confirm. */
async function setStatus(wsr: WorkspaceRuntime, id: string, status: string): Promise<void> {
  const path = join(wsr.ws.plansDir, "items", "WS", `${id}.md`);
  writeFileSync(path, readFileSync(path, "utf8").replace(/^status: .*$/m, `status: ${status}`));
  await wsr.store.reindex();
}

async function dispatchFilter(): Promise<string> {
  const r = await api(`/api/dispatch?ws=ws`);
  expect(r.status).toBe(200);
  return ((await r.json()) as { filter: string }).filter;
}

beforeAll(async () => {
  delete process.env.TE_SESSION;
  home = mkdtempSync(join(tmpdir(), "te-batch-night-"));
  sessions = new SessionRegistry("test");
  ctx = {
    home,
    machine: "test",
    workspaces: new Map(),
    sessions,
    bus: new EventBus(),
    dispatchers: new Map(),
  };
  daemon = await startDaemon({
    home,
    register: (app) => registerApiRoutes(app, ctx),
  });
  api = (path, init = {}) =>
    fetch(`${daemon.url}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${daemon.token}`, ...(init.headers ?? {}) },
    });
});

afterEach(() => {
  while (activeDispatchers.length) activeDispatchers.pop()?.stopAll();
  for (const session of sessions.list()) sessions.disconnect(session.id);
  ctx.workspaces.clear();
  ctx.dispatchers?.clear();
  events.length = 0;
  rmSync(join(home, ".teamengage", "machine.yaml"), { force: true });
  rmSync(join(home, "dispatch"), { recursive: true, force: true });
});

afterAll(async () => {
  await daemon.close();
  rmSync(home, { recursive: true, force: true });
});

describe("TEO-0018 — confirm starts the night", () => {
  it("the dispatch filter and the custom steward move onto batch:, the old values saved on the batch", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n`,
      [
        { id: "WS-0001", touches: ["testapp: src/**"] },
        { id: "WS-0002", touches: ["testapp: src/**"] },
        { id: "WS-0003", touches: ["testapp: src/**"] },
      ],
    );
    ctx.workspaces.set("ws", wsr);
    const d = dispatcher(wsr);
    ctx.dispatchers?.set("ws", d);

    const batchId = await proposeAndConfirm(["WS-0001", "WS-0002"], { on_empty: true }, ["answer", "approve"]);
    expect(batchId).toBe("B-0001");
    // nothing swaps before the dispatcher's sweep — the filter is the machine's own
    expect(await dispatchFilter()).toBe("*");

    d.tick();
    await sleep(150);

    expect(await dispatchFilter()).toBe("batch:");
    const custom = await fixedSlot("custom");
    expect(custom.scope).toBe("batch:");
    expect(custom.powers).toEqual(["answer", "approve"]);

    const batch = await batchState(batchId);
    const saved = batch.saved as {
      phase: string;
      dispatch_filter: string;
      custom: { scope: string; powers: string[] };
    };
    expect(saved.phase).toBe("active");
    expect(saved.dispatch_filter).toBe("*");
    // the custom slot's pre-night values — off, answer only
    expect(saved.custom.scope).toBe("");
    expect(saved.custom.powers).toEqual(["answer"]);

    // the light and full slots were off before the night and stay off
    expect((await fixedSlot("light")).scope).toBe("");
    expect((await fixedSlot("full")).scope).toBe("");
  }, 20_000);

  it("no powers chosen on the batch means the full steward's autonomous powers", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n`,
      [{ id: "WS-0001", touches: ["testapp: src/**"] }],
    );
    ctx.workspaces.set("ws", wsr);
    const d = dispatcher(wsr);
    ctx.dispatchers?.set("ws", d);

    await proposeAndConfirm(["WS-0001"], { on_empty: true });
    d.tick();
    await sleep(150);
    expect((await fixedSlot("custom")).powers).toEqual(["answer", "approve", "accept"]);
  }, 20_000);
});

describe("TEO-0018 — the exclusive move and the restore", () => {
  it("members light covers move to custom for the night and back at close", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n`,
      [
        { id: "WS-0001", touches: ["testapp: src/**"] },
        { id: "WS-0002", status: "done", touches: ["testapp: src/**"] },
      ],
    );
    ctx.workspaces.set("ws", wsr);
    const d = dispatcher(wsr);
    ctx.dispatchers?.set("ws", d);

    // daemon startup creates the fixed slots — in this in-process harness the
    // workspaces join after listen, so the test does the same ensure by hand
    new WorkspaceOps(wsr, sessions, undefined, home).ensureFixedStewards({ session: "test", machine: "test" });
    // the light steward covers everything before the night
    const light = await fixedSlot("light");
    const amend = await post(`/api/mandates/${light.id}/amend?ws=ws`, { scope: "*" });
    expect(amend.status).toBe(200);

    const batchId = await proposeAndConfirm(["WS-0001"], { on_empty: true });
    d.tick();
    await sleep(150);

    // light lost the member by an exact negation — the custom steward alone covers it
    const lightNow = await fixedSlot("light");
    expect(lightNow.scope).toContain("-WS-0001");
    const item: RunItem = { id: "WS-0001", status: "ready", title: "t", domains: [] };
    const itemsById = new Map<string, RunItem>([["WS-0001", item]]);
    expect(matchesDispatchFilter(parseDispatchFilter(lightNow.scope), item, "work", itemsById)).toBe(false);
    const openMembership: RunItem = {
      ...item,
      batch_membership: { open_kind: "seed", batches: [batchId] },
    };
    expect(matchesDispatchFilter(parseDispatchFilter((await fixedSlot("custom")).scope), openMembership, "work", itemsById)).toBe(true);

    // close — every pre-night value comes back byte for byte
    const close = await post(`/api/batches/${batchId}/close?ws=ws`, {});
    expect(close.status).toBe(200);
    d.tick();
    await sleep(150);

    expect((await fixedSlot("light")).scope).toBe("*");
    const custom = await fixedSlot("custom");
    expect(custom.scope).toBe("");
    expect(custom.powers).toEqual(["answer"]);
    expect(await dispatchFilter()).toBe("*");
    const batch = await batchState(batchId);
    expect((batch.saved as { phase: string }).phase).toBe("restored");
  }, 20_000);
});

describe("TEO-0018 — seat actions in the night", () => {
  it("an action under the custom steward on a non-member is refused naming the batch", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: ""\n`,
      [
        { id: "WS-0001", touches: ["testapp: src/**"] },
        { id: "WS-0003", touches: ["testapp: src/**"], question: { text: "may I?" } },
      ],
    );
    ctx.workspaces.set("ws", wsr);
    const d = dispatcher(wsr);
    ctx.dispatchers?.set("ws", d);

    const batchId = await proposeAndConfirm(["WS-0001"], { on_empty: true }, ["answer", "approve"]);
    d.tick();
    await sleep(150);
    const custom = await fixedSlot("custom");

    // WS-0003 is not a member — the refusal names the batch
    const refused = await post(`/api/items/WS-0003/answer?ws=ws`, {
      text: "yes",
      mandate: custom.id,
    });
    expect(refused.status).toBe(403);
    const text = await errText(refused);
    expect(text).toContain(batchId);
    expect(text).toContain("WS-0003");
  }, 20_000);

  it("a member's own seat action passes the batch gate", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: ""\n`,
      [{ id: "WS-0001", status: "waiting", touches: ["testapp: src/**"], question: { text: "may I?" } }],
    );
    ctx.workspaces.set("ws", wsr);
    const d = dispatcher(wsr);
    ctx.dispatchers?.set("ws", d);

    await proposeAndConfirm(["WS-0001"], { on_empty: true }, ["answer", "approve"]);
    d.tick();
    await sleep(150);
    const custom = await fixedSlot("custom");

    const res = await post(`/api/items/WS-0001/answer?ws=ws`, { text: "yes, go", mandate: custom.id });
    expect(res.status).toBe(200);
  }, 20_000);
});

describe("TEO-0018 — grown drafts wait unless #bug or a member's dependency", () => {
  async function grownFixture() {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: ""\n`,
      [
        { id: "WS-0001", status: "in_progress", depends_on: ["WS-0005"], touches: ["testapp: src/**"] },
        // WS-0004: a grown draft that is neither #bug nor a dependency — waits for the human
        { id: "WS-0004", status: "draft", touches: ["testapp: src/**"] },
        // WS-0005: a grown draft a member depends on
        { id: "WS-0005", status: "draft", touches: ["testapp: src/**"] },
        // WS-0006: a grown draft tagged #bug
        { id: "WS-0006", status: "draft", domains: ["#bug"], touches: ["testapp: src/**"] },
      ],
    );
    ctx.workspaces.set("ws", wsr);
    const d = dispatcher(wsr);
    ctx.dispatchers?.set("ws", d);
    const batchId = await proposeAndConfirm(["WS-0001"], { on_empty: true }, ["answer", "approve"]);
    // the three items join as grown members of the batch, sourced on WS-0001
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    for (const id of ["WS-0004", "WS-0005", "WS-0006"]) {
      ops.batches.grow(batchId, { id, reason: "grew in the night", source: "WS-0001" }, { session: "test", machine: "test" });
    }
    d.tick();
    await sleep(150);
    return { wsr, d, batchId };
  }

  it("a grown draft that is neither refuses with the batch named; #bug and dependency approve", async () => {
    const { batchId } = await grownFixture();
    const custom = await fixedSlot("custom");

    const refused = await post(`/api/items/WS-0004/approve?ws=ws`, { mandate: custom.id });
    expect(refused.status).toBe(403);
    const text = await errText(refused);
    expect(text).toContain(batchId);
    expect(text).toContain("grown draft WS-0004");

    // a member's dependency may be approved under the night steward
    const dep = await post(`/api/items/WS-0005/approve?ws=ws`, { mandate: custom.id });
    expect(dep.status).toBe(200);
    // a #bug may be approved under the night steward
    const bug = await post(`/api/items/WS-0006/approve?ws=ws`, { mandate: custom.id });
    expect(bug.status).toBe(200);
  }, 20_000);
});

describe("TEO-0018 — a grown member on an offline machine waits", () => {
  it("the member is not picked and its parent carries the block reason", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: ""\ntargets:\n  pi-prod: { machine: box, app: testapp }\n`,
      [
        { id: "WS-0001", status: "in_progress", touches: ["testapp: src/**"] },
        { id: "WS-0004", status: "ready", parent: "WS-0001", targets: ["@pi-prod"], touches: ["testapp: src/**"] },
        { id: "WS-0005", status: "ready", touches: ["testapp: src/**"] },
      ],
      undefined,
      {
        machines: {
          lap: "---\nid: lap\nhost: lap.local\n---\n",
          box: "---\nid: box\nhost: box.local\n---\n",
        },
        locals: {
          lap: "runner: true\nenv: work\n",
        },
        envs: {
          // the runner reaches nothing in this env — box is offline here
          work: "---\nid: work\ntitle: work\nstatus: active\nreach: []\n---\n",
        },
      },
    );
    ctx.workspaces.set("ws", wsr);
    const d = dispatcher(wsr);
    ctx.dispatchers?.set("ws", d);
    const batchId = await proposeAndConfirm(["WS-0001"], { on_empty: true });
    d.tick();
    await sleep(150);
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    ops.batches.grow(batchId, { id: "WS-0004", reason: "deploy needs the pi", source: "WS-0001" }, { session: "test", machine: "test" });
    ops.batches.grow(batchId, { id: "WS-0005", reason: "ordinary growth", source: "WS-0001" }, { session: "test", machine: "test" });

    d.tick();
    await sleep(400);

    // the wait is recorded on the batch, naming the machine and the reason
    const batch = await batchState(batchId);
    const saved = batch.saved as { offline?: Record<string, { machine: string; reason: string }> };
    expect(saved.offline?.["WS-0004"]?.machine).toBe("box");
    expect(saved.offline?.["WS-0004"]?.reason).toContain("offline");
    // WS-0005 needs no machine — it never waits
    expect(saved.offline?.["WS-0005"]).toBeUndefined();

    // the parent shows the block reason in its Log
    const deadline = Date.now() + 5000;
    let parentText = "";
    while (Date.now() < deadline) {
      parentText = readFileSync(join(wsr.ws.plansDir, "items", "WS", "WS-0001.md"), "utf8");
      if (parentText.includes("WS-0004 waits")) break;
      await sleep(80);
    }
    expect(parentText).toContain(`batch ${batchId}: WS-0004 waits`);
    expect(parentText).toContain("offline");
    // and the member's own file carries the same fact
    const childText = readFileSync(join(wsr.ws.plansDir, "items", "WS", "WS-0004.md"), "utf8");
    expect(childText).toContain(`batch ${batchId} waits`);
  }, 20_000);
});

describe("TEO-0018 — the end rules close the batch", () => {
  it("until closes the batch with the reason recorded", async () => {
    const clock = new FakeClock("2026-01-01T20:00:00.000Z");
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n`,
      [{ id: "WS-0001", touches: ["testapp: src/**"] }],
      clock,
    );
    ctx.workspaces.set("ws", wsr);
    const d = dispatcher(wsr);
    ctx.dispatchers?.set("ws", d);

    const batchId = await proposeAndConfirm(["WS-0001"], {
      on_empty: false,
      until: "2026-01-01T23:00:00.000Z",
    });
    d.tick();
    await sleep(100);
    expect((await batchState(batchId)).state).toBe("open");

    clock.set("2026-01-01T23:00:01.000Z");
    d.tick();
    await sleep(150);
    const batch = await batchState(batchId);
    expect(batch.state).toBe("closed");
    expect(batch.closed_reason).toBe("until");
    // the restore ran in the same sweep
    expect(await dispatchFilter()).toBe("*");
    expect((await fixedSlot("custom")).scope).toBe("");
  }, 20_000);

  it("on_empty closes the batch when no member can still run", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n`,
      [
        { id: "WS-0001", status: "ready", touches: ["testapp: src/**"] },
        { id: "WS-0002", status: "ready", touches: ["testapp: src/**"] },
      ],
    );
    ctx.workspaces.set("ws", wsr);
    const d = dispatcher(wsr);
    ctx.dispatchers?.set("ws", d);

    const batchId = await proposeAndConfirm(["WS-0001", "WS-0002"], { on_empty: true });
    d.tick();
    await sleep(150);
    // both members can still run — the batch stays open
    expect((await batchState(batchId)).state).toBe("open");

    await setStatus(wsr, "WS-0001", "done");
    await setStatus(wsr, "WS-0002", "in_review");
    d.tick();
    await sleep(150);
    const batch = await batchState(batchId);
    expect(batch.state).toBe("closed");
    expect(batch.closed_reason).toBe("empty");
  }, 20_000);

  it("on_empty closes when every member is dispatch blocked", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n`,
      [
        {
          id: "WS-0001",
          status: "ready",
          dispatch_blocked: { reason: "two failed runs" },
          touches: ["testapp: src/**"],
        },
      ],
    );
    ctx.workspaces.set("ws", wsr);
    const d = dispatcher(wsr);
    ctx.dispatchers?.set("ws", d);

    const batchId = await proposeAndConfirm(["WS-0001"], { on_empty: true });
    d.tick();
    await sleep(150);
    const batch = await batchState(batchId);
    expect(batch.state).toBe("closed");
    expect(batch.closed_reason).toBe("empty");
  }, 20_000);

  it("on_empty closes when a ready member's dependency chain ends at a dispatch-blocked member", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n`,
      [
        { id: "WS-0001", status: "ready", depends_on: ["WS-0002"], touches: ["testapp: src/**"] },
        { id: "WS-0002", status: "ready", depends_on: ["WS-0003"], touches: ["testapp: src/**"] },
        {
          id: "WS-0003",
          status: "ready",
          dispatch_blocked: { reason: "two failed runs" },
          touches: ["testapp: src/**"],
        },
      ],
    );
    ctx.workspaces.set("ws", wsr);
    const d = dispatcher(wsr);
    ctx.dispatchers?.set("ws", d);

    const batchId = await proposeAndConfirm(["WS-0001", "WS-0002", "WS-0003"], { on_empty: true });
    d.tick();
    await sleep(150);
    const batch = await batchState(batchId);
    expect(batch.state).toBe("closed");
    expect(batch.closed_reason).toBe("empty");
  }, 20_000);

  it("on_empty closes when a ready member depends on a held member", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n`,
      [
        { id: "WS-0001", status: "ready", depends_on: ["WS-0002"], touches: ["testapp: src/**"] },
        { id: "WS-0002", status: "hold", touches: ["testapp: src/**"] },
      ],
    );
    ctx.workspaces.set("ws", wsr);
    const d = dispatcher(wsr);
    ctx.dispatchers?.set("ws", d);

    const batchId = await proposeAndConfirm(["WS-0001", "WS-0002"], { on_empty: true });
    d.tick();
    await sleep(150);
    const batch = await batchState(batchId);
    expect(batch.state).toBe("closed");
    expect(batch.closed_reason).toBe("empty");
  }, 20_000);

  it("on_empty closes when the members' dependency cycle cannot start", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n`,
      [
        { id: "WS-0001", status: "ready", depends_on: ["WS-0002"], touches: ["testapp: src/**"] },
        { id: "WS-0002", status: "ready", depends_on: ["WS-0001"], touches: ["testapp: src/**"] },
      ],
    );
    ctx.workspaces.set("ws", wsr);
    const d = dispatcher(wsr);
    ctx.dispatchers?.set("ws", d);

    const batchId = await proposeAndConfirm(["WS-0001", "WS-0002"], { on_empty: true });
    d.tick();
    await sleep(150);
    const batch = await batchState(batchId);
    expect(batch.state).toBe("closed");
    expect(batch.closed_reason).toBe("empty");
  }, 20_000);

  it("on_empty stays open when a ready member's key-task dependency is in review and the night can accept", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n`,
      [
        { id: "WS-0001", status: "ready", depends_on: ["WS-0002"], touches: ["testapp: src/**"] },
        { id: "WS-0002", status: "ready", unblocks_on: "done", touches: ["testapp: src/**"] },
      ],
    );
    ctx.workspaces.set("ws", wsr);
    const d = dispatcher(wsr);
    ctx.dispatchers?.set("ws", d);

    const batchId = await proposeAndConfirm(["WS-0001", "WS-0002"], { on_empty: true }, ["answer", "approve", "accept"]);
    d.tick();
    await sleep(150);
    // both members ready — the key task can still run, so the batch stays open
    expect((await batchState(batchId)).state).toBe("open");

    // the key task lands in review; the dependent still waits for its acceptance.
    // the night holds the accept power and nothing on the item reserves the call
    // for the human, so the steward can finish it and the dependent can still run
    await setStatus(wsr, "WS-0002", "in_review");
    d.tick();
    await sleep(150);
    expect((await batchState(batchId)).state).toBe("open");
  }, 20_000);

  it("on_empty closes when a ready member's key-task dependency is in review and the night cannot accept", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n`,
      [
        { id: "WS-0001", status: "ready", depends_on: ["WS-0002"], touches: ["testapp: src/**"] },
        { id: "WS-0002", status: "ready", unblocks_on: "done", touches: ["testapp: src/**"] },
      ],
    );
    ctx.workspaces.set("ws", wsr);
    const d = dispatcher(wsr);
    ctx.dispatchers?.set("ws", d);

    const batchId = await proposeAndConfirm(["WS-0001", "WS-0002"], { on_empty: true }, ["answer", "approve"]);
    d.tick();
    await sleep(150);
    expect((await batchState(batchId)).state).toBe("open");

    // without the accept power the in-review key task cannot finish in the
    // night, so the dependent can never start and the batch closes empty
    await setStatus(wsr, "WS-0002", "in_review");
    d.tick();
    await sleep(150);
    const batch = await batchState(batchId);
    expect(batch.state).toBe("closed");
    expect(batch.closed_reason).toBe("empty");
  }, 20_000);

  it("on_empty closes when the in-review key task's verdict needs the human although the night can accept", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n`,
      [
        { id: "WS-0001", status: "ready", depends_on: ["WS-0002"], touches: ["testapp: src/**"] },
        {
          id: "WS-0002",
          status: "ready",
          unblocks_on: "done",
          touches: ["testapp: src/**"],
          extra: [
            "ai_review:",
            "  verdict: ok",
            "  reviewed_by: reviewer@test#1234",
            '  reviewed_at: "2026-11-23T00:00:00.000Z"',
            "  needs_human: true",
          ],
        },
      ],
    );
    ctx.workspaces.set("ws", wsr);
    const d = dispatcher(wsr);
    ctx.dispatchers?.set("ws", d);

    const batchId = await proposeAndConfirm(["WS-0001", "WS-0002"], { on_empty: true }, ["answer", "approve", "accept"]);
    d.tick();
    await sleep(150);
    expect((await batchState(batchId)).state).toBe("open");

    // the accept power does not help — the review reserves the call for the
    // human, so the key task cannot finish in the night and the batch closes
    await setStatus(wsr, "WS-0002", "in_review");
    d.tick();
    await sleep(150);
    const batch = await batchState(batchId);
    expect(batch.state).toBe("closed");
    expect(batch.closed_reason).toBe("empty");
  }, 20_000);

  it("on_empty closes when the only open member is a grown draft held for the human", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n`,
      [
        { id: "WS-0001", status: "ready", touches: ["testapp: src/**"] },
        { id: "WS-0004", status: "draft", touches: ["testapp: src/**"] },
      ],
    );
    ctx.workspaces.set("ws", wsr);
    const d = dispatcher(wsr);
    ctx.dispatchers?.set("ws", d);

    const batchId = await proposeAndConfirm(["WS-0001"], { on_empty: true });
    d.tick();
    await sleep(150);
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    ops.batches.grow(batchId, { id: "WS-0004", reason: "grew in the night", source: "WS-0001" }, { session: "test", machine: "test" });
    await setStatus(wsr, "WS-0001", "done");

    d.tick();
    await sleep(150);
    const batch = await batchState(batchId);
    expect(batch.state).toBe("closed");
    expect(batch.closed_reason).toBe("empty");
  }, 20_000);

  it("on_empty stays open while a grown dependency draft can still be approved and run", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n`,
      [
        { id: "WS-0001", status: "ready", depends_on: ["WS-0005"], touches: ["testapp: src/**"] },
        { id: "WS-0005", status: "draft", touches: ["testapp: src/**"] },
      ],
    );
    ctx.workspaces.set("ws", wsr);
    const d = dispatcher(wsr);
    ctx.dispatchers?.set("ws", d);

    const batchId = await proposeAndConfirm(["WS-0001"], { on_empty: true });
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    ops.batches.grow(batchId, { id: "WS-0005", reason: "dependency work", source: "WS-0001" }, { session: "test", machine: "test" });
    d.tick();
    await sleep(150);
    await setStatus(wsr, "WS-0001", "done");

    d.tick();
    await sleep(150);
    expect((await batchState(batchId)).state).toBe("open");
  }, 20_000);

  it("on_empty closes when the only member is on hold", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n`,
      [{ id: "WS-0001", status: "hold", touches: ["testapp: src/**"] }],
    );
    ctx.workspaces.set("ws", wsr);
    const d = dispatcher(wsr);
    ctx.dispatchers?.set("ws", d);

    const batchId = await proposeAndConfirm(["WS-0001"], { on_empty: true });
    d.tick();
    await sleep(150);
    const batch = await batchState(batchId);
    expect(batch.state).toBe("closed");
    expect(batch.closed_reason).toBe("empty");
  }, 20_000);

  it("on_empty closes for an unanswered question when the night cannot answer", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n`,
      [{ id: "WS-0001", status: "waiting", question: { text: "human input needed" }, touches: ["testapp: src/**"] }],
    );
    ctx.workspaces.set("ws", wsr);
    const d = dispatcher(wsr);
    ctx.dispatchers?.set("ws", d);

    const batchId = await proposeAndConfirm(["WS-0001"], { on_empty: true }, ["approve"]);
    d.tick();
    await sleep(150);
    const batch = await batchState(batchId);
    expect(batch.state).toBe("closed");
    expect(batch.closed_reason).toBe("empty");
  }, 20_000);

  it("on_empty stays open when the night can answer the member's question", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n`,
      [{ id: "WS-0001", status: "waiting", question: { text: "human input needed" }, touches: ["testapp: src/**"] }],
    );
    ctx.workspaces.set("ws", wsr);
    const d = dispatcher(wsr);
    ctx.dispatchers?.set("ws", d);

    const batchId = await proposeAndConfirm(["WS-0001"], { on_empty: true }, ["answer"]);
    d.tick();
    await sleep(150);
    expect((await batchState(batchId)).state).toBe("open");
  }, 20_000);

  it("max_questions closes the batch when the members' open questions reach it", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n`,
      [
        { id: "WS-0001", status: "waiting", question: { text: "one" }, touches: ["testapp: src/**"] },
        { id: "WS-0002", status: "waiting", question: { text: "two" }, touches: ["testapp: src/**"] },
      ],
    );
    ctx.workspaces.set("ws", wsr);
    const d = dispatcher(wsr);
    ctx.dispatchers?.set("ws", d);

    const batchId = await proposeAndConfirm(["WS-0001", "WS-0002"], { on_empty: false, max_questions: 2 });
    d.tick();
    await sleep(150);
    const batch = await batchState(batchId);
    expect(batch.state).toBe("closed");
    expect(batch.closed_reason).toBe("questions");
  }, 20_000);

  it("max_failures closes the batch after enough failed member runs", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n`,
      [{ id: "WS-0001", touches: ["testapp: src/**"] }],
    );
    ctx.workspaces.set("ws", wsr);
    const d = dispatcher(wsr);
    ctx.dispatchers?.set("ws", d);

    const batchId = await proposeAndConfirm(["WS-0001"], { on_empty: false, max_failures: 2 });
    d.tick();
    await sleep(150);
    expect((await batchState(batchId)).state).toBe("open");

    // two failed runs on the member — recorded through the dispatcher's own memory
    (d as never as { recordItemFailure: (id: string, why: string) => void }).recordItemFailure("WS-0001", "exit 1");
    (d as never as { recordItemFailure: (id: string, why: string) => void }).recordItemFailure("WS-0001", "exit 1");
    d.tick();
    await sleep(150);
    const batch = await batchState(batchId);
    expect(batch.state).toBe("closed");
    expect(batch.closed_reason).toBe("failures");
  }, 20_000);
});

describe("TEO-0018 — close returns unfinished members to the pool", () => {
  it("members not done or in review get the from-batch mark; done and review members do not", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n`,
      [
        { id: "WS-0001", status: "ready", touches: ["testapp: src/**"] },
        { id: "WS-0002", status: "ready", touches: ["testapp: src/**"] },
        { id: "WS-0003", status: "ready", touches: ["testapp: src/**"] },
      ],
    );
    ctx.workspaces.set("ws", wsr);
    const d = dispatcher(wsr);
    ctx.dispatchers?.set("ws", d);

    const batchId = await proposeAndConfirm(["WS-0001", "WS-0002", "WS-0003"], { on_empty: false, until: "2020-01-01T00:00:00.000Z" });
    // seeds join runnable — done and in_review arrive only after the confirm
    await setStatus(wsr, "WS-0002", "done");
    await setStatus(wsr, "WS-0003", "in_review");
    // the until date is already past — the first tick both starts and closes the night
    d.tick();
    await sleep(400);
    const batch = await batchState(batchId);
    expect(batch.state).toBe("closed");

    const deadline = Date.now() + 5000;
    let readyText = "";
    while (Date.now() < deadline) {
      readyText = readFileSync(join(wsr.ws.plansDir, "items", "WS", "WS-0001.md"), "utf8");
      if (readyText.includes(`from batch ${batchId}`)) break;
      await sleep(80);
    }
    expect(readyText).toContain(`from batch ${batchId}`);
    expect(readyText).toContain("status: ready");
    expect(readFileSync(join(wsr.ws.plansDir, "items", "WS", "WS-0002.md"), "utf8")).not.toContain("from batch");
    expect(readFileSync(join(wsr.ws.plansDir, "items", "WS", "WS-0003.md"), "utf8")).not.toContain("from batch");

    // no run starts for a member from the batch after close — batch:
    // matches open batches only, and the dispatcher filter is restored anyway
    const memberships = batchMembershipsFromBatches([await batchState(batchId)]);
    expect(memberships.get("WS-0001")?.open_kind).toBeUndefined();
    expect(memberships.get("WS-0001")?.batches).toEqual([batchId]);
    const item: RunItem = {
      id: "WS-0001",
      status: "ready",
      title: "t",
      domains: [],
      batch_membership: memberships.get("WS-0001"),
    };
    const itemsById = new Map<string, RunItem>([["WS-0001", item]]);
    expect(matchesDispatchFilter(parseDispatchFilter("batch:"), item, "work", itemsById)).toBe(false);
  }, 20_000);
});

describe("TEO-0018 — the night picks members only", () => {
  it("a member starts running under batch: and a non-member never starts", async () => {
    writeMachineRunCoder(fakeCoder());
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "WS-0099"\n`,
      [
        { id: "WS-0001", touches: ["testapp: src/**"] },
        { id: "WS-0002", touches: ["testapp: src/**"] },
        { id: "WS-0003", touches: ["testapp: src/**"] },
      ],
    );
    ctx.workspaces.set("ws", wsr);
    const d = dispatcher(wsr);
    ctx.dispatchers?.set("ws", d);

    // the pre-night filter matches nothing real — nothing starts before the night
    d.tick();
    await sleep(250);
    expect(events.filter((e) => e.kind === "dispatch_start")).toHaveLength(0);

    await proposeAndConfirm(["WS-0001", "WS-0002"], { on_empty: false, until: "2999-01-01T00:00:00.000Z" });
    d.tick();
    await untilEvent("dispatch_start", 1);
    await sleep(250);
    const started = events.filter((e) => e.kind === "dispatch_start").map((e) => String(e.data.id));
    expect(started.length).toBeGreaterThanOrEqual(1);
    for (const id of started) expect(["WS-0001", "WS-0002"]).toContain(id);
    expect(started).not.toContain("WS-0003");

    // further ticks keep the rule while the night lasts
    d.tick();
    await sleep(250);
    expect(events.filter((e) => e.kind === "dispatch_start").map((e) => String(e.data.id))).not.toContain("WS-0003");
  }, 20_000);
});

describe("TEO-0018 — a machine down at the close still converges back", () => {
  it("a dispatcher that returns with filter batch: after the restore puts its saved value back", async () => {
    const wsr = await makeWs(`dispatch:\n  enabled: true\n  filter: "*"\n`, [
      { id: "WS-0001", touches: ["testapp: src/**"] },
    ]);
    ctx.workspaces.set("ws", wsr);
    const d = dispatcher(wsr);
    ctx.dispatchers?.set("ws", d);
    await proposeAndConfirm(["WS-0001"], { on_empty: false, until: "2020-01-01T00:00:00.000Z" });
    d.tick();
    await sleep(250);
    // the night opened and closed — this machine is fully restored
    expect((d as unknown as { filter: { raw: string } }).filter.raw).toBe("*");

    // a second machine that was down through the close comes back with the
    // night's leftover filter in its persisted state — the sweep must still
    // converge it to the value the batch record saved for it
    const late = dispatcher(wsr);
    ctx.dispatchers?.set("ws", late);
    late.update({ filter: "batch:" });
    expect((late as unknown as { filter: { raw: string } }).filter.raw).toBe("batch:");
    late.tick();
    await sleep(250);
    expect((late as unknown as { filter: { raw: string } }).filter.raw).toBe("*");
  }, 20_000);

  it("a returning machine uses the newest closed batch that saved its filter", async () => {
    const wsr = await makeWs(`dispatch:\n  enabled: true\n  filter: "*"\n`, [
      { id: "WS-0001", touches: ["testapp: src/**"] },
    ]);
    ctx.workspaces.set("ws", wsr);
    const d = dispatcher(wsr);
    ctx.dispatchers?.set("ws", d);

    const firstId = await proposeAndConfirm(["WS-0001"], { on_empty: false });
    d.tick();
    await sleep(150);
    expect(await dispatchFilter()).toBe("batch:");
    expect((await post(`/api/batches/${firstId}/close?ws=ws`, {})).status).toBe(200);
    d.tick();
    await sleep(150);
    expect(await dispatchFilter()).toBe("*");

    d.update({ filter: "WS-0001" });
    const secondId = await proposeAndConfirm(["WS-0001"], { on_empty: false });
    d.tick();
    await sleep(150);
    expect(await dispatchFilter()).toBe("batch:");
    expect((await post(`/api/batches/${secondId}/close?ws=ws`, {})).status).toBe(200);
    d.tick();
    await sleep(150);
    expect(await dispatchFilter()).toBe("WS-0001");

    const late = dispatcher(wsr);
    ctx.dispatchers?.set("ws", late);
    late.update({ filter: "batch:" });
    late.tick();
    await sleep(150);
    expect((late as unknown as { filter: { raw: string } }).filter.raw).toBe("WS-0001");
  }, 20_000);

  it("close leaves the local filter unchanged when only another machine has a saved filter", async () => {
    const wsr = await makeWs(`dispatch:\n  enabled: true\n  filter: "WS-0001"\n`, [
      { id: "WS-0001", touches: ["testapp: src/**"] },
    ]);
    ctx.workspaces.set("ws", wsr);
    const d = dispatcher(wsr);
    ctx.dispatchers?.set("ws", d);

    const batchId = await proposeAndConfirm(["WS-0001"], { on_empty: false });
    d.tick();
    await sleep(150);
    expect(await dispatchFilter()).toBe("batch:");

    // the shared record can name only the machine that joined the night —
    // a machine that was not there must not inherit that machine's fallback
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const saved = (await batchState(batchId)).saved as Record<string, unknown>;
    ops.batches.saveNight(batchId, {
      ...saved,
      dispatch_filter: "*",
      dispatch_filters: { other: "*" },
    });
    expect((await post(`/api/batches/${batchId}/close?ws=ws`, {})).status).toBe(200);

    d.update({ filter: "WS-0001" });
    d.tick();
    await sleep(150);
    expect((d as unknown as { filter: { raw: string } }).filter.raw).toBe("WS-0001");
  }, 20_000);

  it("a closed batch restores before a newly confirmed open batch saves its values", async () => {
    const wsr = await makeWs(`dispatch:\n  enabled: true\n  filter: "*"\n`, [
      { id: "WS-0001", touches: ["testapp: src/**"] },
    ]);
    ctx.workspaces.set("ws", wsr);
    const d = dispatcher(wsr);
    ctx.dispatchers?.set("ws", d);

    const firstId = await proposeAndConfirm(["WS-0001"], { on_empty: false });
    d.tick();
    await sleep(150);
    expect(await dispatchFilter()).toBe("batch:");
    expect((await post(`/api/batches/${firstId}/close?ws=ws`, {})).status).toBe(200);

    const secondId = await proposeAndConfirm(["WS-0001"], { on_empty: false });
    d.tick();
    await sleep(150);

    const saved = (await batchState(secondId)).saved as {
      dispatch_filter: string;
      dispatch_filters?: Record<string, string>;
      custom: { scope: string };
    };
    expect(saved.dispatch_filter).toBe("*");
    expect(saved.dispatch_filters?.test).toBe("*");
    expect(saved.custom.scope).toBe("");
    expect(await dispatchFilter()).toBe("batch:");
  }, 20_000);
});

describe("TEO-0018 — a restart keeps the night alive", () => {
  it("a new dispatcher on the same files keeps the batch open and restarts the steward seat", async () => {
    writeMachineRunSteward(fakeSteward());
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n`,
      [{ id: "WS-0001", status: "waiting", question: { text: "still open" }, touches: ["testapp: src/**"] }],
    );
    ctx.workspaces.set("ws", wsr);
    const d1 = dispatcher(wsr);
    ctx.dispatchers?.set("ws", d1);

    const batchId = await proposeAndConfirm(["WS-0001"], { on_empty: false, until: "2999-01-01T00:00:00.000Z" }, ["answer"]);
    d1.tick();
    await untilEvent("steward_start", 1);
    expect(events.filter((e) => e.kind === "steward_start").length).toBeGreaterThanOrEqual(1);
    expect(await dispatchFilter()).toBe("batch:");

    // the daemon restarts — a new dispatcher reads the same persisted state
    d1.stopAll();
    ctx.dispatchers?.delete("ws");
    events.length = 0;
    const d2 = dispatcher(wsr);
    ctx.dispatchers?.set("ws", d2);

    expect(await dispatchFilter()).toBe("batch:");
    expect((await batchState(batchId)).state).toBe("open");
    expect((await fixedSlot("custom")).scope).toBe("batch:");

    d2.tick();
    await untilEvent("steward_start", 1);
    const starts = events.filter((e) => e.kind === "steward_start");
    expect(starts.length).toBeGreaterThanOrEqual(1);
    const custom = await fixedSlot("custom");
    expect(starts[0].data.mandate).toBe(custom.id);
    expect((starts[0].data.items as string[]).includes("WS-0001")).toBe(true);
    expect((await batchState(batchId)).state).toBe("open");
  }, 30_000);
});

import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace, type LoadedWorkspace } from "../src/core/config/config.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { WorkspaceOps } from "../src/daemon/api/ops.js";
import { Dispatcher } from "../src/daemon/dispatch/dispatch.js";
import type { WorkspaceRuntime } from "../src/daemon/server/context.js";

/**
 * TE-0799 — the effective lowest tier and review depth. An App's
 * `min_tier` policy refuses a claim from a session whose declared tier
 * sits below it (an undeclared tier refuses with a declare-a-tier hint),
 * dispatch folds min_tier into the item's tier so it never picks an
 * under-tier actor, and an effective `review: deep` makes the review
 * pick use the deep review model whatever the item's tier. With no
 * policies claim and dispatch behave as before.
 */

let home: string;
let sessions: SessionRegistry;
const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
const activeDispatchers: Dispatcher[] = [];

interface SeedItem {
  id: string;
  status?: string;
  tier?: string;
  touches?: string[];
  domains?: string[];
  submittedModel?: string;
}

async function makeWs(
  config: string,
  seedItems: SeedItem[],
): Promise<WorkspaceRuntime> {
  const root = join(home, `ws-${Math.random().toString(36).slice(2, 7)}`);
  const plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  mkdirSync(join(plans, "claims"), { recursive: true });
  mkdirSync(join(root, "apps"), { recursive: true });
  const prefixes = new Set<string>(["WS"]);
  for (const item of seedItems) prefixes.add(item.id.split("-")[0]);
  const extraProjects = [...prefixes]
    .filter((prefix) => prefix !== "WS")
    .map((prefix) => `  proj_${prefix.toLowerCase()}: { prefix: ${prefix} }`)
    .join("\n");
  const projectsYaml = extraProjects ? `projects:\n${extraProjects}\n` : "";
  writeFileSync(
    join(plans, "workspace.yaml"),
    `name: ws\nprefix: WS\n${projectsYaml}packs: [teamengage, apps]\nsync: manual\nresources:\n  self: { kind: git, path: ., worktree: false }\n${config}`,
  );
  writeFileSync(join(root, "apps", "mavlink.app.md"), MAVLINK_APP);
  writeFileSync(join(root, "apps", "studio.app.md"), STUDIO_APP);
  for (const item of seedItems) {
    const lines = [
      `id: ${item.id}`,
      "type: task",
      `title: ${item.id}`,
      `status: ${item.status ?? "ready"}`,
    ];
    if (item.tier) lines.push(`tier: ${item.tier}`);
    if (item.touches?.length) lines.push(`touches: [${item.touches.map((t) => JSON.stringify(t)).join(", ")}]`);
    if (item.domains?.length) lines.push(`domains: [${item.domains.join(", ")}]`);
    if (item.submittedModel) lines.push(`submitted_model: ${item.submittedModel}`);
    lines.push("version: 1");
    writeFileSync(
      join(plans, "items", "WS", `${item.id}.md`),
      `---\n${lines.join("\n")}\n---\n\n## Summary\nx\n`,
    );
  }
  for (const dir of [plans, root]) {
    try {
      execFileSync("git", ["init", "-b", "main"], { cwd: dir });
      execFileSync("git", ["config", "user.email", "t@t"], { cwd: dir });
      execFileSync("git", ["config", "user.name", "t"], { cwd: dir });
      execFileSync("git", ["add", "-A"], { cwd: dir });
      execFileSync("git", ["commit", "-m", "init"], { cwd: dir });
    } catch {
      /* already a repo */
    }
  }
  const ws: LoadedWorkspace = resolveWorkspace(root, { home });
  const store = new PlansStore(ws, "test");
  await store.init();
  return { ws, store };
}

const MAVLINK_APP = `---
id: droneengage_mavlink
title: mavlink module
status: active
kind: module
repo: droneengage_mavlink
domains: [mavlink]
---

the mavlink app
`;
const STUDIO_APP = `---
id: droneengage_studio
title: studio sim
status: active
kind: module
repo: droneengage_studio
aliases: [studio-sim]
domains: [simulation]
---

the studio app
`;

const MIN_TIER_WS = `app_policies:\n  droneengage_mavlink: {autonomy: approve_each, min_tier: standard}\n  droneengage_studio: {autonomy: auto_accept}\napp_groups:\n  robotics: [droneengage_mavlink]\n`;
const REVIEW_DEEP_WS = `review_models:\n  deep: deep-model\n  quick: quick-model\n  deep_from_tier: heavy\napp_policies:\n  droneengage_mavlink: {autonomy: approve_each, review: deep}\n`;

function dispatcher(wsr: WorkspaceRuntime): Dispatcher {
  const instance = new Dispatcher(wsr, sessions, home, (kind, data) =>
    events.push({ kind, data }),
  );
  activeDispatchers.push(instance);
  return instance;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function untilEvent(kind: string, count: number, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (events.filter((e) => e.kind === kind).length < count && Date.now() < deadline) {
    await sleep(40);
  }
}

beforeAll(() => {
  delete process.env.TE_SESSION;
  home = mkdtempSync(join(tmpdir(), "te-policy-tier-"));
  sessions = new SessionRegistry("test");
});

afterEach(() => {
  while (activeDispatchers.length) activeDispatchers.pop()?.stopAll();
  for (const session of sessions.list()) sessions.disconnect(session.id);
  events.length = 0;
  rmSync(join(home, ".teamengage", "machine.yaml"), { force: true });
  rmSync(join(home, "dispatch"), { recursive: true, force: true });
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("min_tier at claim (TE-0799)", () => {
  it("a light session cannot claim — the refusal names the App and the tier", async () => {
    const wsr = await makeWs(MIN_TIER_WS, [
      { id: "WS-0001", touches: ["droneengage_mavlink: src/**"] },
    ]);
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const light = (await ops.hello("lite-agent", undefined, "light")).session;
    await expect(ops.claim("WS-0001", light)).rejects.toThrow(
      /min_tier standard.*droneengage_mavlink|droneengage_mavlink.*min_tier standard/,
    );
  });

  it("an undeclared tier refuses with a declare-a-tier hint", async () => {
    const wsr = await makeWs(MIN_TIER_WS, [
      { id: "WS-0001", touches: ["droneengage_mavlink: src/**"] },
    ]);
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const untiered = (await ops.hello("plain-agent")).session;
    await expect(ops.claim("WS-0001", untiered)).rejects.toThrow(/declares no tier/);
  });

  it("a standard session claims the same item", async () => {
    const wsr = await makeWs(MIN_TIER_WS, [
      { id: "WS-0001", touches: ["droneengage_mavlink: src/**"] },
    ]);
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const std = (await ops.hello("std-agent", undefined, "standard")).session;
    const r = await ops.claim("WS-0001", std);
    expect(r.claim.item).toBe("WS-0001");
  });

  it("with no policies a light session claims as today", async () => {
    const wsr = await makeWs("", [
      { id: "WS-0001", touches: ["droneengage_mavlink: src/**"] },
    ]);
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const light = (await ops.hello("lite-agent", undefined, "light")).session;
    const r = await ops.claim("WS-0001", light);
    expect(r.claim.item).toBe("WS-0001");
  });
});

describe("min_tier and review depth at dispatch (TE-0799)", () => {
  it("dispatch never picks the light coder for a min_tier item", async () => {
    const wsr = await makeWs(
      `${MIN_TIER_WS}dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 2\n  agents:\n    - { role: coder, tier: light, command: "sleep 30 #light" }\n    - { role: coder, tier: standard, command: "sleep 30 #standard" }\n`,
      [
        { id: "WS-0001", touches: ["droneengage_mavlink: src/**"] },
        { id: "WS-0002", touches: ["droneengage_studio: src/**"] },
      ],
    );
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const d = dispatcher(wsr);
    // a work pick holds pendingClaim until the spawned coder claims —
    // write the claim straight to the index so the next tick may start
    d.tick();
    await untilEvent("dispatch_start", 1);
    const first = events.filter((e) => e.kind === "dispatch_start").at(-1);
    ops.index.setClaim({
      item: String(first?.data.id),
      holder: sessions.hello("sleep").id,
      machine: "test",
      claimed_at: new Date().toISOString(),
      last_seen: new Date().toISOString(),
      targets: [],
    });
    d.tick();
    await untilEvent("dispatch_start", 2);
    const starts = events.filter((e) => e.kind === "dispatch_start");
    expect(starts.find((s) => s.data.id === "WS-0001")?.data.command).toBe(
      "sleep 30 #standard",
    );
    // the studio item carries no min_tier — the light coder may take it
    expect(starts.find((s) => s.data.id === "WS-0002")?.data.command).toBe(
      "sleep 30 #light",
    );
  });

  it("an untiered coder is never picked for a min_tier item but still takes a policy-free one", async () => {
    const wsr = await makeWs(
      `${MIN_TIER_WS}dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 2\n  agents:\n    - { role: coder, command: "sleep 30 #untiered" }\n    - { role: coder, tier: standard, command: "sleep 30 #standard" }\n`,
      [
        { id: "WS-0001", touches: ["droneengage_mavlink: src/**"] },
        { id: "WS-0002", touches: ["droneengage_studio: src/**"] },
      ],
    );
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const d = dispatcher(wsr);
    d.tick();
    await untilEvent("dispatch_start", 1);
    const first = events.filter((e) => e.kind === "dispatch_start").at(-1);
    ops.index.setClaim({
      item: String(first?.data.id),
      holder: sessions.hello("sleep").id,
      machine: "test",
      claimed_at: new Date().toISOString(),
      last_seen: new Date().toISOString(),
      targets: [],
    });
    d.tick();
    await untilEvent("dispatch_start", 2);
    const starts = events.filter((e) => e.kind === "dispatch_start");
    // the min_tier item goes to the standard coder — the untiered one is refused
    expect(starts.find((s) => s.data.id === "WS-0001")?.data.command).toBe(
      "sleep 30 #standard",
    );
    // the studio item carries no min_tier — the untiered coder may take it
    expect(starts.find((s) => s.data.id === "WS-0002")?.data.command).toBe(
      "sleep 30 #untiered",
    );
  });

  it("an item tier below min_tier counts as min_tier — a light stored tier does not admit the light coder", async () => {
    const wsr = await makeWs(
      `${MIN_TIER_WS}dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n  agents:\n    - { role: coder, tier: light, command: "sleep 30 #light" }\n    - { role: coder, tier: standard, command: "sleep 30 #standard" }\n`,
      [{ id: "WS-0001", tier: "light", touches: ["droneengage_mavlink: src/**"] }],
    );
    const d = dispatcher(wsr);
    d.tick();
    await untilEvent("dispatch_start", 1);
    const starts = events.filter((e) => e.kind === "dispatch_start");
    expect(starts).toHaveLength(1);
    expect(starts[0].data.command).toBe("sleep 30 #standard");
  });

  it("review: deep makes the review pick use the deep model even at tier light", async () => {
    const wsr = await makeWs(
      `${REVIEW_DEEP_WS}dispatch:\n  enabled: true\n  max_issues: 2\n  filter: "*"\n  agents:\n    - { role: reviewer, command: "true --model quick-model" }\n    - { role: reviewer, command: "true --model deep-model" }\n`,
      [
        { id: "WS-0001", status: "in_review", tier: "light", touches: ["droneengage_mavlink: src/**"] },
        { id: "WS-0002", status: "in_review", tier: "light", touches: ["droneengage_studio: src/**"] },
      ],
    );
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    for (const [index, id] of ["WS-0001", "WS-0002"].entries()) {
      ops.index.setClaim({
        item: id,
        holder: `author@test#aa${index}`,
        machine: "test",
        claimed_at: new Date().toISOString(),
        last_seen: new Date().toISOString(),
        targets: [],
      });
    }
    const d = dispatcher(wsr);
    d.tick();
    await untilEvent("dispatch_start", 2);
    const starts = events.filter((e) => e.kind === "dispatch_start");
    expect(starts).toHaveLength(2);
    // mavlink's review:deep policy forces the deep model at tier light
    expect(starts.find((s) => s.data.id === "WS-0001")?.data.command).toBe(
      "true --model deep-model",
    );
    // studio has no review policy — today's deep_from_tier rule: light → quick pool,
    // first configured reviewer (quick-model) qualifies
    expect(starts.find((s) => s.data.id === "WS-0002")?.data.command).toBe(
      "true --model quick-model",
    );
  });
});

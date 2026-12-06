import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import YAML from "yaml";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { startDaemon, type DaemonHandle } from "../src/daemon/server/server.js";
import type { DaemonCtx } from "../src/daemon/server/context.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { EventBus } from "../src/daemon/api/events.js";
import { registerAgentRoutes, SESSION_HEADER } from "../src/agent/http.js";
import { registerApiRoutes } from "../src/daemon/api/api.js";

/**
 * TE-0578 / PS4, acceptance 5: GET /agent/view/<id> output must be
 * byte-equal before and after the pack-screen change. The baselines in
 * test/fixtures/agent-view-baseline/ were recorded by running THIS file
 * at the pre-change commit af23d7c (TE_VIEW_BASELINE_OUT=<dir> npx vitest
 * run test/agent-view-baseline.test.ts) against the shipped teamengage
 * pack — unmodified, so its own views (plans, ideas, discussions) are
 * the ones compared. The fixture workspace below is fixed, so the same
 * items render on both sides of the change.
 */

const BASELINE_DIR = fileURLToPath(
  new URL("./fixtures/agent-view-baseline/", import.meta.url),
);
const CAPTURE_DIR = process.env.TE_VIEW_BASELINE_OUT;

let home: string;
let daemon: DaemonHandle;
let token: string;
let viewIds: string[];

const url = (p: string) => `${daemon.url}${p}`;

async function call(path: string): Promise<{ status: number; text: string }> {
  const res = await fetch(url(path), { headers: { [SESSION_HEADER]: token } });
  return { status: res.status, text: await res.text() };
}

const api = (path: string) =>
  fetch(url(path), { headers: { authorization: `Bearer ${daemon.token}` } });

/** frontmatter fields, one `key: value` or block list per line group */
function item(
  id: string,
  type: string,
  status: string,
  fields: Record<string, string | string[] | number> = {},
): string {
  const lines = [
    "---",
    `id: ${id}`,
    `type: ${type}`,
    `title: ${id} title`,
    `status: ${status}`,
    "version: 1",
  ];
  for (const [key, value] of Object.entries(fields)) {
    if (Array.isArray(value)) {
      lines.push(`${key}:`);
      for (const v of value) lines.push(`  - ${v}`);
    } else {
      lines.push(`${key}: ${value}`);
    }
  }
  lines.push("---", "", "## Summary", "x", "");
  return lines.join("\n");
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-view-baseline-"));
  const root = join(home, "ws");
  const plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items", "VW"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    // naming ops too puts pack loading on the registry path — the frozen
    // pre-change workspace pack below wins over the shipped pack, so this
    // test keeps measuring the old string-columns shape after the shipped
    // pack gains object columns (TE-0620 / PG3)
    "name: ws\nprefix: VW\npacks: [teamengage, ops]\nresources:\n  self: { kind: git, path: ., worktree: false }\n",
  );
  mkdirSync(join(root, "packs", "teamengage", "screens"), { recursive: true });
  writeFileSync(
    join(root, "packs", "teamengage", "pack.yaml"),
    readFileSync(join(BASELINE_DIR, "pack.yaml"), "utf8"),
  );
  writeFileSync(
    join(root, "packs", "teamengage", "screens", "plans.js"),
    readFileSync(join(BASELINE_DIR, "screens", "plans.js"), "utf8"),
  );

  // every type the pack's views read: the plans tree (epic root, task /
  // bug / wish / spike children via the contains edge), the ideas list
  // and the discussions list — with the column fields each view prints
  const items: Array<[string, string, string, Record<string, string | string[] | number>]> = [
    ["VW-0001", "epic", "in_progress", { project: "alpha", domains: ["kernel"] }],
    [
      "VW-0002",
      "task",
      "done",
      { parent: "VW-0001", project: "alpha", domains: ["web"], tier: "light", depends_on: ["VW-0003"] },
    ],
    [
      "VW-0003",
      "task",
      "ready",
      { parent: "VW-0001", project: "beta", domains: ["web", "packs"], tier: "heavy" },
    ],
    ["VW-0004", "bug", "in_progress", { parent: "VW-0001", project: "beta", domains: ["kernel"] }],
    ["VW-0005", "wish", "done", { parent: "VW-0001", project: "alpha", domains: ["web"] }],
    ["VW-0006", "spike", "ready", { project: "gamma", domains: ["ops"] }],
    [
      "VW-0007",
      "idea",
      "ready",
      { project: "gamma", domains: ["docs"], relates: ["VW-0008"], supersedes: ["VW-0009"] },
    ],
    ["VW-0008", "idea", "done", { project: "gamma", domains: ["docs"] }],
    ["VW-0009", "idea", "dropped", { project: "gamma", domains: ["docs"] }],
    ["VW-0010", "discussion", "ready", { project: "delta", domains: ["ops"] }],
    ["VW-0011", "discussion", "done", { project: "epsilon", domains: ["ops", "docs"] }],
  ];
  for (const [id, type, status, fields] of items) {
    writeFileSync(join(plans, "items", "VW", `${id}.md`), item(id, type, status, fields));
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
  const ctx: DaemonCtx = {
    home,
    machine: "test",
    workspaces: new Map([["ws", { ws, store }]]),
    sessions: new SessionRegistry("test"),
    bus: new EventBus(),
  };
  daemon = await startDaemon({
    home,
    register: (app) => {
      registerAgentRoutes(app, ctx);
      registerApiRoutes(app, ctx);
    },
  });

  const hello = await fetch(url("/agent/hello"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ agent: "view-baseline" }),
  });
  token = /^token (\S+)/m.exec(await hello.text())![1];

  // the view ids the frozen pre-change pack declares — every view of the pack
  const packPath = join(BASELINE_DIR, "pack.yaml");
  const packYaml = YAML.parse(readFileSync(packPath, "utf8"));
  viewIds = packYaml.views.map((v: { id: string }) => v.id);
  expect(viewIds.length).toBeGreaterThan(0);
}, 60_000);

afterAll(async () => {
  await daemon.close();
  rmSync(home, { recursive: true, force: true });
});

describe("GET /agent/view/<id> byte-equality with the af23d7c baseline (TE-0578 / PS4)", () => {
  it("every view of the teamengage pack renders byte-identical output", async () => {
    for (const id of viewIds) {
      const r = await call(`/agent/view/${id}`);
      expect(r.status).toBe(200);
      if (CAPTURE_DIR !== undefined) {
        mkdirSync(CAPTURE_DIR, { recursive: true });
        writeFileSync(join(CAPTURE_DIR, `${id}.txt`), r.text);
        continue;
      }
      const baseline = readFileSync(join(BASELINE_DIR, `${id}.txt`), "utf8");
      expect(r.text).toBe(baseline);
    }
  });
});

describe("GET /api/view/plans string-column compatibility (TE-0620 / PG3)", () => {
  it("answers the same JSON data for a pack whose columns are strings", async () => {
    const res = await api("/api/view/plans");
    expect(res.status).toBe(200);
    const data = await res.json();
    if (CAPTURE_DIR !== undefined) {
      mkdirSync(CAPTURE_DIR, { recursive: true });
      writeFileSync(join(CAPTURE_DIR, "plans.json"), `${JSON.stringify(data, null, 2)}\n`);
      return;
    }
    const baseline = JSON.parse(readFileSync(join(BASELINE_DIR, "plans.json"), "utf8"));
    expect(data).toEqual(baseline);
  });
});

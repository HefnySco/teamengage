import { describe, it, expect, beforeAll, afterAll } from "vitest";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import YAML from "yaml";
import { FakeClock } from "../src/core/clock/clock.js";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { startDaemon, type DaemonHandle } from "../src/daemon/server/server.js";
import type { DaemonCtx } from "../src/daemon/server/context.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { EventBus } from "../src/daemon/api/events.js";
import { registerAgentRoutes, SESSION_HEADER } from "../src/agent/http.js";

/**
 * TE-0646 / F1, acceptance: the Forge brief/query/view output of the
 * shipped demos is byte-equal before and after the core-field move. The
 * baselines in test/fixtures/demo-forge-baseline/ were recorded by
 * running THIS file at the pre-change commit e37f24f
 * (TE_DEMO_BASELINE_OUT=<dir> npx vitest run test/demo-forge-baseline.test.ts)
 * against the pre-change demos/ folders — the same item and pack bytes
 * render on both sides of the move.
 */

const BASELINE_DIR = fileURLToPath(new URL("./fixtures/demo-forge-baseline/", import.meta.url));
const CAPTURE_DIR = process.env.TE_DEMO_BASELINE_OUT;
/**
 * TE-0804: the instant the baseline was forged (the ec9c94a refresh).
 * Date-driven flags derive off the Clock at read time — without a pin,
 * `closing_soon` becomes `cycle_overdue` on an item's ends_on day and
 * the byte comparison rots with the calendar.
 */
const BASELINE_NOW = "2026-12-15T12:00:00.000Z";
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const DEMOS = ["tasks", "strategy"];

let home: string;
const handles: DaemonHandle[] = [];

function git(dir: string, args: string[]): void {
  execFileSync("git", args, { cwd: dir, stdio: "pipe" });
}

/** Every item id a demo's markdown nodes carry — files under packs/ are pack data, not nodes. */
function itemIds(root: string): string[] {
  const ids: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) {
        if (["packs", "repo", ".git", ".teamengage", ".devin"].includes(e.name)) continue;
        walk(p);
      } else if (e.isFile() && e.name.endsWith(".md")) {
        const m = /^---\n(?:.*\n)*?id: (\S+)/m.exec(readFileSync(p, "utf8"));
        if (m) ids.push(m[1]);
      }
    }
  };
  walk(root);
  return [...new Set(ids)].sort();
}

/** The view ids every pack in the demo folder declares. */
function viewIds(root: string): string[] {
  const out: string[] = [];
  const packsDir = join(root, "packs");
  for (const d of readdirSync(packsDir, { withFileTypes: true })) {
    const file = join(packsDir, d.name, "pack.yaml");
    if (!d.isDirectory() || !statSync(file, { throwIfNoEntry: false })?.isFile()) continue;
    const yaml = YAML.parse(readFileSync(file, "utf8")) as { views?: { id: string }[] };
    out.push(...(yaml.views ?? []).map((v) => v.id));
  }
  return out.sort();
}

async function serve(demo: string) {
  const root = join(home, demo);
  cpSync(join(repoRoot, "demos", demo), root, { recursive: true });
  const seedRepo = join(root, "repo");
  for (const dir of [seedRepo, root]) {
    if (dir === seedRepo && !statSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue;
    git(dir, ["init", "-b", "main"]);
    git(dir, ["-c", "user.email=t@t", "-c", "user.name=t", "add", "-A"]);
    git(dir, ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"]);
  }
  const ws = resolveWorkspace(root, { home });
  const store = new PlansStore(ws, "test", new FakeClock(BASELINE_NOW));
  await store.init();
  const ctx: DaemonCtx = {
    home,
    machine: "test",
    workspaces: new Map([[ws.config.name, { ws, store }]]),
    sessions: new SessionRegistry("test"),
    bus: new EventBus(),
  };
  const daemon = await startDaemon({
    home,
    register: (app) => {
      registerAgentRoutes(app, ctx);
    },
  });
  handles.push(daemon);
  const hello = await fetch(`${daemon.url}/agent/hello`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ agent: `baseline-${demo}` }),
  });
  const token = /^token (\S+)/m.exec(await hello.text())![1];
  const call = async (path: string) => {
    const res = await fetch(`${daemon.url}${path}`, { headers: { [SESSION_HEADER]: token } });
    // the demo copy lives under a mkdtemp root — resolved repo paths in the
    // output are normalized so capture and compare run under different temps
    const text = (await res.text()).replaceAll(root, "<demo-root>").replaceAll(home, "<demo-home>");
    return { status: res.status, text };
  };
  return { call, ids: itemIds(root), views: viewIds(root) };
}

function expectBytes(demo: string, name: string, text: string): void {
  const file = `${demo}-${name}.txt`;
  if (CAPTURE_DIR !== undefined) {
    mkdirSync(CAPTURE_DIR, { recursive: true });
    writeFileSync(join(CAPTURE_DIR, file), text);
    return;
  }
  expect(text, file).toBe(readFileSync(join(BASELINE_DIR, file), "utf8"));
}

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "te-demo-baseline-"));
});

afterAll(async () => {
  for (const d of handles) await d.close();
  rmSync(home, { recursive: true, force: true });
});

for (const demo of DEMOS) {
  describe(`demo '${demo}' byte-equality with the e37f24f baseline (TE-0646 / F1)`, () => {
    it(`brief, query and view output for every item and view`, async () => {
      const { call, ids, views } = await serve(demo);
      expect(ids.length).toBeGreaterThan(0);
      expect(views.length).toBeGreaterThan(0);
      for (const id of ids) {
        const r = await call(`/agent/brief/${id}`);
        expect(r.status, `brief ${id}`).toBe(200);
        expectBytes(demo, `brief-${id}`, r.text);
      }
      for (const q of ["", "?count=true"]) {
        const r = await call(`/agent/query${q}`);
        expect(r.status, `query ${q}`).toBe(200);
        expectBytes(demo, `query${q ? "-count" : ""}`, r.text);
      }
      for (const id of views) {
        const r = await call(`/agent/view/${id}`);
        expect(r.status, `view ${id}`).toBe(200);
        expectBytes(demo, `view-${id}`, r.text);
      }
    }, 120_000);
  });
}

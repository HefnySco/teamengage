import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { copyFileSync, mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import YAML from "yaml";
import { startDaemon, type DaemonHandle } from "../src/daemon/server/server.js";
import { registerApiRoutes } from "../src/daemon/api/api.js";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import type { DaemonCtx } from "../src/daemon/server/context.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { EventBus } from "../src/daemon/api/events.js";

let home: string;
let daemon: DaemonHandle;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-pack-i18n-"));
  const root = join(home, "ws");
  const plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items", "W2"), { recursive: true });
  mkdirSync(join(plans, "packs", "teamengage"), { recursive: true });
  writeFileSync(join(plans, "workspace.yaml"), `name: ws2\nprefix: W2\npacks: [teamengage]\n`);
  type MutablePack = {
    meta?: unknown;
    statuses: Array<{ display?: Record<string, unknown> }>;
    transitions: Array<{ action: string; ui?: unknown }>;
    fields: Record<string, Record<string, unknown>>;
  };
  const shipped = YAML.parse(
    readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "..", "src", "packs", "teamengage", "pack.yaml"),
      "utf8",
    ),
  ) as MutablePack;
  shipped.meta = { title: { en: "TeamEngage", ar: "تيم إنغيج" } };
  shipped.statuses[0].display = { ...(shipped.statuses[0].display ?? {}), label: { en: "draft", ar: "مسودة" } };
  const approve = shipped.transitions.find((row) => row.action === "approve_plan")!;
  approve.ui = { label: { en: "approve", ar: "اعتمد" }, icon: "check", group: "triage" };
  shipped.fields.title = { ...(shipped.fields.title ?? { kind: "string" }), label: { en: "title", ar: "العنوان" } };
  writeFileSync(join(plans, "packs", "teamengage", "pack.yaml"), YAML.stringify(shipped));
  // TE-0579: the pack's plans view names screens/plans.js — the fixture
  // pack folder must carry it or pack load refuses the missing screen
  mkdirSync(join(plans, "packs", "teamengage", "screens"), { recursive: true });
  copyFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "..", "src", "packs", "teamengage", "screens", "plans.js"),
    join(plans, "packs", "teamengage", "screens", "plans.js"),
  );
  for (const args of [
    ["init", "-b", "main"],
    ["config", "user.email", "t@t"],
    ["config", "user.name", "t"],
    ["add", "-A"],
    ["commit", "-m", "init"],
  ]) {
    execFileSync("git", args, { cwd: plans });
  }
  const ws = resolveWorkspace(root, { home });
  const store = new PlansStore(ws, "test");
  await store.init();
  const ctx: DaemonCtx = {
    home,
    machine: "test",
    workspaces: new Map([["ws2", { ws, store }]] as never),
    sessions: new SessionRegistry("test"),
    bus: new EventBus(),
  };
  daemon = await startDaemon({ home, register: (app) => registerApiRoutes(app, ctx) });
}, 30_000);

afterAll(async () => {
  await daemon.close();
  rmSync(home, { recursive: true, force: true });
});

describe("pack API localized display strings (TE-0506)", () => {
  it("serves the localized forms untouched", async () => {
    const res = await fetch(`${daemon.url}/api/pack`, {
      headers: { cookie: `te_token=${daemon.token}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    const pack = body.packs.teamengage;
    expect(pack.meta.title).toEqual({ en: "TeamEngage", ar: "تيم إنغيج" });
    expect(pack.statuses[0].display.label).toEqual({ en: "draft", ar: "مسودة" });
    const approve = pack.transitions.find((row: { action: string }) => row.action === "approve_plan");
    expect(approve.ui.label).toEqual({ en: "approve", ar: "اعتمد" });
    expect(pack.fields.title.label).toEqual({ en: "title", ar: "العنوان" });
  });
});

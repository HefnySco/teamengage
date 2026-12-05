import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { WorkspaceRuntime } from "../../server/context.js";
import type { DaemonCtx } from "../../server/context.js";
import type { WorkspaceOps as WorkspaceOpsT } from "./ops.js";
import type * as ReadTools from "../../mcp/tools/read.js";
import { itemLine } from "../../mcp/format.js";

/**
 * TE-0560 (OR1): a pack that declares no `reverse` keeps the old brief
 * output — `linked_from` stays unset on every node, the brief prints no
 * linked-from block and the one-line item form carries no `linked:` flag.
 *
 * The fixture is the shipped teamengage pack unchanged (it declares no
 * `reverse`), bound through TE_PACK_PATH before the model modules load.
 */

let home: string;
let wsr: WorkspaceRuntime;
let ops: WorkspaceOpsT;
let briefReply: typeof ReadTools.briefReply;

function item(plansDir: string, id: string, type: string, title: string, extra = "") {
  const prefix = id.split("-")[0];
  mkdirSync(join(plansDir, "items", prefix), { recursive: true });
  writeFileSync(
    join(plansDir, "items", prefix, `${id}.md`),
    `---\nid: ${id}\ntype: ${type}\ntitle: ${title}\nstatus: ready\nversion: 1\n${extra}---\n\n## Summary\nx\n`,
  );
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-norev-"));
  const root = join(home, "ws");
  const plans = join(root, ".teamengage");
  mkdirSync(plans, { recursive: true });
  mkdirSync(join(root, "packs", "fixture"), { recursive: true });
  writeFileSync(join(plans, "workspace.yaml"), "name: ws\nprefix: WS\npacks: [fixture]\n");

  // the shipped pack as-is: no relation declares `reverse`
  const here = dirname(fileURLToPath(import.meta.url));
  const shipped = join(here, "..", "..", "packs", "teamengage", "pack.yaml");
  const raw = YAML.parse(readFileSync(shipped, "utf8")) as { name: string };
  raw.name = "fixture";
  const packPath = join(root, "packs", "fixture", "pack.yaml");
  writeFileSync(packPath, YAML.stringify(raw));
  // TE-0579: the pack's plans view names screens/plans.js — the fixture
  // pack folder must carry it or pack load refuses the missing screen
  mkdirSync(join(root, "packs", "fixture", "screens"), { recursive: true });
  copyFileSync(
    join(here, "..", "..", "packs", "teamengage", "screens", "plans.js"),
    join(root, "packs", "fixture", "screens", "plans.js"),
  );

  item(plans, "EP-0001", "epic", "unit one");
  item(plans, "TK-0001", "task", "person one", "depends_on: [EP-0001]\n");

  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });

  // bind the module pack before the model modules evaluate — PACK is a
  // module-level const, so the store/ops/read imports must come after
  process.env.TE_PACK_PATH = packPath;
  vi.resetModules();
  const [{ resolveWorkspace }, { PlansStore }, { SessionRegistry }, { WorkspaceOps }, read] =
    await Promise.all([
      import("../../core/config/config.js"),
      import("../store/store.js"),
      import("../sessions/sessions.js"),
      import("./ops.js"),
      import("../../mcp/tools/read.js"),
    ]);
  briefReply = read.briefReply;

  const { FakeClock } = await import("../../core/clock/clock.js");
  const ws = resolveWorkspace(root, { home });
  const clock = new FakeClock();
  const store = new PlansStore(ws, "test", clock);
  await store.init();
  wsr = { ws, store };
  ops = new WorkspaceOps(wsr, new SessionRegistry("test", undefined, clock), undefined, home, clock);
}, 30_000);

afterAll(() => {
  delete process.env.TE_PACK_PATH;
  vi.resetModules();
  rmSync(home, { recursive: true, force: true });
});

describe("a pack with no reverse declaration keeps the old brief output", () => {
  it("linked_from stays unset on every node", async () => {
    const b = await ops.brief("EP-0001");
    expect(b.linked_from).toBeUndefined();
  });

  it("the brief prints no linked-from block and the item line has no linked: flag", async () => {
    const b = await ops.brief("EP-0001");
    const reply = await briefReply(ops, { home } as DaemonCtx, b);
    const text = reply.lines.join("\n");
    expect(text).not.toContain("linked_from");
    expect(itemLine(b.item)).not.toContain("linked:");
  });
});

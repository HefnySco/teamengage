import { copyFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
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

/**
 * TE-0560 (OR1): `/api/items/<unit>` — the brief payload — carries the
 * declared reverse facet, and the agent brief prints it grouped by label.
 *
 * Item frontmatter validates against the module pack, so the fixture is
 * the shipped teamengage pack plus a `member_of` relation carrying
 * `reverse: members`; TE_PACK_PATH binds it before the model modules load.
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
  home = mkdtempSync(join(tmpdir(), "te-rev-"));
  const root = join(home, "ws");
  const plans = join(root, ".teamengage");
  mkdirSync(plans, { recursive: true });
  mkdirSync(join(root, "packs", "fixture"), { recursive: true });
  writeFileSync(join(plans, "workspace.yaml"), "name: ws\nprefix: WS\npacks: [fixture]\n");

  // the fixture pack: the shipped teamengage pack plus member_of → epic
  // with a declared `members` reverse facet. `member_of` is a pack-owned
  // node field — the kernel ItemMeta shape gains it through node_fields.
  const here = dirname(fileURLToPath(import.meta.url));
  const shipped = join(here, "..", "..", "packs", "teamengage", "pack.yaml");
  const raw = YAML.parse(readFileSync(shipped, "utf8")) as {
    name: string;
    node_fields?: Record<string, unknown>;
    relations?: Record<string, unknown>[];
    types: { id: string; fields?: string[] }[];
  };
  raw.name = "fixture";
  raw.node_fields = {
    ...(raw.node_fields ?? {}),
    member_of: { kind: "array", items: "ref", optional: true },
  };
  raw.relations = [
    ...(raw.relations ?? []),
    {
      id: "member_of",
      field: "member_of",
      to: ["epic"],
      effect: "none",
      reverse: { id: "members", label: "Members" },
    },
  ];
  for (const t of raw.types) {
    if (t.id === "task") t.fields = [...(t.fields ?? []), "member_of"];
  }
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
  item(plans, "EP-0002", "epic", "unit two");
  item(plans, "TK-0001", "task", "person one", "member_of: [EP-0001]\n");
  item(plans, "TK-0002", "task", "person two", "member_of: [EP-0002]\n");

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

describe("reverse facets on the item API and brief", () => {
  it("/api/items/<unit> carries linked_from grouped by the reverse id", async () => {
    const b = await ops.brief("EP-0001");
    const group = b.linked_from?.members;
    expect(group).toMatchObject({ id: "members", label: "Members", relation: "member_of" });
    expect(group?.refs.map((r) => r.id)).toEqual(["TK-0001"]);
    const other = await ops.brief("EP-0002");
    expect(other.linked_from?.members?.refs.map((r) => r.id)).toEqual(["TK-0002"]);
  });

  it("brief prints the facet grouped by its label", async () => {
    const b = await ops.brief("EP-0001");
    const reply = await briefReply(ops, { home } as DaemonCtx, b);
    const text = reply.lines.join("\n");
    expect(text).toContain("Members:");
    expect(text).toContain('TK-0001 ready "person one"');
  });
});

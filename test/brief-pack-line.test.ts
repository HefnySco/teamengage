import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { WorkspaceOps } from "../src/daemon/api/ops.js";
import type { WorkspaceRuntime, DaemonCtx } from "../src/daemon/server/context.js";
import type { Session } from "../src/core/model/session.js";
import { briefReply } from "../src/mcp/tools/read.js";

/**
 * TE-0518: the brief header states the item's pack, qualified type, kernel
 * phase and the actions this session may fire — on the real demo packs.
 */

let home: string;

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "te-brief-pack-"));
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

let demoSeq = 0;

async function loadDemo(name: "strategy" | "tasks"): Promise<{
  ops: WorkspaceOps;
  ctx: DaemonCtx;
  session: Session;
}> {
  const root = join(home, `${name}-${++demoSeq}`);
  cpSync(join(process.cwd(), "demos", name), root, { recursive: true });
  const ws = resolveWorkspace(root, { home });
  const store = new PlansStore(ws, "test");
  await store.init();
  const sessions = new SessionRegistry("test");
  const ops = new WorkspaceOps({ ws, store } as WorkspaceRuntime, sessions);
  const ctx = { home, machine: "test", sessions } as DaemonCtx;
  const session = sessions.hello("pack-reader", { tier: "standard" });
  return { ops, ctx, session };
}

const packLine = (lines: string[]): string =>
  lines.find((l) => l.startsWith("pack: ")) ?? "";

describe("brief pack line (TE-0518)", () => {
  it("a strategy initiative states its pack, type, kernel phase and callable action ids", async () => {
    const { ops, ctx, session } = await loadDemo("strategy");
    const reply = await briefReply(ops, ctx, await ops.brief("ST-0400"), undefined, session);
    const line = packLine(reply.lines);

    expect(line).toContain("pack: strategy");
    expect(line).toContain("type: strategy:initiative");
    expect(line).toContain("status: open → ready");
    expect(line).toContain("claim=start");
    expect(line).toContain("flag_drop");
    // TE-0562: every strategy type declares its field set — the brief offers it
    expect(reply.lines.some((l) => l.startsWith("fields: "))).toBe(true);
    expect(reply.sections.find((s) => s.name === "pack")?.lines).toContain(line);
  });

  it("a tasks-pack item states the same values in that pack's words", async () => {
    const { ops, ctx, session } = await loadDemo("tasks");
    const reply = await briefReply(ops, ctx, await ops.brief("TD-0001"), undefined, session);
    const line = packLine(reply.lines);

    expect(line).toContain("pack: teamengage");
    expect(line).toContain("type: teamengage:task");
    expect(line).toContain("status: ready → ready");
    expect(line).toContain("actions: claim,flag_drop");
    const fields = reply.lines.find((l) => l.startsWith("fields: "));
    expect(fields).toContain("id:string");
    expect(fields).toContain("status:enum");
    expect(fields).toContain("depends_on:array");
  });

  it("a done item lists no actions", async () => {
    const { ops, ctx, session } = await loadDemo("strategy");
    const reply = await briefReply(ops, ctx, await ops.brief("ST-0404"), undefined, session);
    const line = packLine(reply.lines);

    expect(line).toContain("status: achieved → done");
    expect(line).toContain("actions: none");
  });
});

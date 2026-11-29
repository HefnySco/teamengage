import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { startDaemon, type DaemonHandle } from "../src/daemon/server/server.js";
import type { DaemonCtx } from "../src/daemon/server/context.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { EventBus } from "../src/daemon/api/events.js";
import { registerApiRoutes } from "../src/daemon/api/api.js";
import { parseItemFile } from "../src/core/files/markdown.js";
import { validateCmd } from "../src/cli/commands/read.js";

// TE-0345 / SC-11: `te validate --repair` end to end — the flag reaches the
// daemon route, the store rewrites the union-merged record, and the CLI
// prints one line per repair.
let home: string;
let plans: string;
let daemon: DaemonHandle;
const itemFile = join("items", "SL", "SL-0198.md");

const UNIONED = `---
id: SL-0198
type: task
title: x
status: done
status: ready
version: 44
version: 32
updated: 2026-11-26T00:21:15.079Z
updated: 2026-11-26T07:38:47.191Z
---

## Summary
x
`;

const CONFLICTED = `---
id: SL-0199
type: task
title: x
---
<<<<<<< HEAD
a
=======
b
>>>>>>> x
`;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-repair-"));
  const root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items", "SL"), { recursive: true });
  writeFileSync(join(plans, "workspace.yaml"), "name: ws\nprefix: WS\n");
  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
  writeFileSync(join(plans, itemFile), UNIONED);
  writeFileSync(join(plans, "items", "SL", "SL-0199.md"), CONFLICTED);
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });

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
  store.onEvent = (ev) => ctx.bus.publish(ev);
  daemon = await startDaemon({
    home,
    register: (app) => registerApiRoutes(app, ctx),
  });
});

afterAll(async () => {
  await daemon.close();
  rmSync(home, { recursive: true, force: true });
});

describe("te validate --repair (TE-0345)", () => {
  it("rewrites the unioned record, prints one line, and is a no-op on a second run", async () => {
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const rc = await validateCmd(["--repair"], home);
    const line = out.mock.calls.map((c) => String(c[0])).join("");
    out.mockRestore();
    expect(rc).toBe(0);
    expect(line).toContain("repaired SL-0198");
    expect(line).toContain("kept version 44 of 44, 32");

    // the file on disk now parses strictly — one occurrence per key
    const fixed = readFileSync(join(plans, itemFile), "utf8");
    const doc = parseItemFile(fixed, itemFile);
    expect(doc.unionedVersions).toBeUndefined();
    expect(doc.meta.version).toBe(44);
    expect(doc.meta.status).toBe("done");
    // the store committed the rewrite
    const log = execFileSync("git", ["log", "-1", "--format=%s"], { cwd: plans, encoding: "utf8" });
    expect(log.trim()).toBe("te: repair 1 union-merged item record(s)");

    // the conflict-marker file was left alone
    expect(readFileSync(join(plans, "items", "SL", "SL-0199.md"), "utf8")).toBe(CONFLICTED);

    // a second run repairs nothing
    const out2 = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const rc2 = await validateCmd(["--repair"], home);
    const line2 = out2.mock.calls.map((c) => String(c[0])).join("");
    out2.mockRestore();
    expect(rc2).toBe(0);
    expect(line2).toContain("no unioned item records");
  });
});

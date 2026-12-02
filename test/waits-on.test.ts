import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { resolveWorkspace } from "../src/core/config/config.js";
import { PlansStore } from "../src/daemon/store/store.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { WorkspaceOps } from "../src/daemon/api/ops.js";

const git = (dir: string, args: string[]) => execFileSync("git", args, { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
const item = (id: string, status: string, extra = "") =>
  `---\nid: ${id}\ntype: task\ntitle: ${id}\nstatus: ${status}\n${extra}version: 1\n---\n\n## Summary\n${id}\n`;

describe("waits_on ask and merge gate (TE-0483)", () => {
  let home: string;
  let ops: WorkspaceOps;
  let sessions: SessionRegistry;
  let code: string;

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), "te-waits-on-"));
    const root = join(home, "ws");
    const plans = join(root, ".teamengage");
    code = join(root, "code");
    mkdirSync(join(plans, "items", "WS"), { recursive: true });
    mkdirSync(code, { recursive: true });
    writeFileSync(
      join(plans, "workspace.yaml"),
      "name: ws\nprefix: WS\nresources:\n  code: { kind: git, path: code, base: main }\n",
    );
    writeFileSync(join(plans, "items", "WS", "WS-0001.md"), item("WS-0001", "ready"));
    writeFileSync(
      join(plans, "items", "WS", "WS-0002.md"),
      item("WS-0002", "done", 'touches: ["code: src/a.ts"]\n'),
    );
    for (const dir of [plans, code]) {
      git(dir, ["init", "-b", "main"]);
      git(dir, ["config", "user.email", "t@t"]);
      git(dir, ["config", "user.name", "t"]);
    }
    writeFileSync(join(code, "a.ts"), "base\n");
    git(code, ["add", "-A"]);
    git(code, ["commit", "-m", "init"]);
    git(plans, ["add", "-A"]);
    git(plans, ["commit", "-m", "init"]);

    const ws = resolveWorkspace(root, { home });
    const store = new PlansStore(ws, "test");
    await store.init();
    sessions = new SessionRegistry("test");
    ops = new WorkspaceOps({ ws, store }, sessions, undefined, home);
  });

  afterEach(() => rmSync(home, { recursive: true, force: true }));

  const unmergedTargetBranch = () => {
    git(code, ["checkout", "-b", "te/WS-0002"]);
    writeFileSync(join(code, "a.ts"), "branch work\n");
    git(code, ["add", "-A"]);
    git(code, ["commit", "-m", "target work"]);
    git(code, ["checkout", "main"]);
  };

  it("stores a wait answer, refuses the next claim while the target branch is unmerged, then admits it after merge", async () => {
    unmergedTargetBranch();
    const first = sessions.hello("coder");
    await ops.claim("WS-0001", first);
    await ops.ask(
      "WS-0001",
      first,
      "Wait for WS-0002 or continue?",
      ["wait for WS-0002", "continue now"],
      undefined,
      undefined,
      ["ws-0002"],
      "wait for WS-0002",
    );
    expect((ops.index.get("WS-0001")!.meta as unknown as Record<string, unknown>).waits_on).toEqual(["WS-0002"]);

    await ops.answer("WS-0001", "wait for WS-0002");
    const afterAnswer = ops.index.get("WS-0001")!.meta as unknown as Record<string, unknown>;
    expect(afterAnswer.question).toBeUndefined();
    expect(afterAnswer.waits_on).toEqual(["WS-0002"]);

    await ops.release("WS-0001", first, "session ended");
    const second = sessions.hello("coder");
    await expect(ops.claim("WS-0001", second)).rejects.toThrow(/waits on WS-0002.*branch not merged/);

    git(code, ["merge", "--no-ff", "-m", "merge target", "te/WS-0002"]);
    const third = sessions.hello("coder");
    await expect(ops.claim("WS-0001", third)).resolves.toBeDefined();
  });

  it("a non-wait answer clears the stored wait", async () => {
    const first = sessions.hello("coder");
    await ops.claim("WS-0001", first);
    await ops.ask(
      "WS-0001",
      first,
      "Wait for WS-0002 or continue?",
      ["wait for WS-0002", "continue now"],
      undefined,
      undefined,
      ["WS-0002"],
      "wait for WS-0002",
    );
    await ops.answer("WS-0001", "continue now");
    expect((ops.index.get("WS-0001")!.meta as unknown as Record<string, unknown>).waits_on).toBeUndefined();
  });
});

import { describe, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  guardToolUse,
  hookMailBlock,
  hookSessionToken,
  mailBlockText,
  sessionContext,
  isAdditive,
  type GuardWorkspace,
} from "./guard.js";
import { syncGeneratedOpener } from "../skills/generated.js";

const ws: GuardWorkspace = {
  name: "de_tasks",
  root: "/r/Tasks",
  plansDir: "/r/Tasks/.teamengage",
  overlay: true,
  ignore: ["AGENTS.md", "CLAUDE.md"],
};
const std: GuardWorkspace = { name: "code", root: "/r/code", plansDir: "/r/code/.teamengage", overlay: false, ignore: [] };
const TASK = "---\nte: GL-0019\n---\n# Rerun\n\n## Acceptance\n- [ ] a\n\n## Notes\n";
const files: Record<string, string> = {
  "/r/Tasks/global/TASK-13-rerun.md": TASK,
  "/r/Tasks/global/legacy.md": "# untracked legacy\n",
  "/r/code/src/a.ts": "x",
};
const read = (p: string) => files[p] ?? null;
const run = (tool_name: string, tool_input: Record<string, unknown>, cwd = "/r") =>
  guardToolUse({ tool_name, tool_input, cwd }, [ws, std], read);

describe("file writes", () => {
  it("anything under .teamengage/ is refused, in every workspace", () => {
    expect(run("Write", { file_path: "/r/Tasks/.teamengage/items/GL/GL-0019.md", content: "x" })).toMatch(/belong to TeamEngage/);
    expect(run("Edit", { file_path: "/r/code/.teamengage/claims/X.yaml", old_string: "a", new_string: "b" })).toMatch(/belong/);
    expect(run("NotebookEdit", { notebook_path: "/r/Tasks/.teamengage/x.ipynb" })).toMatch(/belong/);
    // relative paths resolve against the session cwd
    expect(run("Write", { file_path: ".teamengage/workspace.yaml", content: "" }, "/r/Tasks")).toMatch(/belong/);
  });

  it("new task files must come from propose; ignored and non-md files are fine", () => {
    expect(run("Write", { file_path: "/r/Tasks/global/TASK-20-new.md", content: "# x" })).toMatch(/created with propose/);
    expect(run("Write", { file_path: "/r/Tasks/global/TASK-13-rerun.simple.md", content: "x" })).toMatch(/simple tool/);
    expect(run("Write", { file_path: "/r/Tasks/AGENTS.md", content: "x" })).toBeNull();
    expect(run("Write", { file_path: "/r/Tasks/tools/check.py", content: "x" })).toBeNull();
    // standard workspaces don't restrict files outside .teamengage/
    expect(run("Write", { file_path: "/r/code/notes.md", content: "x" })).toBeNull();
    expect(run("Write", { file_path: "/elsewhere/x.md", content: "x" })).toBeNull();
  });

  it("additive edits to a task file pass", () => {
    const f = "/r/Tasks/global/TASK-13-rerun.md";
    expect(run("Edit", { file_path: f, old_string: "## Notes\n", new_string: "## Notes\n- found X\n" })).toBeNull();
    expect(run("Edit", { file_path: f, old_string: "- [ ] a\n", new_string: "- [ ] a\n- [ ] b\n" })).toBeNull();
    expect(run("Write", { file_path: f, content: TASK + "- more\n" })).toBeNull();
    expect(
      run("MultiEdit", {
        file_path: f,
        edits: [
          { old_string: "- [ ] a\n", new_string: "- [ ] a\n- [ ] b\n" },
          { old_string: "## Notes\n", new_string: "## Notes\nnote\n" },
        ],
      }),
    ).toBeNull();
  });

  it("a managed ## section is written by the calls — a hand edit is refused (TE-0403)", () => {
    const f = "/r/Tasks/global/TASK-13-rerun.md";
    const withThoughts =
      TASK + "\n## Thoughts\n- 2026-12-01T10:00:00Z a@test#1 rejected: a shared ledger — conflicts\n";
    try {
      files[f] = withThoughts;
      // appending inside an existing managed section is additive — still refused
      expect(
        run("Edit", {
          file_path: f,
          old_string: "## Thoughts\n",
          new_string: "## Thoughts\n- mine\n",
        }),
      ).toMatch(/managed section/);
      // rewriting a managed line is refused
      expect(
        run("Edit", {
          file_path: f,
          old_string: "rejected: a shared ledger — conflicts",
          new_string: "rejected: a shared ledger — it was fine actually",
        }),
      ).toMatch(/managed section/);
      // creating the managed section by hand is refused too
      files[f] = TASK;
      expect(
        run("Write", { file_path: f, content: TASK + "\n## Thoughts\n- mine\n" }),
      ).toMatch(/managed section/);
      // ## Notes stays appendable by hand
      expect(
        run("Edit", { file_path: f, old_string: "## Notes\n", new_string: "## Notes\n- ok\n" }),
      ).toBeNull();
    } finally {
      files[f] = TASK;
    }
  });

  it("the te: line can't change or go", () => {
    const f = "/r/Tasks/global/TASK-13-rerun.md";
    expect(run("Edit", { file_path: f, old_string: "te: GL-0019", new_string: "te: GL-0020" })).toMatch(/never change or remove the "te: GL-0019"/);
    expect(run("Write", { file_path: f, content: TASK.replace("---\nte: GL-0019\n---\n", "") })).toMatch(/te: GL-0019/);
  });

  it("rewrites and deletions of existing lines are refused", () => {
    const f = "/r/Tasks/global/TASK-13-rerun.md";
    expect(run("Edit", { file_path: f, old_string: "# Rerun", new_string: "# Rerun v2" })).toMatch(/must be additive/);
    expect(run("Edit", { file_path: f, old_string: "- [ ] a\n", new_string: "- [x] a\n" })).toMatch(/additive/);
    expect(
      run("MultiEdit", {
        file_path: f,
        edits: [
          { old_string: "## Notes\n", new_string: "## Notes\nok\n" },
          { old_string: "- [ ] a\n", new_string: "" },
        ],
      }),
    ).toMatch(/additive/);
  });

  it("untracked legacy files and edits that won't apply are left to the tool", () => {
    expect(run("Edit", { file_path: "/r/Tasks/global/legacy.md", old_string: "legacy", new_string: "old" })).toBeNull();
    expect(run("Edit", { file_path: "/r/Tasks/global/TASK-13-rerun.md", old_string: "nope", new_string: "x" })).toBeNull();
  });

  it("isAdditive keeps order", () => {
    expect(isAdditive("a\nb", "a\nx\nb")).toBe(true);
    expect(isAdditive("a\nb", "b\na")).toBe(false);
  });
});

describe("shell commands", () => {
  const bash = (command: string, cwd = "/r/Tasks") => run("Bash", { command }, cwd);

  it("writes into .teamengage/ are refused; reads are not", () => {
    expect(bash("echo x > .teamengage/claims/GL-0019.yaml")).toMatch(/writes under de_tasks/);
    expect(bash("rm .teamengage/claims/GL-0019.yaml")).toMatch(/writes under/);
    expect(bash("sed -i s/a/b/ /r/Tasks/.teamengage/items/GL/GL-0019.md", "/tmp")).toMatch(/writes under/);
    // from the parent repo, relative to it
    expect(bash("rm Tasks/.teamengage/claims/X.yaml", "/r")).toMatch(/writes under/);
    expect(bash("cat .teamengage/items/GL/GL-0019.md 2>/dev/null | head")).toBeNull();
    expect(bash("grep -r status .teamengage/items > /tmp/out.txt")).toBeNull();
    expect(bash("git add .teamengage && git commit -m x")).toBeNull();
    // ~/.teamengage is the per-machine dir, not the workspace's plans dir
    expect(bash("node main.js > ~/.teamengage/daemon.log 2>&1; grep x /r/Tasks/.teamengage/items/AN/AN-0004.md")).toBeNull();
    expect(bash("rm /r/Tasks/.teamengage/claims/X.yaml", "/home")).toMatch(/writes under/);
  });

  it("moving into done/, in-place edits of task files and git push are refused", () => {
    expect(bash("mv global/TASK-13-rerun.md global/done/")).toMatch(/never move task files into done/);
    expect(bash("git mv TASK-13.md done")).toMatch(/done/);
    expect(bash("sed -i 's/a/b/' global/TASK-13-rerun.md")).toMatch(/in place/);
    // sed -i on a file outside the workspace while a task .md is only listed
    expect(bash("sed -i s/a/b/ /r/code/web/app.js; ls /r/Tasks/andruav/x.md", "/r/code")).toBeNull();
    expect(bash("sed -i s/a/b/ /r/Tasks/global/TASK-13-rerun.md", "/tmp")).toMatch(/in place/);
    expect(bash("git push origin master")).toMatch(/never git push/);
    expect(bash("git -C /r/Tasks push", "/tmp")).toMatch(/never git push/);
  });

  it("commands outside any workspace are untouched", () => {
    expect(bash("git push", "/r/other")).toBeNull();
    expect(bash("mv a done/", "/tmp")).toBeNull();
    expect(bash("sed -i s/a/b/ README.md", "/r/code")).toBeNull(); // standard ws: only .teamengage is guarded
  });
});

describe("session context", () => {
  it("injected inside a workspace or in a directory that contains one", () => {
    expect(sessionContext("/r/Tasks/global", [ws], "RULES")).toMatch(/de_tasks \(\/r\/Tasks, task folder\)[\s\S]*RULES$/);
    expect(sessionContext("/r", [ws], "RULES")).toMatch(/TeamEngage coordinates work here/);
    expect(sessionContext("/elsewhere", [ws], "RULES")).toBeNull();
  });

  it("TE-0824 names the workspace's generated opener skill and the load rule", async () => {
    const home = mkdtempSync(join(tmpdir(), "te-guard-home-"));
    const root = mkdtempSync(join(tmpdir(), "te-guard-ws-"));
    const plansDir = join(root, ".teamengage");
    mkdirSync(plansDir, { recursive: true });
    writeFileSync(join(plansDir, "workspace.yaml"), "name: ws\nprefix: WS\nplans: .teamengage\npacks: [teamengage]\n");
    await syncGeneratedOpener({ home, name: "ws", root, plansDir });
    const gws: GuardWorkspace = { name: "ws", root, plansDir, overlay: false, ignore: [] };
    const text = sessionContext(root, [gws], "RULES", home);
    expect(text).toContain("load the skill `te-ws`");
    expect(text).toContain("before other tool calls");
    expect(text).toContain("questions too");
  });
});

describe("hook session token (TE-0287)", () => {
  const mkProc = (entries: Record<number, { env?: string; ppid?: number }>) => {
    const root = mkdtempSync(join(tmpdir(), "te-proc-"));
    for (const [pid, e] of Object.entries(entries)) {
      mkdirSync(join(root, pid), { recursive: true });
      writeFileSync(join(root, pid, "environ"), e.env ?? "");
      writeFileSync(join(root, pid, "status"), `Name:\tp\nPPid:\t${e.ppid ?? 1}\n`);
    }
    return root;
  };

  it("env wins; an ancestor's TE_SESSION is the fallback; none → undefined", () => {
    expect(hookSessionToken({ TE_SESSION: "tok-env" }, "/nonexistent", 1)).toBe("tok-env");
    const proc = mkProc({
      100: { env: "A=1", ppid: 50 },
      50: { env: `B=2\0TE_SESSION=tok-anc\0C=3`, ppid: 1 },
    });
    expect(hookSessionToken({}, proc, 100)).toBe("tok-anc");
    expect(hookSessionToken({}, proc, 1)).toBeUndefined();
    // no /proc at all → no session, never a throw
    expect(hookSessionToken({}, "/nonexistent", 100)).toBeUndefined();
  });
});

describe("mail block text (TE-0287)", () => {
  it("rewrites the mail reply in the T2 block form; no mail → null", () => {
    expect(mailBlockText("no mail\n")).toBeNull();
    expect(mailBlockText("\n")).toBeNull();
    expect(
      mailBlockText("M-01 [urgent] on WS-0020 — human: check the antenna plug — answer with: ack M-01 {reply}\n"),
    ).toBe("MESSAGE FROM THE HUMAN (M-01, urgent): check the antenna plug — answer with ack M-01 {reply}");
    // a relayed origin stays visible; a line that does not parse passes through
    expect(
      mailBlockText(
        "M-02 [normal] on WS-0020 — relayed by devin@test#ab12 for the human: hi — answer with: ack M-02 {reply}\nstray\n",
      ),
    ).toBe(
      "MESSAGE FROM THE HUMAN (M-02, normal): relayed by devin@test#ab12 for the human: hi — answer with ack M-02 {reply}\nstray",
    );
  });
});

describe("hook mail block (TE-0287)", () => {
  it("no session → no call at all; a daemon answer → the block", async () => {
    let called = 0;
    const f = (async () => {
      called++;
      return new Response("no mail\n");
    }) as typeof fetch;
    expect(await hookMailBlock({ env: {}, procRoot: "/nonexistent", fetchImpl: f })).toBeNull();
    expect(called).toBe(0);
    const mail = new Response("M-03 [normal] on WS-0020 — human: ping — answer with: ack M-03 {reply}\n");
    expect(
      await hookMailBlock({ token: "tok", port: 1, fetchImpl: (async () => mail) as typeof fetch }),
    ).toBe("MESSAGE FROM THE HUMAN (M-03, normal): ping — answer with ack M-03 {reply}");
  });

  it("a hung or failing daemon → null inside the timeout", async () => {
    const hang = ((_u: unknown, init?: RequestInit) =>
      new Promise<Response>((_res, rej) => {
        init?.signal?.addEventListener("abort", () => rej(new Error("aborted")));
      })) as typeof fetch;
    const t0 = Date.now();
    expect(await hookMailBlock({ token: "tok", port: 1, timeoutMs: 50, fetchImpl: hang })).toBeNull();
    expect(Date.now() - t0).toBeLessThan(1000);
    const bad = (async () => new Response("x", { status: 401 })) as typeof fetch;
    expect(await hookMailBlock({ token: "tok", port: 1, fetchImpl: bad })).toBeNull();
    const boom = (async () => {
      throw new Error("conn refused");
    }) as typeof fetch;
    expect(await hookMailBlock({ token: "tok", port: 1, fetchImpl: boom })).toBeNull();
  });
});

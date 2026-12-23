import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { WorkspaceOps } from "../src/daemon/api/ops.js";
import type { WorkspaceRuntime } from "../src/daemon/server/context.js";

/**
 * TE-0806: a submission whose Evidence lists no commits has no work to
 * merge — accept must name `te done` / `reject` as the way out, and one
 * refused auto-accept must not stall the sweep or repeat its report.
 */

const temps: string[] = [];
afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

const REVIEWED = "2026-01-01T00:00:00Z";

function item(id: string, extra = "", body = "") {
  return `---\nid: ${id}\ntype: task\ntitle: ${id}\nstatus: in_review\nversion: 1\n${extra}ai_review:\n  verdict: ok\n  reviewed_by: rev@test#r1\n  reviewed_at: ${REVIEWED}\n---\n\n## Summary\n${id}\n${body}`;
}

async function fixture() {
  const home = mkdtempSync(join(tmpdir(), "te-accept-nocommits-"));
  temps.push(home);
  const root = join(home, "ws");
  const plans = join(root, ".teamengage");
  const code = join(root, "code");
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  mkdirSync(code, { recursive: true });
  for (const dir of [plans, code]) {
    execFileSync("git", ["init", "-b", "main"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "t@t"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "t"], { cwd: dir });
  }
  writeFileSync(join(code, "base.ts"), "export const base = 1;\n");
  execFileSync("git", ["add", "-A"], { cwd: code });
  execFileSync("git", ["commit", "-m", "init"], { cwd: code });
  writeFileSync(
    join(plans, "workspace.yaml"),
    `name: ws\nprefix: WS\nautonomy: solo\nauto_accept_after: 1h\nresources:\n  code: { kind: git, path: ${code}, base: main }\n`,
  );
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });
  const ws = resolveWorkspace(root, { home });
  const store = new PlansStore(ws, "test");
  await store.init();
  const wsr: WorkspaceRuntime = { ws, store };
  const ops = new WorkspaceOps(wsr, new SessionRegistry("test"), undefined, home);
  const writeItem = (id: string, extra = "", body = "") =>
    writeFileSync(join(plans, "items", "WS", `${id}.md`), item(id, extra, body));
  const reload = async () => {
    const st = new PlansStore(ws, "test");
    await st.init();
    return { st, o: new WorkspaceOps({ ws, store: st }, new SessionRegistry("test"), undefined, home) };
  };
  /** A commit on a scratch branch — never merged into main, never a te/<id> branch. */
  const scratchCommit = (file: string) => {
    execFileSync("git", ["checkout", "-b", "scratch-evidence"], { cwd: code });
    writeFileSync(join(code, file), `export const ${file.replace(/\W/g, "_")} = 1;\n`);
    execFileSync("git", ["add", file], { cwd: code });
    execFileSync("git", ["commit", "-m", "evidence commit"], { cwd: code });
    const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: code }).toString().trim();
    execFileSync("git", ["checkout", "main"], { cwd: code });
    return sha;
  };
  const workBranch = (id: string, file: string) => {
    execFileSync("git", ["checkout", "-b", `te/${id}`], { cwd: code });
    writeFileSync(join(code, file), `export const ${file.replace(/\W/g, "_")} = 1;\n`);
    execFileSync("git", ["add", file], { cwd: code });
    execFileSync("git", ["commit", "-m", `${id} work`], { cwd: code });
    execFileSync("git", ["checkout", "main"], { cwd: code });
  };
  const logBody = (o: WorkspaceOps, id: string) =>
    o.index.get(id)!.sections.find((s) => s.heading.toLowerCase() === "log")?.body ?? "";
  return { home, plans, code, ops, writeItem, reload, scratchCommit, workBranch, logBody };
}

describe("accept on a submission with no commits (TE-0806)", () => {
  it("the refusal names te done and reject, each with its condition", async () => {
    const f = await fixture();
    f.writeItem("WS-0001", 'targets: ["@code:state.ts"]\n');
    const { st, o } = await f.reload();
    await expect(o.accept("WS-0001")).rejects.toThrow(
      /no merged work found.*te done WS-0001 --ws ws;.*reject/s,
    );
    expect(st.idx.get("WS-0001")!.meta.status).toBe("in_review");
  });

  it("a submission that lists an unmerged commit keeps the old message", async () => {
    const f = await fixture();
    const sha = f.scratchCommit("unmerged.ts");
    f.writeItem(
      "WS-0002",
      'targets: ["@code:unmerged.ts"]\n',
      `\n## Evidence\n- commit code@${sha} — the change\n`,
    );
    const { st, o } = await f.reload();
    const err = await o.accept("WS-0002").then(
      () => null,
      (e) => e as Error,
    );
    expect(err?.message).toContain("no merged work found");
    expect(err?.message).toContain("missing or unmerged");
    expect(err?.message).not.toContain("te done");
    expect(st.idx.get("WS-0002")!.meta.status).toBe("in_review");
  });
});

describe("auto-accept survives a refused item (TE-0806)", () => {
  it("the item after a no-commit failure is still accepted, and the failure is reported once", async () => {
    const f = await fixture();
    // WS-0001 sorts first: no commits, no branch — accept refuses
    f.writeItem("WS-0001", 'targets: ["@code:state.ts"]\n');
    // WS-0002 has a mergeable te/ branch
    f.writeItem("WS-0002", 'targets: ["@code:good.ts"]\n');
    f.workBranch("WS-0002", "good.ts");
    const { st, o } = await f.reload();

    expect(o.autoAcceptDue()).toEqual(["WS-0001", "WS-0002"]);
    const first = await o.autoAccept();
    expect(first).toEqual(["WS-0002"]);
    expect(st.idx.get("WS-0001")!.meta.status).toBe("in_review");
    expect(st.idx.get("WS-0002")!.meta.status).toBe("done");
    expect(f.logBody(o, "WS-0001")).toContain("auto-accept failed");
    expect(f.logBody(o, "WS-0001")).toContain("te done WS-0001 --ws ws");

    // a second sweep retries the refused item but does not repeat the report
    const second = await o.autoAccept();
    expect(second).toEqual([]);
    expect(st.idx.get("WS-0001")!.meta.status).toBe("in_review");
    expect(f.logBody(o, "WS-0001").match(/auto-accept failed/g)).toHaveLength(1);
  });
});

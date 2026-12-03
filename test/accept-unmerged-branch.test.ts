import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { WorkspaceOps } from "../src/daemon/api/ops.js";
import type { WorkspaceRuntime } from "../src/daemon/server/context.js";
import { git } from "../src/resources/git/git.js";

/** TE-0481: accept must never mark in-review work done while its te/<ID> branch is unmerged. */

const temps: string[] = [];
afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

function item(id: string, status: string, extra = "", body = "") {
  return `---\nid: ${id}\ntype: task\ntitle: ${id}\nstatus: ${status}\nversion: 1\n${extra}---\n\n## Summary\n${id}\n${body}`;
}

async function fixture(opts: { plainRepo?: boolean } = {}) {
  const home = mkdtempSync(join(tmpdir(), "te-accept-branch-"));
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
    opts.plainRepo
      ? `name: ws\nprefix: WS\nresources: {}\nrepos: [code]\n`
      : `name: ws\nprefix: WS\nresources:\n  code: { kind: git, path: ${code}, base: main }\n`,
  );
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });
  const ws = resolveWorkspace(root, { home });
  const store = new PlansStore(ws, "test");
  await store.init();
  const wsr: WorkspaceRuntime = { ws, store };
  const ops = new WorkspaceOps(wsr, new SessionRegistry("test"), undefined, home);
  const writeItem = (id: string, status: string, extra = "", body = "") =>
    writeFileSync(join(plans, "items", "WS", `${id}.md`), item(id, status, extra, body));
  const reload = async () => {
    const st = new PlansStore(ws, "test");
    await st.init();
    return { st, o: new WorkspaceOps({ ws, store: st }, new SessionRegistry("test"), undefined, home) };
  };
  const commitBranch = (id: string, file: string) => {
    const branch = `te/${id}`;
    execFileSync("git", ["checkout", "-b", branch], { cwd: code });
    writeFileSync(join(code, file), `export const ${file.replace(/\W/g, "_")} = 1;\n`);
    execFileSync("git", ["add", file], { cwd: code });
    execFileSync("git", ["commit", "-m", `${id} work`], { cwd: code });
    execFileSync("git", ["checkout", "main"], { cwd: code });
    return branch;
  };
  return { home, root, plans, code, wsr, ops, writeItem, reload, commitBranch };
}

describe("accept with an unmerged te/<ID> branch (TE-0481)", () => {
  it("merges an exact te/<ID> branch for an in-review item with no claim", async () => {
    const f = await fixture();
    f.writeItem("WS-0100", "in_review", 'targets: ["@code:no_claim.ts"]\n');
    const { st, o } = await f.reload();
    const branch = f.commitBranch("WS-0100", "no_claim.ts");
    expect(st.idx.claims.has("WS-0100")).toBe(false);
    const r = await o.accept("WS-0100");
    expect(r.merged).toHaveLength(1);
    expect(st.idx.get("WS-0100")!.meta.status).toBe("done");
    expect(readFileSync(join(f.code, "no_claim.ts"), "utf8")).toContain("no_claim_ts");
    await git(f.code, ["branch", "-D", branch]).catch(() => {});
  });

  it("discovers the branch from Touches when meta.targets is empty, as in overlay mode", async () => {
    const f = await fixture({ plainRepo: true });
    f.writeItem("WS-0101", "in_review", "", "\n**Touches:** code: overlay.ts\n");
    const { st, o } = await f.reload();
    f.commitBranch("WS-0101", "overlay.ts");
    expect(st.idx.get("WS-0101")!.meta.targets ?? []).toEqual([]);
    expect(st.idx.claims.has("WS-0101")).toBe(false);
    const r = await o.accept("WS-0101");
    expect(r.merged).toHaveLength(1);
    expect(st.idx.get("WS-0101")!.meta.status).toBe("done");
    expect(readFileSync(join(f.code, "overlay.ts"), "utf8")).toContain("overlay_ts");
  });

  it("refuses when no work branch or merged evidence can be found", async () => {
    const f = await fixture();
    f.writeItem("WS-0102", "in_review", 'targets: ["@code:missing.ts"]\n');
    const { st, o } = await f.reload();
    expect(st.idx.claims.has("WS-0102")).toBe(false);
    await expect(o.accept("WS-0102")).rejects.toThrow(/no merged work found|work not found/);
    expect(st.idx.get("WS-0102")!.meta.status).toBe("in_review");
  });

  it("refuses a conflicting branch and leaves the item in_review", async () => {
    const f = await fixture();
    f.writeItem("WS-0104", "in_review", 'targets: ["@code:conflict.ts"]\n');
    const { st, o } = await f.reload();
    f.commitBranch("WS-0104", "conflict.ts");
    writeFileSync(join(f.code, "conflict.ts"), "export const conflict_ts = 2;\n");
    execFileSync("git", ["add", "conflict.ts"], { cwd: f.code });
    execFileSync("git", ["commit", "-m", "conflicting base change"], { cwd: f.code });
    await expect(o.accept("WS-0104")).rejects.toThrow(/cannot be merged|conflict/i);
    expect(st.idx.get("WS-0104")!.meta.status).toBe("in_review");
  });

  it("reports done, branch not merged in findings while the branch is ahead", async () => {
    const f = await fixture();
    f.writeItem("WS-0103", "done", 'targets: ["@code:stranded.ts"]\n');
    const { o } = await f.reload();
    f.commitBranch("WS-0103", "stranded.ts");
    const rows = await o.findings();
    expect(rows.some((x) => x.item === "WS-0103" && x.message.includes("done, branch not merged"))).toBe(true);
  });
});

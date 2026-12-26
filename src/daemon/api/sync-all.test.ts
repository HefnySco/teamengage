import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../store/store.js";
import { resolveWorkspace } from "../../core/config/config.js";
import { startDaemon, type DaemonHandle } from "../server/server.js";
import type { DaemonCtx } from "../server/context.js";
import { SessionRegistry } from "../sessions/sessions.js";
import { EventBus } from "./events.js";
import { registerApiRoutes } from "./api.js";

let home: string;
let daemon: DaemonHandle;
let api: (path: string, init?: RequestInit) => Promise<Response>;
let plansRepo: string;

const git = (cwd: string, args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" });
const ident = (cwd: string) => {
  git(cwd, ["config", "user.email", "t@t"]);
  git(cwd, ["config", "user.name", "t"]);
};
const commitFile = (cwd: string, file: string, body: string, message: string) => {
  writeFileSync(join(cwd, file), body);
  git(cwd, ["add", "-A"]);
  git(cwd, ["commit", "-q", "-m", message]);
};

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-sync-all-api-"));
  const proot = join(home, "proj");
  const plans = join(proot, ".teamengage");
  plansRepo = plans;
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  writeFileSync(join(plans, "workspace.yaml"), "name: proj\nprefix: WS\n");
  git(plans, ["init", "-q", "-b", "main"]);
  ident(plans);
  git(plans, ["add", "-A"]);
  git(plans, ["commit", "-q", "-m", "base"]);

  const alpha = join(home, "alpha.git");
  const beta = join(home, "beta.git");
  git(home, ["init", "-q", "--bare", alpha]);
  git(home, ["init", "-q", "--bare", beta]);
  git(plans, ["remote", "add", "alpha", alpha]);
  git(plans, ["push", "-q", "alpha", "main"]);
  git(home, ["--git-dir", alpha, "symbolic-ref", "HEAD", "refs/heads/main"]);
  git(home, ["--git-dir", beta, "symbolic-ref", "HEAD", "refs/heads/main"]);

  const other = join(home, "other");
  git(home, ["clone", "-q", alpha, other]);
  ident(other);
  commitFile(other, "remote.txt", "beta only\n", "remote only");
  git(other, ["remote", "add", "beta", beta]);
  git(other, ["push", "-q", "beta", "HEAD:main"]);

  commitFile(plans, "local.txt", "local one\n", "local one");
  git(plans, ["push", "-q", "alpha", "main"]);
  commitFile(plans, "local-two.txt", "local two\n", "local two");
  git(plans, ["remote", "add", "beta", beta]);
  git(plans, ["fetch", "-q", "alpha", "main"]);
  git(plans, ["fetch", "-q", "beta", "main"]);
  git(plans, ["branch", "--set-upstream-to=alpha/main", "main"]);

  mkdirSync(join(home, ".teamengage"), { recursive: true });
  writeFileSync(
    join(home, ".teamengage", "workspaces.yaml"),
    `workspaces:\n  proj:\n    root: ${proot}\n`,
  );

  const ws = resolveWorkspace(proot, { home });
  const store = new PlansStore(ws, "test");
  await store.init();
  const ctx: DaemonCtx = {
    home,
    machine: "test",
    workspaces: new Map([["proj", { ws, store }]]),
    sessions: new SessionRegistry("test"),
    bus: new EventBus(),
  };
  daemon = await startDaemon({
    home,
    register: (app) => registerApiRoutes(app, ctx),
  });
  api = (path, init = {}) =>
    fetch(`${daemon.url}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${daemon.token}`, ...(init.headers ?? {}) },
    });
});

afterAll(async () => {
  await daemon?.close();
  rmSync(home, { recursive: true, force: true });
});

describe("/api/sync-all dry run", () => {
  it("reports the selected remote and that remote's ahead and behind counts", async () => {
    const res = await api("/api/sync-all", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ dryRun: true, remote: "beta" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      plans: { remote?: string; ahead?: number; behind?: number; error?: string };
    };
    expect(body.plans.error).toBeUndefined();
    expect(body.plans.remote).toBe("beta");
    const counts = (remote: string) =>
      git(plansRepo, ["rev-list", "--left-right", "--count", `HEAD...${remote}/main`])
        .trim()
        .split(/\s+/)
        .map(Number);
    const [alphaAhead, alphaBehind] = counts("alpha");
    const [betaAhead, betaBehind] = counts("beta");
    expect([betaAhead, betaBehind]).not.toEqual([alphaAhead, alphaBehind]);
    expect(body.plans.ahead).toBe(betaAhead);
    expect(body.plans.behind).toBe(betaBehind);
  });
});

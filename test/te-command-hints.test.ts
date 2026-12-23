import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { EventBus } from "../src/daemon/api/events.js";
import { registerApiRoutes } from "../src/daemon/api/api.js";
import { teCommand } from "../src/core/address/te-command.js";
import type { DaemonCtx, WorkspaceRuntime } from "../src/daemon/server/context.js";
import { setLang, tfk } from "../web/i18n.js";

/**
 * TE-0880: a `te` command that a message tells the human to run names its
 * workspace — without --ws the command is refused on a machine with
 * several registered workspaces.
 */

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");

describe("teCommand", () => {
  it("appends the workspace and quotes a name the shell would split", () => {
    expect(teCommand("done XJ-0101", "boatyard")).toBe("te done XJ-0101 --ws boatyard");
    expect(teCommand("done XJ-0101", "boat yard")).toBe("te done XJ-0101 --ws 'boat yard'");
  });
});

describe("daemon refusals with two registered workspaces", () => {
  let home: string;
  let app: FastifyInstance;

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "te-command-hints-"));
    const workspaces = new Map<string, WorkspaceRuntime>();
    for (const [name, prefix] of [["boatyard", "BY"], ["sailloft", "SL"]]) {
      const root = join(home, name);
      const plans = join(root, ".teamengage");
      const code = join(root, "code");
      mkdirSync(join(plans, "items", prefix), { recursive: true });
      mkdirSync(code, { recursive: true });
      const item = (n: number, extra: string) =>
        writeFileSync(
          join(plans, "items", prefix, `${prefix}-000${n}.md`),
          `---\nid: ${prefix}-000${n}\ntype: task\ntitle: task ${n}\nstatus: in_review\nversion: 1\ntargets: ["@code:hull.ts"]\n${extra}---\n\n## Summary\nwork\n`,
        );
      item(1, "");
      item(2, `depends_on: [${prefix}-0001]\n`);
      writeFileSync(
        join(plans, "workspace.yaml"),
        `name: ${name}\nprefix: ${prefix}\nresources:\n  code: { kind: git, path: ${code}, base: main }\n`,
      );
      writeFileSync(join(code, "hull.ts"), "export const hull = 1;\n");
      for (const cwd of [plans, code]) {
        execFileSync("git", ["init", "-q", "-b", "main"], { cwd });
        execFileSync("git", ["config", "user.email", "t@t"], { cwd });
        execFileSync("git", ["config", "user.name", "t"], { cwd });
        execFileSync("git", ["add", "-A"], { cwd });
        execFileSync("git", ["commit", "-q", "-m", "init"], { cwd });
      }
      const ws = resolveWorkspace(root, { home });
      const store = new PlansStore(ws, "test");
      await store.init();
      workspaces.set(name, { ws, store });
    }
    const ctx = {
      home,
      machine: "test",
      workspaces,
      sessions: new SessionRegistry("test"),
      bus: new EventBus(),
    } as DaemonCtx;
    app = Fastify();
    registerApiRoutes(app, ctx);
    await app.ready();
  });

  afterAll(async () => {
    await app?.close();
    rmSync(home, { recursive: true, force: true });
  });

  const post = async (url: string, headers: Record<string, string> = {}, payload: object = {}) =>
    (await app.inject({ method: "POST", url, headers, payload })).json() as { message: string };

  it("the no-commits accept refusal names the item's own workspace", async () => {
    expect((await post("/api/items/BY-0001/accept?ws=boatyard")).message).toContain(
      "run te done BY-0001 --ws boatyard;",
    );
    expect((await post("/api/items/SL-0001/accept?ws=sailloft")).message).toContain(
      "run te done SL-0001 --ws sailloft;",
    );
  });

  it("the open-dependency refusal prints a complete te accept --force", async () => {
    expect((await post("/api/items/SL-0002/accept?ws=sailloft")).message).toContain(
      "te accept SL-0002 --force --ws sailloft",
    );
  });

  it("the mirror refusal stays human-only when no workspace is named", async () => {
    const r = await post("/api/mirror", { "x-te-session": "agent" }, { ref: "boatyard:BY-0001" });
    expect(r.message).toContain("human-only");
    expect(r.message).toContain("te mirror <ws:ID> --ws <workspace>");
  });
});

describe("the item sheet hint", () => {
  afterEach(() => setLang("en"));
  for (const lang of ["en", "ar"]) {
    it(`names the workspace (${lang})`, () => {
      setLang(lang);
      expect(tfk("sheetNoCommitsHint", { id: "BY-0001", ws: "boatyard" })).toContain(
        "te done BY-0001 --ws boatyard",
      );
    });
  }
});

describe("source guard", () => {
  // the human's item commands; prose such as "te verify results" names no
  // item, so the guard looks for a command followed by an operand
  const COMMAND =
    /\bte (?:done|accept|reject|approve|hold|unhold|draft|drop|answer|unflag|deps|mirror|verify|release|renumber|delete|delay|rollback|tell|star|dispatch|archive|attach|detach|dismiss|feature|found-by|key|relate|remind|reparent|set|snooze|supersede|tier|show)(?: again\b| after\b| \$\{| <|`|"|')/;

  const offenders = (text: string) =>
    text
      .split("\n")
      .map((line, i) => ({ line, n: i + 1 }))
      .filter(({ line }) => !/^\s*(\/\/|\/?\*)/.test(line))
      .filter(({ line }) => COMMAND.test(line) && !line.includes("--ws"));

  it("catches the bare forms this bug shipped", () => {
    expect(offenders("  : `if no code change was intended, run te done ${id}; or`;")).toHaveLength(1);
    expect(offenders('  ).withNext("te verify");')).toHaveLength(1);
    expect(offenders("  `result is stale — run te verify again`,")).toHaveLength(1);
    expect(offenders("  renumber = `te renumber ${id} ${next}`;")).toHaveLength(1);
    expect(offenders("  // run `te mirror <ref>`")).toHaveLength(0);
  });

  it("no daemon message prints an item command without --ws", () => {
    const files = (readdirSync(join(repo, "src/daemon"), { recursive: true }) as string[]).filter(
      (f) => f.endsWith(".ts") && !f.endsWith(".test.ts"),
    );
    expect(files.length).toBeGreaterThan(10);
    const found = files.flatMap((f) =>
      offenders(readFileSync(join(repo, "src/daemon", f), "utf8")).map(
        ({ line, n }) => `${f}:${n} ${line.trim()}`,
      ),
    );
    expect(found).toEqual([]);
  });

  it("each usage line of the human actions shows --ws", () => {
    const src = readFileSync(join(repo, "src/cli/commands/actions.ts"), "utf8");
    const usage = src.split("\n").filter((l) => l.includes("usage: te "));
    expect(usage.length).toBeGreaterThan(20);
    expect(usage.filter((l) => !l.includes("--ws"))).toEqual([]);
  });
});

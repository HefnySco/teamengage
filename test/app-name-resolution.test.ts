import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  resolveAppName,
  type AppNameLink,
  type AppNameScope,
} from "../src/core/route/app-resolution.js";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { startDaemon, type DaemonHandle } from "../src/daemon/server/server.js";
import type { DaemonCtx } from "../src/daemon/server/context.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { EventBus } from "../src/daemon/api/events.js";
import { registerMcpRoutes } from "../src/mcp/server/mcp.js";
import { registerReadTools } from "../src/mcp/tools/read.js";
import { registerWriteTools } from "../src/mcp/tools/write.js";

/**
 * TE-0864 / E6-07: an App name resolves to one owner, a choice, or nothing.
 * The order is qualified, local, link, global; no step moves the session.
 */

const app = (workspace: string, id: string, aliases: string[] = [], repo?: string) => ({
  workspace,
  id,
  aliases,
  ...(repo ? { repo } : {}),
});
const scope = (entries: AppNameScope["entries"], links: AppNameLink[] = []): AppNameScope => ({
  workspace: "home",
  entries,
  links,
});

describe("resolveAppName (TE-0864)", () => {
  const link = { name: "sim", target: "linked:Sim", aliases: ["simulator"] };

  it("takes the steps in order: qualified, local, link, then one global match", () => {
    const local = app("home", "sim");
    const linked = app("linked", "Sim");
    const far = app("far", "sim");
    const all = [far, linked, local];
    expect(resolveAppName("far:sim", scope(all, [link]))).toMatchObject({
      ref: "far:sim",
      via: "qualified",
    });
    expect(resolveAppName("sim", scope(all, [link]))).toMatchObject({
      ref: "home:sim",
      via: "local",
    });
    expect(resolveAppName("sim", scope([far, linked], [link]))).toMatchObject({
      ref: "linked:Sim",
      via: "link",
    });
    expect(resolveAppName("sim", scope([far]))).toMatchObject({ ref: "far:sim", via: "global" });
  });

  it("a local alias and a local repo also beat a link and a foreign id", () => {
    const entries = [
      app("home", "core", ["sim"], "sim-repo"),
      app("far", "sim"),
      app("far", "sim-repo"),
    ];
    expect(resolveAppName("SIM", scope(entries, [link]))).toMatchObject({ ref: "home:core" });
    expect(resolveAppName("sim-repo", scope(entries))).toMatchObject({ ref: "home:core" });
  });

  it("an exact stored spelling wins; another case resolves to the stored value", () => {
    const entries = [app("home", "tool"), app("home", "other", ["Tool"])];
    expect(resolveAppName("tool", scope(entries))).toMatchObject({ ref: "home:tool" });
    expect(resolveAppName("Tool", scope(entries))).toMatchObject({ ref: "home:other" });
    expect(resolveAppName("TOOL", scope(entries))).toMatchObject({ ref: "home:tool" });
    expect(resolveAppName(" FAR:be-SITL ", scope([app("far", "BE-Sitl")]))).toMatchObject({
      ref: "far:BE-Sitl",
      id: "BE-Sitl",
    });
  });

  it("a unique alias returns the owner id, bare and qualified", () => {
    const entries = [app("far", "BE-0002", ["SITL", "betaflight sitl"])];
    expect(resolveAppName("sitl", scope(entries))).toMatchObject({ ref: "far:BE-0002" });
    expect(resolveAppName("Betaflight SITL", scope(entries))).toMatchObject({ ref: "far:BE-0002" });
    expect(resolveAppName("far:sitl", scope(entries))).toMatchObject({
      ref: "far:BE-0002",
      via: "qualified",
    });
  });

  it("two owners make a choice, also when one matches by id and one by alias", () => {
    const entries = [app("zeta", "sim"), app("alpha", "engine", ["SIM"])];
    expect(resolveAppName("sim", scope(entries))).toEqual({
      status: "ambiguous",
      via: "global",
      choices: ["alpha:engine", "zeta:sim"],
    });
  });

  it("links that name one target agree; links that name two make a choice", () => {
    const entries = [app("a", "sim"), app("b", "sim")];
    const to = (target: string) => ({ name: "sitl", target });
    expect(resolveAppName("sitl", scope(entries, [to("a:sim"), to("A:SIM")]))).toMatchObject({
      ref: "a:sim",
      via: "link",
    });
    expect(resolveAppName("sitl", scope(entries, [to("a:sim"), to("b:sim")]))).toMatchObject({
      status: "ambiguous",
      choices: ["a:sim", "b:sim"],
    });
    expect(resolveAppName("Simulator", scope([app("linked", "Sim")], [link]))).toMatchObject({
      ref: "linked:Sim",
      via: "link",
    });
  });

  it("a failed explicit target or a broken link never falls back to a same-name App", () => {
    const entries = [app("home", "sim"), app("far", "sitl")];
    for (const name of ["gone:sim", "far:sim", ":sim", "home:"]) {
      const r = resolveAppName(name, scope(entries));
      expect(r.status, name).toBe("not_found");
      expect(JSON.stringify(r)).not.toContain("home:sim");
    }
    const broken = resolveAppName("sitl", scope(entries, [{ name: "sitl", target: "gone:sitl" }]));
    expect(broken.status).toBe("not_found");
    expect(JSON.stringify(broken)).not.toContain("far:sitl");
  });

  it("an unknown name gives no match and no near miss", () => {
    const entries = [app("home", "simulator"), app("far", "sim")];
    for (const name of ["simu", "", "  "]) {
      expect(resolveAppName(name, scope(entries))).toEqual({
        status: "not_found",
        message: expect.not.stringMatching(/simulator|far/),
      });
    }
  });
});

describe("route {app} on the MCP surface (TE-0864)", () => {
  let home: string;
  let daemon: DaemonHandle;
  let ctx: DaemonCtx;
  let client: Client;

  const doc = (id: string, extra = "") =>
    `---\nid: ${id}\ntitle: ${id}\nstatus: active\nkind: module\n${extra}---\n\n## Notes\nprivate text of ${id}\n`;

  async function add(name: string, prefix: string, packs: string, apps: Record<string, string>) {
    const root = join(home, name);
    mkdirSync(join(root, ".teamengage", "claims"), { recursive: true });
    mkdirSync(join(root, "apps"), { recursive: true });
    writeFileSync(
      join(root, ".teamengage", "workspace.yaml"),
      `name: ${name}\nprefix: ${prefix}\nmode: overlay\ncommit: false\npacks: [${packs}]\n`,
    );
    for (const [id, text] of Object.entries(apps)) {
      writeFileSync(join(root, "apps", `${id}.app.md`), text);
    }
    const store = new PlansStore(resolveWorkspace(root, { home }), "test");
    await store.init();
    ctx.workspaces.set(name, { ws: store.ws, store });
  }

  const route = async (args: Record<string, unknown>) => {
    const r = (await client.callTool({ name: "route", arguments: args })) as {
      isError?: boolean;
      content: { text?: string }[];
    };
    return { error: r.isError === true, text: r.content.map((c) => c.text ?? "").join("") };
  };
  const resolved = async (name: string) => JSON.parse((await route({ app: name })).text);

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "te-app-name-"));
    ctx = {
      home,
      machine: "test",
      workspaces: new Map(),
      sessions: new SessionRegistry("test"),
      bus: new EventBus(),
    };
    await add("consumer", "C", "teamengage, apps", {
      adapter: doc(
        "adapter",
        "repo: adapter-repo\naliases: [bridge]\nlinks:\n  - {name: sitl, target: owner:BE-0002, aliases: [flight sim]}\n",
      ),
      tool: doc("tool"),
    });
    await add("owner", "O", "teamengage, apps", {
      "BE-0002": doc("BE-0002", "aliases: [SITL]\n"),
      tool: doc("tool"),
      shared: doc("shared", "repo: secret-repo\n"),
    });
    await add("other", "T", "teamengage, apps", { shared: doc("shared") });
    await add("silent", "S", "teamengage", { hidden: doc("hidden") });
    daemon = await startDaemon({
      home,
      register: (server) =>
        registerMcpRoutes(server, {
          ctx,
          tools: (s, binding, c) => {
            registerReadTools(s, binding, c);
            registerWriteTools(s, binding, c);
          },
        }),
    });
    client = new Client({ name: "resolver", version: "0.0.1" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${daemon.url}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${daemon.token}` } },
      }),
    );
  });
  afterAll(async () => {
    await client.close().catch(() => {});
    await daemon.close();
    rmSync(home, { recursive: true, force: true });
  });

  it("needs a session, because the active workspace decides what is local", async () => {
    const r = await route({ app: "tool" });
    expect(r.error).toBe(true);
    expect(r.text).toContain("NO_SESSION");
    expect(r.text).not.toContain("owner:");
  });

  it("answers from the bound workspace on the core profile and moves nothing", async () => {
    await client.callTool({
      name: "start",
      arguments: { agent: "resolver", workspace: "consumer", role: "coder", item: "C-0000" },
    });
    await client.callTool({
      name: "hello",
      arguments: { agent: "resolver", workspace: "consumer", role: "coder" },
    });
    await client.callTool({
      name: "focus",
      arguments: { workspace: "owner", apps: ["tool"], locked: true },
    });
    const live = () => {
      const s = ctx.sessions
        .list()
        .filter((x) => x.agent === "resolver")
        .at(-1)!;
      return structuredClone({ workspace: s.workspace, role: s.role, focus: s.focus });
    };
    const before = live();
    expect(before.focus).toMatchObject({ workspace: "owner", locked: true });

    // the focus names owner, and the local App of the bound workspace still wins
    expect(await resolved("tool")).toMatchObject({ ref: "consumer:tool", via: "local" });
    expect(await resolved("adapter-repo")).toMatchObject({ ref: "consumer:adapter", via: "local" });
    expect(await resolved("sitl")).toMatchObject({ ref: "owner:BE-0002", via: "link" });
    expect(await resolved("Flight Sim")).toMatchObject({ ref: "owner:BE-0002", via: "link" });
    expect(await resolved("be-0002")).toMatchObject({ ref: "owner:BE-0002", via: "global" });
    expect(await resolved("OWNER:Tool")).toMatchObject({ ref: "owner:tool", via: "qualified" });
    expect(await resolved("shared")).toMatchObject({
      status: "ambiguous",
      choices: ["other:shared", "owner:shared"],
    });
    for (const name of ["hidden", "silent:hidden", "owner:adapter", "secret-repo", "nothing"]) {
      expect((await resolved(name)).status, name).toBe("not_found");
    }
    expect(live()).toEqual(before);
  });

  it("never prints document content and refuses a mix with a folder hint", async () => {
    expect((await route({ app: "owner:shared" })).text).not.toMatch(/private text|secret-repo/);
    const mixed = await route({ app: "tool", cwd: home });
    expect(mixed.error).toBe(true);
    expect(mixed.text).toContain("USAGE");
  });
});

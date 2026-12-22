import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { startDaemon, type DaemonHandle } from "../src/daemon/server/server.js";
import type { DaemonCtx } from "../src/daemon/server/context.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { EventBus } from "../src/daemon/api/events.js";
import { registerMcpRoutes } from "../src/mcp/server/mcp.js";
import { registerReadTools } from "../src/mcp/tools/read.js";
import { registerWriteTools } from "../src/mcp/tools/write.js";
import { AppConsumers } from "../src/daemon/links/app-consumers.js";
import { AppDirectory } from "../src/daemon/links/app-directory.js";

/**
 * TE-0866 / E6-09: direct App consumers across workspace links — the
 * qualified App brief names every workspace's Apps whose `uses` edge
 * resolves to it, once each, with visibility applied to the identities.
 * Fixtures: `owner` publishes `sim` (which uses `helper` locally);
 * `consumer` links two Apps to it and keeps an unused link, a
 * shared-repo App and a local dependency; `other` uses it directly,
 * holds a same-id App, and chains a transitive user that must not count.
 */

const app = (id: string, fields: string, body = "the app") =>
  `---\nid: ${id}\ntitle: ${id} title\nstatus: active\nkind: module\n${fields}---\n\n${body}\n`;

const publishes =
  "publishes:\n  - {to: [consumer], fields: [title, version], sections: [Endpoints]}\n";

describe("federated App consumers (TE-0866)", () => {
  let home: string;
  let daemon: DaemonHandle;
  let ctx: DaemonCtx;
  let client: Client;

  async function add(name: string, prefix: string, apps: Record<string, string>) {
    const root = join(home, name);
    mkdirSync(join(root, ".teamengage", "claims"), { recursive: true });
    mkdirSync(join(root, "apps"), { recursive: true });
    writeFileSync(
      join(root, ".teamengage", "workspace.yaml"),
      `name: ${name}\nprefix: ${prefix}\nmode: overlay\ncommit: false\npacks: [teamengage, apps]\n`,
    );
    for (const [id, text] of Object.entries(apps)) {
      writeFileSync(join(root, "apps", `${id}.app.md`), text);
    }
    const store = new PlansStore(resolveWorkspace(root, { home }), "test");
    await store.init();
    ctx.workspaces.set(name, { ws: store.ws, store });
  }

  const call = async (name: string, args: Record<string, unknown>) => {
    const r = (await client.callTool({ name, arguments: args })) as {
      isError?: boolean;
      content: { text?: string }[];
    };
    return { error: r.isError === true, text: r.content.map((c) => c.text ?? "").join("") };
  };

  const sources = () =>
    [...ctx.workspaces.entries()].map(([name, wsr]) => ({
      workspace: name,
      index: () => wsr.store.idx,
    }));
  const consumers = () => new AppConsumers(sources());

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "te-fed-consumers-"));
    ctx = {
      home,
      machine: "test",
      workspaces: new Map(),
      sessions: new SessionRegistry("test"),
      bus: new EventBus(),
    };
    await add("owner", "O", {
      sim: app(
        "sim",
        `version: 7\nrepo: shared-repo\nuses: [helper]\n${publishes}`,
        "## Endpoints\nowner endpoint\n",
      ),
      helper: app("helper", "version: 1\n", "owner helper"),
    });
    await add("consumer", "C", {
      bridge: app(
        "bridge",
        "links:\n  - {name: sitl, target: owner:sim}\nuses: [sitl]\n",
        "bridge body",
      ),
      // two local Apps using one link — each appears once under owner:sim
      sim: app(
        "sim",
        "links:\n  - {name: sitl, target: owner:sim}\nuses: [sitl, localdep]\n",
        "consumer sim body",
      ),
      localdep: app("localdep", "", "local dep"),
      // a link holder that never uses the App is not a consumer
      holder: app("holder", "links:\n  - {name: sitl, target: owner:sim}\n", "holder"),
      // same repo as owner:sim, no link, no uses — never a dependency
      standalone: app("standalone", "repo: shared-repo\n", "standalone"),
    });
    await add("other", "T", {
      // enough trailing consumers to fold the default brief list; their
      // z-prefix keeps the named fixtures inside the first page
      ...Object.fromEntries(
        Array.from({ length: 10 }, (_, i) => [
          `zfan${i}`,
          app(`zfan${i}`, "uses: [owner:sim]\n", "fan"),
        ]),
      ),
      tool: app("tool", "uses: [owner:sim]\n", "tool"),
      // same App id as the owner — a name collision is not a consumer
      sim: app("sim", "", "other sim"),
      // the bare `sim` key resolves to the local App even when a link with
      // the same name points at the foreign one — the collision is no edge
      collision: app(
        "collision",
        "links:\n  - {name: sim, target: owner:sim}\nuses: [sim]\n",
        "collision",
      ),
      // a foreign consumer of consumer:localdep — derived across the boundary,
      // never written into consumer's own reverse facet
      foreignuser: app("foreignuser", "uses: [consumer:localdep]\n", "foreignuser"),
      middle: app("middle", "uses: [owner:sim]\n", "middle"),
      // transitive: leaf → middle → owner:sim — leaf is not direct
      leaf: app("leaf", "uses: [middle]\n", "leaf"),
    });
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
    client = new Client({ name: "reader", version: "0.0.1" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${daemon.url}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${daemon.token}` } },
      }),
    );
    await call("start", { agent: "reader", workspace: "consumer", role: "coder" });
  });
  afterAll(async () => {
    await client.close().catch(() => {});
    await daemon.close();
    rmSync(home, { recursive: true, force: true });
  });

  it("lists each direct consumer once under the qualified owner — and only direct ones", async () => {
    const r = await call("brief", { id: "owner:sim" });
    expect(r.error).toBe(false);
    expect(r.text).toContain("consumers of owner:sim:");
    for (const q of ["consumer:bridge", "consumer:sim", "other:tool", "other:middle"]) {
      expect(r.text).toContain(q);
    }
    // once each — no duplicate rows for the two uses spellings
    expect(r.text.match(/consumer:bridge/g)).toHaveLength(1);
    expect(r.text.match(/other:middle/g)).toHaveLength(1);
    // not consumers: the unused link, the shared repo, the name collision,
    // the transitive user
    for (const q of [
      "consumer:holder",
      "consumer:standalone",
      "other:sim",
      "other:collision",
      "other:leaf",
    ]) {
      expect(r.text).not.toContain(q);
    }
    // the default list folds with the count of the visible rows it omitted
    expect(r.text).toContain("2 more consumers — brief owner:sim more=consumers");
    // foreign identities print quoted, as information only
    expect(r.text).toMatch(/^> consumers of owner:sim:$/m);
    expect(r.text).toMatch(/^> +consumer:bridge/m);
  });

  it("a local App brief names its qualified consumers, including foreign ones", async () => {
    const r = await call("brief", { id: "consumer:localdep" });
    expect(r.error).toBe(false);
    expect(r.text).toContain("consumers of consumer:localdep:");
    expect(r.text).toContain("consumer:sim");
    expect(r.text).toContain("other:foreignuser");
    expect(r.text).not.toContain("(some consumers are not visible to you)");
  });

  it("keeps the local consumers facet and the local execution graph unchanged", () => {
    const ownerIndex = ctx.workspaces.get("owner")!.store.idx;
    const consumerIndex = ctx.workspaces.get("consumer")!.store.idx;
    // foreign uses edges never write into the owner workspace's reverse facet
    expect(ownerIndex.get("sim")?.linked_from?.consumers).toBeUndefined();
    // the local facet still answers local edges only — the foreign consumer
    // of localdep is derived across the boundary, not stored here
    expect(
      consumerIndex.get("localdep")?.linked_from?.consumers?.refs.map((r) => r.id),
    ).toEqual(["sim"]);
    // no qualified foreign id becomes a node or a dependency of the local graph
    for (const index of [ownerIndex, consumerIndex]) {
      expect(index.get("other:foreignuser")).toBeUndefined();
      for (const it of index.items.values()) {
        expect(it.meta.depends_on ?? []).not.toContain("other:foreignuser");
      }
    }
  });

  it("an App with no consumers shows no consumers part", async () => {
    const r = await call("brief", { id: "consumer:bridge" });
    expect(r.error).toBe(false);
    expect(r.text).not.toContain("consumers of");
    expect(r.text).not.toContain("more=consumers");
  });

  it("more=consumers pages the derived list", async () => {
    const r = await call("brief", { id: "owner:sim", more: "consumers" });
    expect(r.error).toBe(false);
    expect(r.text).toContain("owner:sim § consumers");
    expect(r.text).toContain("consumer:bridge");
    expect(r.text).toContain("other:middle");
    expect(r.text).toContain("other:zfan9");
  });

  it("usesOf reads the same edges from the consumer side", () => {
    const c = consumers();
    expect(c.usesOf("consumer:bridge").entries.map((e) => e.qualified)).toEqual([
      "owner:sim",
    ]);
    expect(c.usesOf("other:leaf").entries.map((e) => e.qualified)).toEqual([
      "other:middle",
    ]);
    // the colliding bare key is the local App, not the same-named foreign link
    expect(c.usesOf("other:collision").entries.map((e) => e.qualified)).toEqual([
      "other:sim",
    ]);
    expect(c.usesOf("consumer:holder").entries).toEqual([]);
    expect(c.usesOf("consumer:holder").partial).toBe(false);
    // owner:sim's own uses edge — a same-workspace edge qualified the same way
    expect(c.usesOf("owner:sim").entries.map((e) => e.qualified)).toEqual([
      "owner:helper",
    ]);
  });

  it("visibility filters identities in both directions and marks partial", () => {
    const c = consumers();
    const noOther = (e: { workspace: string }) => e.workspace !== "other";
    const hidden = c.consumersOf("owner:sim", noOther);
    expect(hidden.entries.map((e) => e.qualified).sort()).toEqual([
      "consumer:bridge",
      "consumer:sim",
    ]);
    expect(hidden.partial).toBe(true);

    const none = c.consumersOf("owner:sim", () => false);
    expect(none.entries).toEqual([]);
    expect(none.partial).toBe(true);

    const producers = c.usesOf("consumer:sim", noOther);
    expect(producers.entries.map((e) => e.qualified).sort()).toEqual([
      "consumer:localdep",
      "owner:sim",
    ]);
    expect(producers.partial).toBe(false);
  });

  it("an unreadable source marks the answer partial, never empty-clean", () => {
    const src = sources();
    src.push({
      workspace: "ghost",
      index: () => {
        throw new Error("gone");
      },
    });
    const dir = new AppDirectory(src.filter((s) => s.workspace !== "ghost"));
    const c = new AppConsumers(src, dir);
    const r = c.consumersOf("owner:sim");
    expect(r.partial).toBe(true);
    expect(r.entries.length).toBeGreaterThan(0);
  });

  it("a workspace that failed to load marks the brief list partial", async () => {
    ctx.loadErrors = new Map([["gone", "bad root"]]);
    try {
      const r = await call("brief", { id: "owner:sim" });
      expect(r.error).toBe(false);
      expect(r.text).toContain("(some consumers are not visible to you)");
    } finally {
      ctx.loadErrors.delete("gone");
    }
    const clean = await call("brief", { id: "owner:sim" });
    expect(clean.text).not.toContain("(some consumers are not visible to you)");
  });

  it("removing the uses edge removes the consumer on the next read", async () => {
    const file = join(home, "consumer", "apps", "bridge.app.md");
    writeFileSync(
      file,
      app("bridge", "links:\n  - {name: sitl, target: owner:sim}\n", "bridge body"),
    );
    await ctx.workspaces.get("consumer")!.store.reindex();
    const r = await call("brief", { id: "owner:sim" });
    expect(r.text).not.toContain("consumer:bridge");
    expect(r.text).toContain("consumer:sim");
    expect(r.text).toContain("other:tool");
  });
});

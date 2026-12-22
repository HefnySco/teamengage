import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import YAML from "yaml";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { startDaemon, type DaemonHandle } from "../src/daemon/server/server.js";
import type { DaemonCtx } from "../src/daemon/server/context.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { EventBus } from "../src/daemon/api/events.js";
import { registerApiRoutes } from "../src/daemon/api/api.js";
import { registerMcpRoutes } from "../src/mcp/server/mcp.js";
import { registerReadTools } from "../src/mcp/tools/read.js";
import { registerWriteTools } from "../src/mcp/tools/write.js";
import { appsCmd } from "../src/cli/commands/apps.js";
import { appLinkWriteDeps } from "../src/daemon/links/app-link-write.js";

/**
 * TE-0874: `te apps link` writes the consumer declaration and the optional
 * producer publication as one checked, human-only two-file operation.
 */

const CONSUMER_DOC = `---
# consumer document comment
id: adapter # id comment
title: Adapter
status: active
kind: module
repo: adapter_repo
custom_consumer:
  nested: keep # nested comment
# trailing consumer comment
---

## Notes
consumer body line
`;

const PRODUCER_DOC = `---
# producer document comment
id: sim
title: Simulator # title comment
status: active
kind: module
version: 3
custom_producer: keep
publishes:
  - to: [third]
    fields: [title]
    sections: [Endpoints] # existing grant comment
# trailing producer comment
---

## Purpose
Producer purpose text

## Endpoints
udp endpoints

## Private
secret body
`;

let home: string;
let daemon: DaemonHandle;
let ctx: DaemonCtx;
let client: Client;
let consumerStore: PlansStore;
let ownerStore: PlansStore;
let openStore: PlansStore;
let openPath: string;
let consumerPath: string;
let producerPath: string;
const realWriteFile = appLinkWriteDeps.writeFile;

function metaOf(text: string): Record<string, unknown> {
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n/.exec(text);
  expect(match).not.toBeNull();
  return YAML.parse(match![1]) as Record<string, unknown>;
}

async function capture(fn: () => Promise<number>): Promise<{ code: number; text: string }> {
  const lines: string[] = [];
  const originalLog = console.log;
  console.log = (...args: unknown[]) => lines.push(args.map(String).join(" "));
  try {
    return { code: await fn(), text: lines.join("\n") };
  } finally {
    console.log = originalLog;
  }
}

const runLink = (args: string[]) => capture(() => appsCmd(["link", ...args], home));

async function reloadDocuments(): Promise<void> {
  await consumerStore.reloadDocument(consumerPath);
  await ownerStore.reloadDocument(producerPath);
}

function resetDocuments(consumerText = CONSUMER_DOC, producerText = PRODUCER_DOC): void {
  writeFileSync(consumerPath, consumerText);
  writeFileSync(producerPath, producerText);
}

const call = async (name: string, args: Record<string, unknown>) => {
  const result = (await client.callTool({ name, arguments: args })) as {
    isError?: boolean;
    content: { text?: string }[];
  };
  return {
    error: result.isError === true,
    text: result.content.map((c) => c.text ?? "").join(""),
  };
};

const findingKeys = async () => {
  const response = await fetch(`${daemon.url}/api/findings?ws=consumer`, {
    headers: { authorization: `Bearer ${daemon.token}` },
  });
  expect(response.status).toBe(200);
  const findings = (await response.json()) as { kind: string; item?: string }[];
  return findings.map((f) => `${f.kind}:${f.item ?? ""}`).sort();
};

beforeAll(async () => {
  delete process.env.TE_SESSION;
  home = mkdtempSync(join(tmpdir(), "te-app-link-command-"));
  ctx = {
    home,
    machine: "test",
    workspaces: new Map(),
    sessions: new SessionRegistry("test"),
    bus: new EventBus(),
  };

  const registry: Record<string, { root: string }> = {};
  for (const [name, prefix, extraYaml] of [
    ["consumer", "C", ""],
    ["owner", "O", "private: true\n"],
    ["open", "P", ""],
  ] as const) {
    const root = join(home, name);
    const plans = join(root, ".teamengage");
    mkdirSync(join(plans, "claims"), { recursive: true });
    mkdirSync(join(root, "apps"), { recursive: true });
    writeFileSync(
      join(plans, "workspace.yaml"),
      `name: ${name}\nprefix: ${prefix}\nmode: overlay\ncommit: false\npacks: [teamengage, apps]\n${extraYaml}`,
    );
    registry[name] = { root };
    const store = new PlansStore(resolveWorkspace(root, { home }), "test");
    if (name === "consumer") consumerStore = store;
    else if (name === "owner") ownerStore = store;
    else openStore = store;
    ctx.workspaces.set(name, { ws: store.ws, store });
  }
  mkdirSync(join(home, ".teamengage"), { recursive: true });
  writeFileSync(join(home, ".teamengage", "workspaces.yaml"), YAML.stringify({ workspaces: registry }));

  consumerPath = join(home, "consumer", "apps", "adapter.app.md");
  producerPath = join(home, "owner", "apps", "sim.app.md");
  openPath = join(home, "open", "apps", "web.app.md");
  resetDocuments();
  writeFileSync(
    openPath,
    `---\nid: web\ntitle: Web\nstatus: active\nkind: module\nversion: 1\n---\n\n## Endpoints\nhttp endpoints\n`,
  );
  await consumerStore.init();
  await ownerStore.init();
  await openStore.init();

  daemon = await startDaemon({
    home,
    register: (server) => {
      registerApiRoutes(server, ctx);
      registerMcpRoutes(server, {
        ctx,
        tools: (server2, binding, c) => {
          registerReadTools(server2, binding, c);
          registerWriteTools(server2, binding, c);
        },
      });
    },
  });
  client = new Client({ name: "reader", version: "0.0.1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${daemon.url}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${daemon.token}` } },
    }),
  );
  await call("hello", { agent: "reader", workspace: "consumer", role: "coder" });
}, 30_000);

beforeEach(async () => {
  appLinkWriteDeps.writeFile = realWriteFile;
  resetDocuments();
  await reloadDocuments();
});

afterAll(async () => {
  await client.close().catch(() => {});
  await daemon.close();
  rmSync(home, { recursive: true, force: true });
});

describe("te apps link (TE-0874)", () => {
  it("links two Apps, resolves the use, and is idempotent", async () => {
    const beforeFindings = await findingKeys();
    const producerBefore = readFileSync(producerPath, "utf8");
    const args = ["AdApTeR", "OWNER:SIM", "--purpose", "Observer bridge", "--ws", "CoNsUmEr"];

    const first = await runLink(args);
    expect(first.code).toBe(0);
    expect(first.text).toContain("content is not published");
    expect(first.text).toContain("publish it with: te apps link adapter owner:sim");
    expect(first.text).toContain("--publish Purpose");

    const consumerText = readFileSync(consumerPath, "utf8");
    const meta = metaOf(consumerText);
    expect(meta.links).toEqual([{ name: "sim", target: "owner:sim", purpose: "Observer bridge" }]);
    expect(meta.uses).toEqual(["sim"]);
    expect(meta.custom_consumer).toEqual({ nested: "keep" });
    expect(consumerText).toContain("# consumer document comment");
    expect(consumerText).toContain("# nested comment");
    expect(consumerText.endsWith("\n## Notes\nconsumer body line\n")).toBe(true);
    expect(readFileSync(producerPath, "utf8")).toBe(producerBefore);

    const uses = consumerStore.idx.get("adapter")?.resolved?.uses ?? [];
    expect(uses.find((r) => r.key === "sim")?.nodes).toEqual(["owner:sim"]);
    expect(await findingKeys()).toEqual(beforeFindings);

    const consumerAfterFirst = readFileSync(consumerPath, "utf8");
    const second = await runLink(args);
    expect(second.code).toBe(0);
    expect(second.text).toContain("no file changed");
    expect(readFileSync(consumerPath, "utf8")).toBe(consumerAfterFirst);
    expect(readFileSync(producerPath, "utf8")).toBe(producerBefore);
  });

  it("an open producer workspace never prints the unpublished hint (TE-0875)", async () => {
    const result = await runLink(["adapter", "open:web", "--ws", "consumer"]);
    expect(result.code).toBe(0);
    expect(result.text).not.toContain("content is not published");
    expect(result.text).not.toContain("publish it with");
    // the link write itself is unchanged
    const meta = metaOf(readFileSync(consumerPath, "utf8"));
    expect(meta.links).toEqual([{ name: "web", target: "open:web" }]);

    // the private producer still prints it
    resetDocuments();
    await reloadDocuments();
    const closed = await runLink(["adapter", "owner:sim", "--ws", "consumer"]);
    expect(closed.code).toBe(0);
    expect(closed.text).toContain("content is not published");
    expect(closed.text).toContain("publish it with: te apps link adapter owner:sim");
  });

  it("reads a privacy flag written after the daemon starts (TE-0875)", async () => {
    const workspaceYaml = join(home, "open", ".teamengage", "workspace.yaml");
    const before = readFileSync(workspaceYaml, "utf8");
    try {
      writeFileSync(workspaceYaml, `${before}private: true\n`);
      const result = await runLink(["adapter", "open:web", "--ws", "consumer"]);
      expect(result.code).toBe(0);
      expect(result.text).toContain("content is not published");
      expect(result.text).toContain("publish it with: te apps link adapter open:web");
    } finally {
      writeFileSync(workspaceYaml, before);
    }
  });

  it("keeps CRLF line endings in the edited document", async () => {
    const crlf = (s: string) => s.replace(/\n/g, "\r\n");
    resetDocuments(crlf(CONSUMER_DOC), crlf(PRODUCER_DOC));
    await reloadDocuments();

    const result = await runLink(["adapter", "owner:sim", "--ws", "consumer"]);
    expect(result.code).toBe(0);
    const text = readFileSync(consumerPath, "utf8");
    expect(text.replace(/\r\n/g, "")).not.toContain("\n");
    expect(text).toContain("\r\n## Notes\r\nconsumer body line\r\n");
  });

  it("keeps the original YAML layout when it edits frontmatter", async () => {
    const longLine =
      "custom_long: alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma";
    const consumerDoc = CONSUMER_DOC.replace(
      "repo: adapter_repo",
      `repo: adapter_repo\naliases:\n- control`,
    );
    const producerDoc = PRODUCER_DOC.replace(
      "custom_producer: keep",
      `custom_producer: keep\n${longLine}`,
    );
    expect(consumerDoc).not.toBe(CONSUMER_DOC);
    expect(producerDoc).not.toBe(PRODUCER_DOC);
    resetDocuments(consumerDoc, producerDoc);
    await reloadDocuments();

    const result = await runLink(["adapter", "owner:sim", "--publish", "Purpose", "--ws", "consumer"]);
    expect(result.code).toBe(0);
    expect(readFileSync(consumerPath, "utf8")).toContain("aliases:\n- control\n");
    const producerText = readFileSync(producerPath, "utf8");
    expect(producerText).toContain("fields: [title]\n");
    expect(producerText).toContain("sections: [Endpoints] # existing grant comment\n");
    expect(producerText).toContain(`${longLine}\n`);
  });

  it("resolves repo and alias spellings to the stored App ids", async () => {
    const consumerDoc = CONSUMER_DOC.replace("repo: adapter_repo", "repo: adapter_repo\naliases: [control]");
    const producerDoc = PRODUCER_DOC.replace(
      "kind: module",
      "kind: module\nrepo: sim_repo\naliases: [simulator]",
    );
    expect(consumerDoc).not.toBe(CONSUMER_DOC);
    expect(producerDoc).not.toBe(PRODUCER_DOC);
    resetDocuments(consumerDoc, producerDoc);
    await reloadDocuments();

    const result = await runLink(["ADAPTER_REPO", "OWNER:SIMULATOR", "--ws", "CONSUMER"]);
    expect(result.code).toBe(0);
    const meta = metaOf(readFileSync(consumerPath, "utf8"));
    expect(meta.links).toEqual([{ name: "sim", target: "owner:sim" }]);
    expect(meta.uses).toEqual(["sim"]);
  });

  it("publishes requested parts and keeps every other byte fact", async () => {
    const args = [
      "adapter",
      "owner:sim",
      "--purpose",
      "Observer bridge",
      "--publish",
      "purpose",
      "--publish-fields",
      "VERSION",
      "--ws",
      "consumer",
    ];
    const linked = await runLink(args);
    expect(linked.code).toBe(0);

    const producerText = readFileSync(producerPath, "utf8");
    const meta = metaOf(producerText);
    const grants = meta.publishes as Record<string, unknown>[];
    expect(grants[0]).toMatchObject({
      to: ["third"],
      fields: ["title"],
      sections: ["Endpoints"],
    });
    const consumerGrant = grants.find((g) => (g.to as string[]).includes("consumer"));
    expect(consumerGrant).toBeDefined();
    expect(consumerGrant!.sections).toEqual(["Purpose"]);
    expect(consumerGrant!.fields).toEqual(["version"]);
    expect(meta.custom_producer).toBe("keep");
    expect(producerText).toContain("# producer document comment");
    expect(producerText).toContain("# existing grant comment");
    expect(producerText.endsWith("\n## Purpose\nProducer purpose text\n\n## Endpoints\nudp endpoints\n\n## Private\nsecret body\n")).toBe(true);

    const brief = await call("brief", { id: "owner:sim" });
    expect(brief.error).toBe(false);
    expect(brief.text).toContain("## Purpose [owner:sim]");
    expect(brief.text).toContain("Producer purpose text");
    expect(brief.text).toContain("version: 3");
    expect(brief.text).not.toContain("## Endpoints");
    expect(brief.text).not.toContain("## Private");

    const consumerAfterFirst = readFileSync(consumerPath, "utf8");
    const producerAfterFirst = readFileSync(producerPath, "utf8");
    const second = await runLink(args);
    expect(second.code).toBe(0);
    expect(second.text).toContain("no file changed");
    expect(readFileSync(consumerPath, "utf8")).toBe(consumerAfterFirst);
    expect(readFileSync(producerPath, "utf8")).toBe(producerAfterFirst);
  });

  it("dry run prints the change of each file and writes nothing", async () => {
    const consumerBefore = readFileSync(consumerPath, "utf8");
    const producerBefore = readFileSync(producerPath, "utf8");
    const result = await runLink([
      "adapter",
      "owner:sim",
      "--purpose",
      "Observer bridge",
      "--publish",
      "Purpose",
      "--dry-run",
      "--ws",
      "consumer",
    ]);
    expect(result.code).toBe(0);
    expect(result.text).toContain("dry run:");
    expect(result.text).toContain("--- a/apps/adapter.app.md");
    expect(result.text).toContain("+++ b/apps/adapter.app.md");
    expect(result.text).toContain("--- a/apps/sim.app.md");
    expect(result.text).toContain("+++ b/apps/sim.app.md");
    expect(result.text).toMatch(/^\+.*sim$/m);
    expect(result.text).toMatch(/^\+.*Purpose$/m);
    expect(readFileSync(consumerPath, "utf8")).toBe(consumerBefore);
    expect(readFileSync(producerPath, "utf8")).toBe(producerBefore);
  });

  it("validation errors name the wrong value and change no file", async () => {
    const cases: { args: string[]; wrong: string }[] = [
      { args: ["adapter", "nowhere:sim", "--ws", "consumer"], wrong: "nowhere" },
      { args: ["adapter", "owner:sim", "--ws", "nowhere"], wrong: "nowhere" },
      { args: ["missing", "owner:sim", "--ws", "consumer"], wrong: "missing" },
      { args: ["adapter", "owner:missing", "--ws", "consumer"], wrong: "missing" },
      {
        args: ["adapter", "owner:sim", "--publish", "Missing", "--ws", "consumer"],
        wrong: "Missing",
      },
      {
        args: ["adapter", "owner:sim", "--publish-fields", "missing_field", "--ws", "consumer"],
        wrong: "missing_field",
      },
    ];
    for (const c of cases) {
      const consumerBefore = readFileSync(consumerPath, "utf8");
      const producerBefore = readFileSync(producerPath, "utf8");
      const result = await runLink(c.args);
      expect(result.code).not.toBe(0);
      expect(result.text).toContain(c.wrong);
      expect(readFileSync(consumerPath, "utf8")).toBe(consumerBefore);
      expect(readFileSync(producerPath, "utf8")).toBe(producerBefore);
    }
  });

  it("merges an exclusive object and scalar publication grant in place", async () => {
    const arrayBlock =
      "publishes:\n  - to: [third]\n    fields: [title]\n    sections: [Endpoints] # existing grant comment\n";
    const objectDoc = PRODUCER_DOC.replace(
      arrayBlock,
      "publishes:\n  to: consumer\n  fields: title\n  sections: Endpoints # existing grant comment\n",
    );
    expect(objectDoc).not.toBe(PRODUCER_DOC);
    resetDocuments(CONSUMER_DOC, objectDoc);
    await reloadDocuments();

    const result = await runLink(["adapter", "owner:sim", "--publish", "Purpose", "--ws", "consumer"]);
    expect(result.code).toBe(0);
    const meta = metaOf(readFileSync(producerPath, "utf8"));
    expect(Array.isArray(meta.publishes)).toBe(false);
    const grant = meta.publishes as Record<string, unknown>;
    expect(grant.to).toBe("consumer");
    expect(grant.fields).toBe("title");
    expect(grant.sections).toEqual(["Endpoints", "Purpose"]);
    expect(readFileSync(producerPath, "utf8")).toContain("# existing grant comment");

    const afterFirst = readFileSync(producerPath, "utf8");
    const second = await runLink(["adapter", "owner:sim", "--publish", "Purpose", "--ws", "consumer"]);
    expect(second.code).toBe(0);
    expect(second.text).toContain("no file changed");
    expect(readFileSync(producerPath, "utf8")).toBe(afterFirst);
  });

  it("adds a consumer grant instead of widening a shared list grant", async () => {
    const arrayBlock =
      "publishes:\n  - to: [third]\n    fields: [title]\n    sections: [Endpoints] # existing grant comment\n";
    const forms = [
      "publishes:\n  to: [third, consumer]\n  fields: title\n  sections: Endpoints # existing grant comment\n",
      "publishes:\n  - to: [third, consumer]\n    fields: [title]\n    sections: [Endpoints] # existing grant comment\n",
    ];
    for (const form of forms) {
      const producerDoc = PRODUCER_DOC.replace(arrayBlock, form);
      expect(producerDoc).not.toBe(PRODUCER_DOC);
      resetDocuments(CONSUMER_DOC, producerDoc);
      await reloadDocuments();

      const result = await runLink(["adapter", "owner:sim", "--publish", "Purpose", "--ws", "consumer"]);
      expect(result.code).toBe(0);
      const meta = metaOf(readFileSync(producerPath, "utf8"));
      const grants = (Array.isArray(meta.publishes) ? meta.publishes : [meta.publishes]) as Record<
        string,
        unknown
      >[];
      expect(grants).toHaveLength(2);
      expect(grants[0].to).toEqual(["third", "consumer"]);
      const sharedSections = Array.isArray(grants[0].sections)
        ? (grants[0].sections as string[])
        : [grants[0].sections];
      expect(sharedSections).toEqual(["Endpoints"]);
      expect(grants[1]).toMatchObject({ to: ["consumer"], sections: ["Purpose"] });
    }
  });

  it("adds a consumer grant instead of widening a wildcard grant", async () => {
    const arrayBlock =
      "publishes:\n  - to: [third]\n    fields: [title]\n    sections: [Endpoints] # existing grant comment\n";
    const forms = [
      "publishes:\n  - to: '*'\n    fields: [title]\n    sections: [Endpoints] # existing grant comment\n",
      "publishes:\n  - to: ['*', consumer]\n    fields: [title]\n    sections: [Endpoints] # existing grant comment\n",
    ];
    for (const form of forms) {
      const producerDoc = PRODUCER_DOC.replace(arrayBlock, form);
      expect(producerDoc).not.toBe(PRODUCER_DOC);
      resetDocuments(CONSUMER_DOC, producerDoc);
      await reloadDocuments();

      const result = await runLink(["adapter", "owner:sim", "--publish", "Purpose", "--ws", "consumer"]);
      expect(result.code).toBe(0);
      const meta = metaOf(readFileSync(producerPath, "utf8"));
      const grants = meta.publishes as Record<string, unknown>[];
      expect(grants).toHaveLength(2);
      expect(grants[0].sections).toEqual(["Endpoints"]);
      expect(grants[1]).toMatchObject({ to: ["consumer"], sections: ["Purpose"] });
    }
  });

  it("converts a single unrelated publication object into a list without losing it", async () => {
    const arrayBlock =
      "publishes:\n  - to: [third]\n    fields: [title]\n    sections: [Endpoints] # existing grant comment\n";
    const objectDoc = PRODUCER_DOC.replace(
      arrayBlock,
      "publishes: {to: [third], fields: [title], sections: [Endpoints]} # existing grant comment\n",
    );
    expect(objectDoc).not.toBe(PRODUCER_DOC);
    resetDocuments(CONSUMER_DOC, objectDoc);
    await reloadDocuments();

    const result = await runLink(["adapter", "owner:sim", "--publish", "Purpose", "--ws", "consumer"]);
    expect(result.code).toBe(0);
    const meta = metaOf(readFileSync(producerPath, "utf8"));
    const grants = meta.publishes as Record<string, unknown>[];
    expect(grants).toHaveLength(2);
    expect(grants[0]).toEqual({ to: ["third"], fields: ["title"], sections: ["Endpoints"] });
    expect(grants[1]).toMatchObject({ to: ["consumer"], sections: ["Purpose"] });
    const text = readFileSync(producerPath, "utf8");
    expect(text).toContain("# existing grant comment");
    expect(text.match(/# existing grant comment/g)).toHaveLength(1);
  });

  it("a conflicting local name is refused with its existing target", async () => {
    const conflictDoc = CONSUMER_DOC.replace(
      "# trailing consumer comment",
      "links:\n  - {name: sim, target: other:thing}\n# trailing consumer comment",
    );
    resetDocuments(conflictDoc);
    await reloadDocuments();
    const consumerBefore = readFileSync(consumerPath, "utf8");
    const producerBefore = readFileSync(producerPath, "utf8");
    const result = await runLink(["adapter", "owner:sim", "--ws", "consumer"]);
    expect(result.code).not.toBe(0);
    expect(result.text).toContain("other:thing");
    expect(readFileSync(consumerPath, "utf8")).toBe(consumerBefore);
    expect(readFileSync(producerPath, "utf8")).toBe(producerBefore);
  });

  it("a failed producer write restores the consumer bytes", async () => {
    const consumerBefore = readFileSync(consumerPath, "utf8");
    const producerBefore = readFileSync(producerPath, "utf8");
    let writes = 0;
    appLinkWriteDeps.writeFile = async (path, content) => {
      writes++;
      if (path === producerPath) throw new Error("forced producer write failure");
      return realWriteFile(path, content);
    };
    try {
      const result = await runLink([
        "adapter",
        "owner:sim",
        "--publish",
        "Purpose",
        "--ws",
        "consumer",
      ]);
      expect(result.code).not.toBe(0);
      expect(result.text).toContain("forced producer write failure");
    } finally {
      appLinkWriteDeps.writeFile = realWriteFile;
    }
    expect(writes).toBe(3);
    expect(readFileSync(consumerPath, "utf8")).toBe(consumerBefore);
    expect(readFileSync(producerPath, "utf8")).toBe(producerBefore);
  });

  it("the route is human-only and no MCP tool exposes the write", async () => {
    const consumerBefore = readFileSync(consumerPath, "utf8");
    const producerBefore = readFileSync(producerPath, "utf8");
    const response = await fetch(`${daemon.url}/api/apps/link?ws=consumer`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${daemon.token}`,
        "content-type": "application/json",
        "x-te-session": "agent-session",
      },
      body: JSON.stringify({ consumer_app: "adapter", target: "owner:sim" }),
    });
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("human-only");
    expect(readFileSync(consumerPath, "utf8")).toBe(consumerBefore);
    expect(readFileSync(producerPath, "utf8")).toBe(producerBefore);

    const tools: string[] = [];
    const fakeServer = {
      registerTool: (name: string) => tools.push(name),
    };
    registerWriteTools(
      fakeServer as never,
      { wsr: ctx.workspaces.get("consumer")! },
      ctx,
    );
    expect(tools.filter((name) => /(?:^|[_-])link(?:$|[_-])/i.test(name))).toEqual([]);
  });
});

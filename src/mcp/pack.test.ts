import { describe, it, expect, beforeAll, afterAll } from "vitest";
import YAML from "yaml";
import { copyFileSync, mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { PlansStore } from "../daemon/store/store.js";
import { resolveWorkspace } from "../core/config/config.js";
import { SessionRegistry } from "../daemon/sessions/sessions.js";
import { EventBus } from "../daemon/api/events.js";
import type { DaemonCtx } from "../daemon/server/context.js";
import { registerReadTools } from "./tools/read.js";
import { registerWriteTools } from "./tools/write.js";

/**
 * TE-0392 / K6: the propose type list and the role/tier enums come off
 * the loaded pack — a type a workspace ships in its own pack.yaml shows
 * in tools/list with no code change.
 */

let home: string;
let client: Client;
let server: McpServer;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const enumOf = (tool: any, path: string[]): string[] | undefined => {
  let node = tool?.inputSchema;
  for (const key of path) node = node?.properties?.[key] ?? node?.items?.properties?.[key];
  return node?.enum as string[] | undefined;
};

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-mcp-pack-"));
  const root = join(home, "ws");
  const plans = join(root, ".teamengage");
  mkdirSync(plans, { recursive: true });
  writeFileSync(join(plans, "workspace.yaml"), "name: ws\nprefix: WS\npacks: [teamengage]\n");
  // the workspace's own teamengage pack — the shipped one plus a type,
  // a capability and a tier the shipped pack does not declare
  const packYaml = YAML.parse(
    readFileSync(fileURLToPath(new URL("../packs/teamengage/pack.yaml", import.meta.url)), "utf8"),
  );
  packYaml.types.push({ id: "thought", display: { kind: "idea" }, source: true });
  packYaml.ui = { ...(packYaml.ui ?? {}), actions: { claim: "weigh", submit: "table", review: "judge" } };
  packYaml.capabilities.push("auditor");
  packYaml.fields.tier.values.push("ultra");
  mkdirSync(join(root, "packs", "teamengage"), { recursive: true });
  writeFileSync(join(root, "packs", "teamengage", "pack.yaml"), YAML.stringify(packYaml));
  // TE-0579: the pack's plans view names screens/plans.js — the fixture
  // pack folder must carry it or pack load refuses the missing screen
  mkdirSync(join(root, "packs", "teamengage", "screens"), { recursive: true });
  copyFileSync(
    fileURLToPath(new URL("../packs/teamengage/screens/plans.js", import.meta.url)),
    join(root, "packs", "teamengage", "screens", "plans.js"),
  );

  const ws = resolveWorkspace(root, { home });
  const ctx: DaemonCtx = {
    home,
    machine: "test",
    workspaces: new Map([["ws", { ws, store: new PlansStore(ws, "test") }]]),
    sessions: new SessionRegistry("test"),
    bus: new EventBus(),
  };

  server = new McpServer({ name: "pack-test", version: "0.0.1" });
  registerReadTools(server, {}, ctx);
  registerWriteTools(server, {}, ctx);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "pack-test-client", version: "0.0.1" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
});

afterAll(async () => {
  await client.close().catch(() => {});
  await server.close().catch(() => {});
  rmSync(home, { recursive: true, force: true });
});

describe("TE-0392 / K6 — the tool enums read the loaded pack", () => {
  it("a type the workspace's own pack declares shows in the propose tool — no code change", async () => {
    const { tools } = await client.listTools();
    const propose = tools.find((t) => t.name === "propose");
    expect(enumOf(propose, ["items", "type"])).toContain("thought");
  });

  it("action descriptions carry the pack's action labels (TE-0421)", async () => {
    const { tools } = await client.listTools();
    expect(tools.find((t) => t.name === "claim")?.description).toContain("weigh an item");
    expect(tools.find((t) => t.name === "submit")?.description).toContain("table work");
    expect(tools.find((t) => t.name === "review")?.description).toContain("judge another session");
  });

  it("the role and tier enums carry the pack's capabilities and tier values", async () => {
    const { tools } = await client.listTools();
    const hello = tools.find((t) => t.name === "hello");
    expect(enumOf(hello, ["role"])).toContain("auditor");
    expect(enumOf(hello, ["role"])).toContain("planner");
    expect(enumOf(hello, ["tier"])).toContain("ultra");
    expect(enumOf(hello, ["tier"])).toContain("standard");
  });
});

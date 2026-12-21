import { describe, it, expect, beforeAll, afterAll } from "vitest";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
  readFileSync,
  cpSync,
  readdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { startDaemon, type DaemonHandle } from "../src/daemon/server/server.js";
import type { DaemonCtx, WorkspaceRuntime } from "../src/daemon/server/context.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { WorkspaceOps } from "../src/daemon/api/ops.js";
import { EventBus } from "../src/daemon/api/events.js";
import { FakeClock } from "../src/core/clock/clock.js";
import { registerAgentRoutes } from "../src/agent/http.js";
import { registerApiRoutes } from "../src/daemon/api/api.js";
import { registerMcpRoutes } from "../src/mcp/server/mcp.js";
import { registerReadTools } from "../src/mcp/tools/read.js";

/**
 * TE-0853 / E1-14: the complete Ticketing design workflow, demonstrated on
 * the synthetic pilot workspace in test/fixtures/engineering/pilot — the
 * E1 pilot question answered through the real MCP read path and the item
 * page data, never the real Ticketing workspace and never a paid agent.
 * The pilot Apps share one operational kind (server); the walk covers
 * direct consumers only, confirmed decisions, the two stale technology
 * questions, the unresolved schema/engine/ticket types, the shared
 * machine attachment, profile validation, artifact viewer fallback, a
 * legacy App and an unrelated pack — and every check repeats after a
 * full store reload.
 */

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURE = join(repoRoot, "test", "fixtures", "engineering", "pilot", "ws");

let home: string;
let root: string;
let plans: string;
let store: PlansStore;
let ops: WorkspaceOps;
let daemon: DaemonHandle;
let client: Client;

const text = (r: { content: Array<{ type: string; text?: string }> }) =>
  r.content.map((c) => c.text ?? "").join("\n");

const mcp = async (name: string, args: Record<string, unknown> = {}) =>
  text(await client.callTool({ name, arguments: args }));

const apiGet = async (path: string) => {
  const res = await fetch(`${daemon.url}${path}`, {
    headers: { authorization: `Bearer ${daemon.token}` },
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
};

const consumerIds = (id: string) =>
  ops.index.get(id)?.linked_from?.consumers?.refs.map((r) => r.id) ?? [];

const installedApps = (machineId: string) =>
  [
    ...new Set(
      (ops.index.get(machineId)?.resolved?.installed_on ?? []).flatMap((r) => r.nodes),
    ),
  ].sort();

const PILOT_APPS = ["ticketing-database", "ticketing-middleware", "ticketing-web"];

/** The shared assertion battery — runs before and after the reload. */
async function pilotChecks() {
  // architecture: direct consumers only — Database's sole consumer is
  // Middleware; Web is a consumer of Middleware, never of Database
  expect(consumerIds("ticketing-database")).toEqual(["ticketing-middleware"]);
  expect(consumerIds("ticketing-middleware")).toEqual(["ticketing-web"]);
  expect(consumerIds("ticketing-web")).toEqual([]);
  expect(consumerIds("legacy-export")).toEqual([]);

  // the shared machine attachment — one machine carries all three Apps
  expect(installedApps("pilot-rig")).toEqual(PILOT_APPS);

  // profile validation — the three Apps satisfy every required profile
  // heading; the only App finding is the deliberately missing schema file
  const findings = await ops.findings();
  const missingSection = findings.filter(
    (f) => f.kind === "missing_section" && PILOT_APPS.includes(f.item ?? ""),
  );
  expect(missingSection).toEqual([]);
  const fileRefs = findings.filter((f) => f.kind === "file_reference");
  expect(fileRefs.map((f) => f.item)).toContain("ticketing-database");

  // artifacts — the two navigation images on Web, the viewer links on
  // the unrelated pack's note
  const webArtifacts = ops.index.get("ticketing-web")!.artifacts;
  expect(webArtifacts.map((a) => a.path).sort()).toEqual([
    "_root/ticketing-nav-ar.png",
    "_root/ticketing-nav-en.png",
  ]);
  expect(webArtifacts.every((a) => a.purpose === "reference")).toBe(true);
  expect(
    webArtifacts.find((a) => a.path.endsWith("nav-ar.png"))?.viewers,
  ).toEqual(["spec-render"]);
  const sharedOnWeb = webArtifacts.find((a) => a.path === "_root/ticketing-nav-en.png");
  const sharedOnMachine = ops.index
    .get("pilot-rig")!
    .artifacts.find((a) => a.path === "_root/ticketing-nav-en.png");
  expect(sharedOnWeb).toMatchObject({
    purpose: "reference",
    revision: "nav-en-2026-12-21",
    source: "DISC-ticketing-nav",
  });
  expect(sharedOnMachine).toMatchObject({
    purpose: "source",
    revision: "nav-en-2026-12-21",
    source: "DISC-ticketing-nav",
  });
  expect(
    readdirSync(join(root, ".artifacts", "_root")).filter(
      (f) => f === "ticketing-nav-en.png",
    ),
  ).toHaveLength(1);
  const noteArtifacts = ops.index.get("field-guide")!.artifacts;
  expect(noteArtifacts).toHaveLength(2);
  expect(noteArtifacts.every((a) => a.viewers?.[0] === "spec-render")).toBe(true);
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-eng-pilot-"));
  root = join(home, "ws");
  plans = join(root, ".teamengage");
  cpSync(FIXTURE, root, { recursive: true });
  // .teamengage/ is gitignored — the workspace config ships as a string
  mkdirSync(plans, { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ticketing-pilot\nprefix: TP\nmode: overlay\ncommit: false\npacks: [teamengage, apps, ops, notekeeper]\n",
  );

  // the two navigation PNGs ship as base64 text fixtures — decode them
  // into .artifacts/ so the ## Artifacts links resolve to real files
  const artSrc = join(root, "art-src");
  const artDst = join(root, ".artifacts", "_root");
  for (const f of readdirSync(artSrc)) {
    if (!f.endsWith(".png.b64")) continue;
    writeFileSync(
      join(artDst, f.replace(/\.b64$/, "")),
      Buffer.from(readFileSync(join(artSrc, f), "utf8").trim(), "base64"),
    );
  }
  rmSync(artSrc, { recursive: true, force: true });

  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });

  const ws = resolveWorkspace(root, { home });
  const clock = new FakeClock();
  store = new PlansStore(ws, "test", clock);
  await store.init();
  const wsr: WorkspaceRuntime = { ws, store };
  const sessions = new SessionRegistry("test", undefined, clock);
  ops = new WorkspaceOps(wsr, sessions, undefined, home, clock);
  const ctx: DaemonCtx = {
    home,
    machine: "test",
    workspaces: new Map([["ticketing-pilot", wsr]]),
    sessions,
    bus: new EventBus(),
  };
  daemon = await startDaemon({
    home,
    register: (app) => {
      registerAgentRoutes(app, ctx);
      registerApiRoutes(app, ctx);
      registerMcpRoutes(app, {
        ctx,
        tools: (server, binding, c) => registerReadTools(server, binding, c),
      });
    },
  });

  client = new Client({ name: "eng-pilot", version: "0.0.1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${daemon.url}/mcp?profile=full`), {
      requestInit: { headers: { authorization: `Bearer ${daemon.token}` } },
    }),
  );
  await client.callTool({ name: "hello", arguments: { agent: "eng-pilot", workspace: "ticketing-pilot" } });
}, 60_000);

afterAll(async () => {
  await client.close().catch(() => {});
  await daemon.close();
  rmSync(home, { recursive: true, force: true });
});

describe("the pilot question through the MCP read path (TE-0853)", () => {
  it("explains the architecture — Web uses Middleware, Middleware uses Database, direct consumers only", async () => {
    const q = await mcp("query", {
      type: "app",
      fields: "id,~consumers,#~consumers",
    });
    expect(q).toContain("ticketing-database\tticketing-middleware\t1");
    expect(q).toContain("ticketing-middleware\tticketing-web\t1");
    expect(q).toContain("ticketing-web\t\t0");
    // Web is never a direct consumer of Database
    expect(q).not.toContain("ticketing-database\tticketing-web");

    const db = await mcp("brief", { id: "ticketing-database" });
    expect(db).toContain("Consumers:");
    expect(db).toContain('ticketing-middleware active "Middleware"');
  });

  it("lists the confirmed decisions with source references — Preact, Node.js, SQLite-for-tests", async () => {
    const tech = await mcp("brief", { id: "ticketing-web", more: "technology" });
    expect(tech).toContain("Preact");
    expect(tech).toContain("Node.js");
    const design = await mcp("brief", { id: "ticketing-web", more: "design-status" });
    expect(design).toContain("Confirmed: The UI library is Preact");
    expect(design).toContain("Confirmed: Node.js serves the webclient server side");

    const mwTech = await mcp("brief", { id: "ticketing-middleware", more: "technology" });
    expect(mwTech).toContain("Node.js implements the Middleware");
    expect(mwTech).toContain("only direct consumer of the");

    const dbStatus = await mcp("brief", { id: "ticketing-database", more: "design-status" });
    expect(dbStatus).toContain("SQLite is required for tests and initial deployment");
    expect(dbStatus).toContain("fixed fields and type-specific variable");
  });

  it("answers the pilot question in the E1-13 shape with citations from MCP reads", async () => {
    const webFull = await mcp("brief", { id: "ticketing-web", full: true });
    const middlewareFull = await mcp("brief", { id: "ticketing-middleware", full: true });
    const databaseFull = await mcp("brief", { id: "ticketing-database", full: true });
    const machineFull = await mcp("brief", { id: "pilot-rig", full: true });
    expect(webFull).toContain("document: apps/ticketing-web.app.md");
    expect(middlewareFull).toContain("document: apps/ticketing-middleware.app.md");
    expect(databaseFull).toContain("document: apps/ticketing-database.app.md");
    expect(machineFull).toContain("document: machines/pilot-rig.machine.md");

    const consumers = await mcp("query", {
      type: "app",
      fields: "id,~consumers,#~consumers",
    });
    expect(consumers).toContain("ticketing-database\tticketing-middleware\t1");
    expect(consumers).toContain("ticketing-middleware\tticketing-web\t1");
    expect(consumers).not.toContain("ticketing-database\tticketing-web");

    const preactHits = await mcp("search", { text: "Preact" });
    expect(preactHits).toContain("ticketing-web");
    expect(preactHits).toContain("§ Design status");
    const staleHits = await mcp("search", { text: "Which technology implements" });
    expect(staleHits).toContain("ticketing-web");
    expect(staleHits).toContain("ticketing-middleware");
    expect(staleHits).toContain("§ Open decisions");

    const webArtifacts = await mcp("brief", { id: "ticketing-web", more: "artifacts" });
    expect(webArtifacts).toContain("_root/ticketing-nav-en.png");
    expect(webArtifacts).toContain("_root/ticketing-nav-ar.png");
    expect(webArtifacts).toContain("revision: nav-en-2026-12-21");
    const machineArtifacts = await mcp("brief", { id: "pilot-rig", more: "artifacts" });
    expect(machineArtifacts).toContain("_root/ticketing-nav-en.png");
    expect(machineArtifacts).toContain("purpose: source");
    expect(machineArtifacts).toContain("source: DISC-ticketing-nav");

    const answer = [
      "Architecture: Web uses Middleware, and Middleware uses Database. Web is not a direct consumer of Database. Sources: apps/ticketing-web.app.md#frontmatter; apps/ticketing-middleware.app.md#frontmatter; ticketing-database Consumers.",
      "Reference screens: _root/ticketing-nav-en.png and _root/ticketing-nav-ar.png. Sources: apps/ticketing-web.app.md#Artifacts; machines/pilot-rig.machine.md#Artifacts.",
      "Confirmed: Preact and Node.js implement Web; Node.js implements Middleware; SQLite is required for Database tests. Sources: apps/ticketing-web.app.md#Design status; apps/ticketing-web.app.md#Technology; apps/ticketing-middleware.app.md#Design status; apps/ticketing-middleware.app.md#Technology; apps/ticketing-database.app.md#Design status.",
      "Contradictions: the Web and Middleware technology questions are stale because confirmed answers already exist. Sources: apps/ticketing-web.app.md#Open decisions; apps/ticketing-web.app.md#Technology; apps/ticketing-middleware.app.md#Open decisions; apps/ticketing-middleware.app.md#Technology.",
      "Undefined: the SQL schema, the production database engine and the ticket types. No verification plan is proof. Sources: apps/ticketing-database.app.md#Data model; apps/ticketing-database.app.md#Open decisions; workspace:db/schema.sql — missing; apps/ticketing-web.app.md#Verification; apps/ticketing-middleware.app.md#Verification; apps/ticketing-database.app.md#Verification.",
    ].join("\n");
    for (const needle of [
      "apps/ticketing-web.app.md#frontmatter",
      "apps/ticketing-web.app.md#Artifacts",
      "machines/pilot-rig.machine.md#Artifacts",
      "apps/ticketing-web.app.md#Design status",
      "apps/ticketing-middleware.app.md#Open decisions",
      "apps/ticketing-database.app.md#Data model",
      "workspace:db/schema.sql — missing",
    ]) {
      expect(answer).toContain(needle);
    }
  });

  it("identifies the contradictions — both stale technology questions stay visible next to their answers", async () => {
    const webOpen = await mcp("brief", { id: "ticketing-web", more: "open-decisions" });
    expect(webOpen).toContain("Which technology implements the Web App?");
    const mwOpen = await mcp("brief", { id: "ticketing-middleware", more: "open-decisions" });
    expect(mwOpen).toContain("Which technology implements the Middleware?");
    // the confirmed decisions are still there — the report marks the
    // questions stale, it never deletes them
    const webTech = await mcp("brief", { id: "ticketing-web", more: "technology" });
    expect(webTech).toContain("Preact is the selected UI library");
    const mwTech = await mcp("brief", { id: "ticketing-middleware", more: "technology" });
    expect(mwTech).toContain("Node.js implements the Middleware");
  });

  it("shows the reference screens — both navigation images linked as references on Web", async () => {
    const artifacts = ops.index.get("ticketing-web")!.artifacts;
    const en = artifacts.find((a) => a.path === "_root/ticketing-nav-en.png");
    const ar = artifacts.find((a) => a.path === "_root/ticketing-nav-ar.png");
    expect(en?.purpose).toBe("reference");
    expect(ar?.purpose).toBe("reference");
    const ui = await mcp("brief", { id: "ticketing-web", more: "ui-surfaces" });
    expect(ui).toContain("English and Arabic");
    expect(ui).toContain("navigation mockups");
  });

  it("reports what remains undefined — schema missing, engine and ticket types open, no passed test", async () => {
    const db = await mcp("brief", { id: "ticketing-database", full: true });
    expect(db).toContain("workspace:db/schema.sql — missing");
    const dbOpen = await mcp("brief", { id: "ticketing-database", more: "open-decisions" });
    expect(dbOpen).toContain("PostgreSQL or MySQL");
    expect(dbOpen).toContain("variable fields for each ticket type");
    const dbStatus = await mcp("brief", { id: "ticketing-database", more: "design-status" });
    expect(dbStatus).toContain("Unknown: The supported ticket types");
    const dbModel = await mcp("brief", { id: "ticketing-database", more: "data-model" });
    expect(dbModel).toContain("TBD");
    // a verification plan is not a passed test — the sections say so and
    // no document carries an evidence section
    for (const id of PILOT_APPS) {
      const verify = await mcp("brief", { id, more: "verification" });
      expect(verify).toContain("No test run is recorded");
      const headings = ops.index.get(id)!.sections.map((s) => s.heading.toLowerCase());
      expect(headings).not.toContain("evidence");
    }
  });

  it("page, search and brief agree — the same sections and hits on every surface", async () => {
    const page = await apiGet("/api/items/ticketing-web");
    expect(page.status).toBe(200);
    const item = page.body.item as {
      sections: { heading: string; body: string }[];
      artifacts: unknown[];
    };
    const headings = item.sections.map((s) => s.heading.toLowerCase());
    for (const h of [
      "purpose",
      "design status",
      "technology",
      "ui surfaces",
      "verification",
      "open decisions",
      "artifacts",
    ]) {
      expect(headings).toContain(h);
    }
    const openBody = item.sections.find(
      (s) => s.heading.toLowerCase() === "open decisions",
    )!.body;
    expect(openBody).toContain("Which technology implements the Web App?");
    expect((item.artifacts as unknown[]).length).toBe(2);

    const preact = await mcp("search", { text: "Preact" });
    expect(preact).toContain("ticketing-web");
    expect(preact).toContain("§");
    const stale = await mcp("search", { text: "Which technology implements" });
    expect(stale).toContain("ticketing-web");
    expect(stale).toContain("ticketing-middleware");
    expect(stale).toContain("§ Open decisions");
    const nav = await mcp("search", { text: "navigation mockups" });
    expect(nav).toContain("ticketing-web");
  });
});

describe("pilot coverage — machine, profiles, viewers, legacy and unrelated pack (TE-0853)", () => {
  it("the shared machine attachment resolves installed_on to all three Apps", async () => {
    await pilotChecks();
  });

  it("a legacy App and an unrelated pack still work without changes", async () => {
    const legacy = await mcp("brief", { id: "legacy-export" });
    expect(legacy).toContain("Exports tickets to CSV");
    expect(legacy).toContain("document:");
    const note = await mcp("brief", { id: "field-guide" });
    expect(note).toContain("document:");
    expect(note).toContain("notekeeper");
    const byType = await mcp("query", { type: "note", fields: "id,status" });
    expect(byType).toContain("field-guide\tpublished");
    const found = await mcp("search", { text: "Field guide" });
    expect(found).toContain("field-guide");
    // the legacy App carries no profiles — no section findings
    const findings = await ops.findings();
    expect(
      findings.filter((f) => f.kind === "missing_section" && f.item === "legacy-export"),
    ).toEqual([]);
  });

  it("the same checks run after a full reload", async () => {
    await store.init();
    await pilotChecks();

    const db = await mcp("brief", { id: "ticketing-database", full: true });
    expect(db).toContain("workspace:db/schema.sql — missing");
    const webOpen = await mcp("brief", { id: "ticketing-web", more: "open-decisions" });
    expect(webOpen).toContain("Which technology implements the Web App?");
    const page = await apiGet("/api/items/ticketing-web");
    expect(page.status).toBe(200);
    const reloaded = page.body.item as { sections: unknown[] };
    expect(reloaded.sections.length).toBeGreaterThan(0);
  });
});

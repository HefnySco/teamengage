import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { startDaemon, type DaemonHandle } from "../src/daemon/server/server.js";
import type { DaemonCtx, WorkspaceRuntime } from "../src/daemon/server/context.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { EventBus } from "../src/daemon/api/events.js";
import { registerMcpRoutes } from "../src/mcp/server/mcp.js";
import { registerReadTools } from "../src/mcp/tools/read.js";
import { registerWriteTools } from "../src/mcp/tools/write.js";
import { LinkedWorkspaces, type KnownWorkspaceIndex } from "../src/daemon/links/links.js";
import { ObservedStore } from "../src/core/observed/observed.js";
import { workspacePack } from "../src/core/ops/machine.js";

/**
 * TE-0869 / E6-12: the Betaflight SITL pilot of the federated App read
 * surface. The two workspaces are synthetic fixture copies — no live
 * Betaflight or DroneEngage checkout, hardware or network takes part. The
 * reads run through the real MCP daemon surface: route, brief, search and
 * the read-only impact report.
 */

const FIXTURES = fileURLToPath(new URL("./fixtures/federated-apps/", import.meta.url));
const sha256Of = (text: string): string => createHash("sha256").update(text).digest("hex");

const gitIn = (dir: string, args: string[]): string =>
  execFileSync("git", ["-C", dir, ...args], {
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "test",
      GIT_AUTHOR_EMAIL: "test@test",
      GIT_COMMITTER_NAME: "test",
      GIT_COMMITTER_EMAIL: "test@test",
    },
    encoding: "utf8",
  });

const commitAll = (dir: string, message: string): string => {
  gitIn(dir, ["add", "-A"]);
  gitIn(dir, ["commit", "-q", "-m", message]);
  return gitIn(dir, ["rev-parse", "HEAD"]).trim();
};

const resultRecord = (proof: string) => ({
  at: "2026-01-01T10:00:00Z",
  actor: { session: "pilot@test#1", machine: "test" },
  basis: { kind: "item", ref: "DE-0001" },
  verdict: "works",
  machine: "testbench",
  artifact_hash: "hash-v2",
  proof,
});

const buildRecord = {
  at: "2026-01-01T08:00:00Z",
  artifact_hash: "hash-v2",
  commit: "abc123456789",
  machine: "builder",
  toolchain: "gcc 12",
  flags: "Release",
};

describe("federated Apps Betaflight SITL pilot (TE-0869)", () => {
  let home: string;
  let daemon: DaemonHandle;
  let ctx: DaemonCtx;
  let client: Client;
  let consumerLinks: LinkedWorkspaces;
  let betaflightRoot = "";
  let droneengageRoot = "";
  let producerAppFile = "";
  let adapterFile = "";
  let consumerStore: PlansStore;
  let v1Sha = "";

  const copyWorkspace = (name: string, replacements: Record<string, string> = {}): string => {
    const root = join(home, name);
    cpSync(join(FIXTURES, name), root, { recursive: true });
    mkdirSync(join(root, ".teamengage", "claims"), { recursive: true });
    let yaml = readFileSync(join(root, "workspace.yaml"), "utf8");
    for (const [token, value] of Object.entries(replacements)) {
      yaml = yaml.replaceAll(token, value);
    }
    writeFileSync(join(root, ".teamengage", "workspace.yaml"), yaml);
    rmSync(join(root, "workspace.yaml"));
    return root;
  };

  const writeItem = (root: string, id: string, source: string, dependsOn: string[] = []) => {
    const prefix = id.split("-")[0];
    mkdirSync(join(root, ".teamengage", "items", prefix), { recursive: true });
    writeFileSync(
      join(root, ".teamengage", "items", prefix, `${id}.md`),
      `---\nid: ${id}\ntype: task\ntitle: ${id} fixture work\nstatus: ready\nversion: 1\n` +
        `source: ${source}\ndepends_on: [${dependsOn.join(", ")}]\n---\n\n## Summary\nfixture item\n`,
    );
  };

  const loadWorkspace = async (name: string): Promise<WorkspaceRuntime> => {
    const root = join(home, name);
    const store = new PlansStore(resolveWorkspace(root, { home }), "test");
    await store.init();
    const runtime: WorkspaceRuntime = { ws: store.ws, store };
    ctx.workspaces.set(name, runtime);
    return runtime;
  };

  const call = async (name: string, args: Record<string, unknown>) => {
    const r = (await client.callTool({ name, arguments: args })) as {
      isError?: boolean;
      content: { text?: string }[];
    };
    return { error: r.isError === true, text: r.content.map((c) => c.text ?? "").join("") };
  };

  const live = () => {
    const s = ctx.sessions
      .list()
      .filter((x) => x.agent === "pilot")
      .at(-1)!;
    return structuredClone({ workspace: s.workspace, role: s.role, focus: s.focus });
  };

  const dependencySnapshot = () =>
    structuredClone({
      de1: consumerStore.idx.get("DE-0001")?.meta.depends_on,
      de2: consumerStore.idx.get("DE-0002")?.meta.depends_on,
    });

  const treeSnapshot = (root: string): Record<string, string> => {
    const out: Record<string, string> = {};
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
        a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
      )) {
        if (entry.name === ".git") continue;
        const abs = join(dir, entry.name);
        if (entry.isDirectory()) walk(abs);
        else if (entry.isFile()) out[relative(root, abs)] = sha256Of(readFileSync(abs, "utf8"));
      }
    };
    walk(root);
    return out;
  };

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "te-fed-pilot-"));
    ctx = {
      home,
      machine: "test",
      workspaces: new Map(),
      sessions: new SessionRegistry("test"),
      bus: new EventBus(),
    };

    betaflightRoot = copyWorkspace("betaflight");
    producerAppFile = join(betaflightRoot, "apps", "be-sitl.app.md");
    const v1 = readFileSync(join(betaflightRoot, "apps", "be-sitl.app.v1.md"), "utf8");
    const v2 = readFileSync(join(betaflightRoot, "apps", "be-sitl.app.v2.md"), "utf8");
    writeFileSync(producerAppFile, v1);
    gitIn(betaflightRoot, ["init", "-q", "-b", "main"]);
    commitAll(betaflightRoot, "betaflight sitl revision 1");
    v1Sha = sha256Of(v1);
    writeFileSync(producerAppFile, v2);
    commitAll(betaflightRoot, "betaflight sitl revision 2");

    droneengageRoot = copyWorkspace("droneengage", { __BETAFLIGHT_ROOT__: betaflightRoot });
    adapterFile = join(droneengageRoot, "apps", "betaflight-adapter.app.md");
    const adapterTemplate = readFileSync(
      join(droneengageRoot, "apps", "betaflight-adapter.app.md.template"),
      "utf8",
    );
    writeFileSync(adapterFile, adapterTemplate.replaceAll("__SITL_V1_SHA256__", v1Sha));
    copyWorkspace("other");
    copyWorkspace("closed");
    writeItem(betaflightRoot, "BE-0002", "PHASE-01-standalone-betaflight-sitl.md");
    writeItem(betaflightRoot, "BE-0013", "DISC-02-production-interface-boundary.md");
    writeItem(droneengageRoot, "DE-0001", "TASK-001-connect-studio-to-betaflight-sitl.md", ["DE-0002"]);
    writeItem(droneengageRoot, "DE-0002", "TASK-002-keep-one-betaflight-adapter.md");

    const betaflight = await loadWorkspace("betaflight");
    const droneengage = await loadWorkspace("droneengage");
    const other = await loadWorkspace("other");
    const closed = await loadWorkspace("closed");
    consumerStore = droneengage.store;

    const known = new Map<string, KnownWorkspaceIndex>();
    for (const [name, runtime] of [
      ["betaflight", betaflight],
      ["droneengage", droneengage],
      ["other", other],
      ["closed", closed],
    ] as const) {
      known.set(realpathSync(runtime.ws.plansDir), {
        name,
        index: () => runtime.store.idx,
        reload: () => runtime.store.enqueue(() => runtime.store.reindex()),
      });
    }
    consumerLinks = await LinkedWorkspaces.load(droneengage.ws, home, known);
    droneengage.links = consumerLinks;

    mkdirSync(join(droneengageRoot, ".teamengage", "results"), { recursive: true });
    mkdirSync(join(droneengageRoot, ".teamengage", "builds"), { recursive: true });
    const proof = "verify Contract and run on revision 2";
    writeFileSync(
      join(droneengageRoot, ".teamengage", "results", "betaflight-adapter.jsonl"),
      JSON.stringify(resultRecord(proof)) + "\n",
    );
    writeFileSync(
      join(droneengageRoot, ".teamengage", "builds", "betaflight-adapter.jsonl"),
      JSON.stringify(buildRecord) + "\n",
    );
    const observed = new ObservedStore({
      pack: workspacePack(droneengageRoot, "ops"),
      workspace: "droneengage",
      plansDir: droneengage.store.ws.plansDir,
      home,
      machine: "test",
    });
    observed.putEdge("installed_on", "artifact_hash", "bf_adapter", "hash-v2", "probe:test", {
      at: new Date().toISOString(),
      machine: "testbench",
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
    client = new Client({ name: "pilot", version: "0.0.1" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${daemon.url}/mcp?profile=full`), {
        requestInit: { headers: { authorization: `Bearer ${daemon.token}` } },
      }),
    );
    await call("hello", { agent: "pilot", workspace: "droneengage", role: "coder" });
    await call("focus", {
      workspace: "droneengage",
      apps: ["betaflight-adapter", "studio"],
      locked: true,
    });
    expect(consumerStore.idx.get("DE-0001")?.meta.depends_on).toEqual(["DE-0002"]);
    expect(consumerStore.idx.get("DE-0002")?.meta.depends_on).toEqual([]);
  }, 60000);

  afterAll(async () => {
    await client.close().catch(() => {});
    await daemon.close();
    rmSync(home, { recursive: true, force: true });
  });

  it("routes the linked name and reads the consumer specifications and the pinned producer contract", async () => {
    const before = live();
    const routed = await call("route", { app: "sitl" });
    expect(routed.error).toBe(false);
    expect(JSON.parse(routed.text)).toMatchObject({
      status: "resolved",
      ref: "betaflight:be-sitl",
      workspace: "betaflight",
      id: "be-sitl",
      via: "link",
    });

    const adapter = (await call("brief", { id: "droneengage:betaflight-adapter" })).text;
    const studio = (await call("brief", { id: "droneengage:studio" })).text;
    const foreign = (await call("brief", { id: "betaflight:be-sitl" })).text;

    expect(adapter).toContain(
      'app droneengage:betaflight-adapter "DroneEngage Betaflight adapter" — source workspace droneengage, revision 1',
    );
    expect(adapter).toContain("link sitl → betaflight:be-sitl — pinned to revision 1");
    expect(adapter).toContain("[betaflight:be-sitl] revision 1 — the pinned selection");
    expect(adapter).toContain(
      "latest visible revision 2 — newer than the pinned revision: review the impact; the pin, the local selection and every deployment are unchanged",
    );
    expect(studio).toContain('app droneengage:studio "DroneEngage Studio" — source workspace droneengage');

    expect(foreign).toContain(
      'app betaflight:be-sitl "Standalone Betaflight SITL" — source workspace betaflight, revision 2',
    );
    expect(foreign).toContain("foreign App: open read, information only");
    expect(foreign).toContain("## Contract [betaflight:be-sitl] (published)");
    expect(foreign).toContain("## Simulation diagnostics [betaflight:be-sitl] (published)");

    for (const token of ["MSP_SET_RAW_RC", "GLOBAL_POSITION_INT", "ATTITUDE"]) {
      expect(adapter).toContain(token);
      expect(foreign).toContain(token);
    }
    expect(adapter).toContain("Studio uses this adapter for stock hardware and for SITL");
    expect(foreign).toContain("The same message contract applies to stock hardware and to SITL");
    expect(adapter).toContain("Only stock firmware messages feed control and status");
    expect(adapter).toContain("The production adapter must not consume them as feedback");
    expect(studio).toContain("uses truth pose and fault controls only as test diagnostics");
    expect(foreign).toContain("MSP2_POSITION_ESTIMATE (0x3013) is a private diagnostic command");
    expect(foreign).toContain("It is not a stock firmware capability");
    expect(foreign).toContain("No production consumer may use truth, fault controls or 0x3013 as feedback");
    expect(foreign).toContain("> - MSP_SET_RAW_RC carries pilot input in ANGLE mode.");
    expect(foreign).not.toMatch(/^MSP_SET_RAW_RC/m);

    const found = (
      await call("search", {
        text: "MSP_SET_RAW_RC",
        workspaces: ["betaflight", "droneengage"],
      })
    ).text;
    expect(found).toMatch(/^app betaflight:be-sitl .*§ Contract/m);
    expect(found).toMatch(/^app droneengage:betaflight-adapter .*§ Integration specification/m);
    expect(live()).toEqual(before);
  });

  it("reports consumer impact for the second producer revision without moving pins or dependencies", async () => {
    const before = live();
    const beforeDependencies = dependencySnapshot();
    const beforeAdapter = readFileSync(adapterFile, "utf8");
    const beforeProducerTree = treeSnapshot(betaflightRoot);

    const impact = await call("brief", { id: "betaflight:be-sitl", more: "impact" });
    expect(impact.error).toBe(false);
    expect(impact.text).toContain("impact betaflight:be-sitl");
    expect(impact.text).toContain("from revision 1");
    expect(impact.text).toContain("to revision 2");
    expect(impact.text).toContain("changed field run — apps/be-sitl.app.md#frontmatter:run");
    expect(impact.text).toContain("changed section Contract — apps/be-sitl.app.md#Contract");
    expect(impact.text).toContain(
      "droneengage:betaflight-adapter — current exposure ruled out; upgrade impact ruled out",
    );
    expect(impact.text).toContain("pinned to revision 1");
    expect(impact.text).toContain("compatibility: adapter contract v1 covers stock hardware and SITL");
    expect(impact.text).toContain("virtual UART and hardware UART parity suite");
    expect(impact.text).toContain("verify Contract and run on revision 2");
    expect(impact.text).toContain("testbench runs build hash-v2 as bf_adapter");

    expect(readFileSync(adapterFile, "utf8")).toBe(beforeAdapter);
    expect(treeSnapshot(betaflightRoot)).toEqual(beforeProducerTree);
    expect(dependencySnapshot()).toEqual(beforeDependencies);
    expect(live()).toEqual(before);
  });

  it("refuses a foreign mutation and leaves local tasks, dependencies, files and focus unchanged", async () => {
    const before = live();
    const beforeDependencies = dependencySnapshot();
    const beforeProducerTree = treeSnapshot(betaflightRoot);
    const beforeAdapter = readFileSync(adapterFile, "utf8");

    const write = await call("note", {
      id: "BE-0002",
      text: "this foreign mutation must not land",
    });
    expect(write.error).toBe(true);
    expect(write.text).toContain("CONFLICT");
    expect(write.text).toContain("item BE-0002 routes to workspace 'betaflight'");
    expect(write.text).toContain("this session is bound to workspace 'droneengage'");

    expect(treeSnapshot(betaflightRoot)).toEqual(beforeProducerTree);
    expect(readFileSync(adapterFile, "utf8")).toBe(beforeAdapter);
    expect(dependencySnapshot()).toEqual(beforeDependencies);
    expect(live()).toEqual(before);
    expect(live().focus).toMatchObject({ workspace: "droneengage", locked: true });
  });

  it("keeps ambiguous, denied and unavailable reads explicit and content-free", async () => {
    const before = live();
    const ambiguous = await call("route", { app: "flight sim" });
    expect(ambiguous.error).toBe(false);
    expect(JSON.parse(ambiguous.text)).toEqual({
      status: "ambiguous",
      via: "global",
      choices: ["betaflight:be-sitl", "other:flight-sim"],
    });

    const denied = await call("brief", { id: "closed:firmware-internals" });
    expect(denied.error).toBe(true);
    expect(denied.text).toContain("FORBIDDEN");
    expect(denied.text).not.toContain("closed-training-key");
    expect(denied.text).not.toContain("closed simulator secret");

    const away = `${betaflightRoot}-away`;
    let moved = false;
    try {
      renameSync(betaflightRoot, away);
      moved = true;
      const unavailable = await call("brief", { id: "betaflight:be-sitl" });
      expect(unavailable.error).toBe(true);
      expect(unavailable.text).toContain("UNAVAILABLE");
      expect(unavailable.text).not.toContain("MSP_SET_RAW_RC");
      expect(unavailable.text).not.toContain("Simulation diagnostics");
    } finally {
      if (moved) renameSync(away, betaflightRoot);
    }
    await consumerLinks.refresh();
    expect(live()).toEqual(before);
  });
});

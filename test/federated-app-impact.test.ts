import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
import { ObservedStore } from "../src/core/observed/observed.js";
import { workspacePack } from "../src/core/ops/machine.js";

/**
 * TE-0867 / E6-10: the read-only impact report of a published contract
 * change. The fixture has two committed producer revisions, one pinned
 * consumer, one live consumer and two look-alikes that are not consumers.
 * Build, result and machine-install records let the report separate current
 * exposure from upgrade impact without moving a pin or a deployment.
 */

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

const ownerDoc = (version: number, endpoints: string, run = "./owner-run.sh") =>
  `---\nid: sim\ntitle: Simulator\nstatus: active\nkind: module\nversion: ${version}\n` +
  `repo: shared-repo\nrun: ${run}\n` +
  `publishes:\n  - to: [consumer]\n    fields: [title, version, run, repo]\n    sections: [Endpoints]\n` +
  `---\n\n## Endpoints\n${endpoints}\n\n## Private\nowner private note\n`;

const rangeDoc = (version: number, endpoints: string, run: string) =>
  `---\nid: range\ntitle: Range producer\nstatus: active\nkind: module\nversion: ${version}\n` +
  `repo: range-repo\nrun: ${run}\n` +
  `publishes:\n  - to: [consumer]\n    fields: [title, version, run, repo]\n    sections: [Endpoints]\n` +
  `---\n\n## Endpoints\n${endpoints}\n\n## Private\nrange private note\n`;

const bridgeDoc = (version: number, sha256: string) =>
  `---\nid: bridge\ntitle: Bridge\nstatus: active\nkind: module\naliases: [de_bridge]\n` +
  `links:\n` +
  `  - name: sitl\n` +
  `    target: owner:sim\n` +
  `    pin: {version: ${version}, sha256: "${sha256}"}\n` +
  `    purpose: pinned simulator contract\n` +
  `    compatibility: tested with contract 1\n` +
  `    endpoints: connect v1\n` +
  `    tests:\n` +
  `      - endpoints contract check\n` +
  `uses: [sitl]\n` +
  `---\n\n## Notes\nbridge notes\n`;

const liveUserDoc =
  `---\nid: liveuser\ntitle: Live user\nstatus: active\nkind: module\n` +
  `links:\n  - {name: sitl, target: owner:sim}\nuses: [sitl]\n---\n\nlive user\n`;

const blindUserDoc = (version: number, sha256: string) =>
  `---\nid: blinduser\ntitle: Blind user\nstatus: active\nkind: module\n` +
  `links:\n` +
  `  - name: sitl\n` +
  `    target: owner:sim\n` +
  `    pin: {version: ${version}, sha256: "${sha256}"}\n` +
  `uses: [sitl]\n` +
  `---\n\nblind user\n`;

const holderDoc =
  `---\nid: holder\ntitle: Holder\nstatus: active\nkind: module\n` +
  `links:\n  - {name: sitl, target: owner:sim}\n---\n\nholder\n`;

const standaloneDoc =
  `---\nid: standalone\ntitle: Standalone\nstatus: active\nkind: module\nrepo: shared-repo\n` +
  `---\n\nstandalone\n`;

const machineDoc =
  `---\nid: pi1\nstatus: active\napps:\n  - {name: de_bridge, role: test, path: /opt/bridge}\n` +
  `---\n\nmachine\n`;

const machine2Doc =
  `---\nid: pi2\nstatus: active\napps:\n  - {name: de_bridge, role: test, path: /opt/bridge}\n` +
  `---\n\nmachine\n`;

const fullProof = "verify endpoints and run on revision 2";

const resultRecord = (proof: string) => ({
  at: "2026-01-01T10:00:00Z",
  actor: { session: "a@test#1", machine: "test" },
  basis: { kind: "item", ref: "C-0001" },
  verdict: "works",
  machine: "pi1",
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

describe("federated App impact report (TE-0867)", () => {
  let home: string;
  let daemon: DaemonHandle;
  let ctx: DaemonCtx;
  let client: Client;
  let v1Sha = "";
  let ownerRoot = "";
  let consumerRoot = "";
  let bridgeFile = "";
  let machineFile = "";
  let resultsFile = "";

  const call = async (name: string, args: Record<string, unknown>) => {
    const r = (await client.callTool({ name, arguments: args })) as {
      isError?: boolean;
      content: { text?: string }[];
    };
    return { error: r.isError === true, text: r.content.map((c) => c.text ?? "").join("") };
  };

  const impact = async () => call("brief", { id: "owner:sim", more: "impact" });

  const writeResultProof = (proof: string) => {
    writeFileSync(resultsFile, JSON.stringify(resultRecord(proof)) + "\n");
  };

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "te-fed-impact-"));
    ctx = {
      home,
      machine: "test",
      workspaces: new Map(),
      sessions: new SessionRegistry("test"),
      bus: new EventBus(),
    };
    const add = async (
      name: string,
      prefix: string,
      apps: Record<string, string>,
      useGit = false,
    ) => {
      const root = join(home, name);
      mkdirSync(join(root, ".teamengage", "claims"), { recursive: true });
      mkdirSync(join(root, "apps"), { recursive: true });
      writeFileSync(
        join(root, ".teamengage", "workspace.yaml"),
        `name: ${name}\nprefix: ${prefix}\nmode: overlay\ncommit: false\npacks: [teamengage, ops, apps]\n`,
      );
      for (const [id, text] of Object.entries(apps)) {
        writeFileSync(join(root, "apps", `${id}.app.md`), text);
      }
      if (useGit) gitIn(root, ["init", "-q", "-b", "main"]);
      const store = new PlansStore(resolveWorkspace(root, { home }), "test");
      await store.init();
      ctx.workspaces.set(name, { ws: store.ws, store });
      return { root, store };
    };

    const v1 = ownerDoc(1, "connect v1");
    const owner = await add("owner", "O", { sim: v1 }, true);
    ownerRoot = owner.root;
    commitAll(owner.root, "sim revision 1");
    v1Sha = sha256Of(v1);
    writeFileSync(join(owner.root, "apps", "sim.app.md"), ownerDoc(2, "connect v2", "./owner-run-v2.sh"));
    await owner.store.reindex();
    commitAll(owner.root, "sim revision 2");

    const consumer = await add("consumer", "C", {
      bridge: bridgeDoc(1, v1Sha),
      liveuser: liveUserDoc,
      blinduser: blindUserDoc(1, v1Sha),
      holder: holderDoc,
      standalone: standaloneDoc,
    });
    consumerRoot = consumer.root;
    bridgeFile = join(consumer.root, "apps", "bridge.app.md");
    machineFile = join(consumer.root, "machines", "pi1.machine.md");
    mkdirSync(join(consumer.root, "machines"), { recursive: true });
    writeFileSync(machineFile, machineDoc);
    mkdirSync(join(consumer.root, ".teamengage", "results"), { recursive: true });
    mkdirSync(join(consumer.root, ".teamengage", "builds"), { recursive: true });
    resultsFile = join(consumer.root, ".teamengage", "results", "bridge.jsonl");
    writeResultProof(fullProof);
    writeFileSync(
      join(consumer.root, ".teamengage", "builds", "bridge.jsonl"),
      JSON.stringify(buildRecord) + "\n",
    );
    await consumer.store.reindex();

    const observed = new ObservedStore({
      pack: workspacePack(consumer.root, "ops"),
      workspace: "consumer",
      plansDir: consumer.store.ws.plansDir,
      home,
      machine: "test",
    });
    observed.putEdge("installed_on", "artifact_hash", "de_bridge", "hash-v2", "probe:test", {
      at: new Date().toISOString(),
      machine: "pi1",
    });

    daemon = await startDaemon({
      home,
      register: (server) =>
        registerMcpRoutes(server, {
          ctx,
          tools: (s, binding, c) => {
            registerReadTools(s, binding, c);
          },
        }),
    });
    client = new Client({ name: "impact-reader", version: "0.0.1" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${daemon.url}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${daemon.token}` } },
      }),
    );
    await call("hello", { agent: "impact-reader", workspace: "consumer", role: "coder" });
  }, 60000);

  afterAll(async () => {
    await client.close().catch(() => {});
    await daemon.close();
    rmSync(home, { recursive: true, force: true });
  });

  it("compares the two source revisions and joins consumers, evidence and deployments", async () => {
    const beforeBridge = readFileSync(bridgeFile, "utf8");
    const beforeMachine = readFileSync(machineFile, "utf8");
    const r = await impact();
    expect(r.error).toBe(false);
    expect(r.text).toContain("impact owner:sim");
    expect(r.text).toContain("from revision 1");
    expect(r.text).toContain("to revision 2");
    expect(r.text).toContain("changed field version — apps/sim.app.md#frontmatter:version");
    expect(r.text).toContain("changed field run — apps/sim.app.md#frontmatter:run");
    expect(r.text).toContain("changed section Endpoints — apps/sim.app.md#Endpoints");

    // the pinned consumer is not exposed now; its upgrade is ruled out only
    // because proof names every changed surface at revision 2 and covers the
    // counted deployment
    expect(r.text).toContain("consumer:bridge — current exposure ruled out; upgrade impact ruled out");
    expect(r.text).toContain("pinned to revision 1");
    expect(r.text).toContain("compatibility: tested with contract 1");
    expect(r.text).toContain("apps/bridge.app.md#frontmatter:links.sitl.compatibility");
    expect(r.text).toContain("claims endpoints: connect v1");
    expect(r.text).toContain("apps/bridge.app.md#frontmatter:links.sitl.endpoints");
    expect(r.text).toContain("tests: [\"endpoints contract check\"]");
    expect(r.text).toContain("apps/bridge.app.md#frontmatter:links.sitl.tests");
    expect(r.text).toContain(`result works on pi1 — build hash-v2 — proof ${fullProof}`);
    expect(r.text).toContain("results/bridge.jsonl:1");
    expect(r.text).toContain("pi1 runs build hash-v2 as de_bridge");
    expect(r.text).toContain("machines/pi1.machine.md#frontmatter:apps");
    expect(r.text).toContain("builds/bridge.jsonl:1");

    // the live consumer is already exposed; that is current exposure, not an
    // upgrade of a pinned selection
    expect(r.text).toContain("consumer:liveuser — current exposure confirmed; upgrade impact ruled out");
    expect(r.text).toContain("consumer:blinduser — current exposure ruled out; upgrade impact unverified");
    expect(r.text).toContain("overall: confirmed");

    // the read moves nothing — no pin and no deployment record changed
    expect(readFileSync(bridgeFile, "utf8")).toBe(beforeBridge);
    expect(readFileSync(machineFile, "utf8")).toBe(beforeMachine);
    expect(r.text).not.toContain("owner private note");
  });

  it("rules out look-alike consumers instead of confirming them", async () => {
    const r = await impact();
    expect(r.error).toBe(false);
    expect(r.text).toContain("consumer:holder — current exposure ruled out; upgrade impact ruled out");
    expect(r.text).toContain("a link declaration names owner:sim, but no uses edge selects it");
    expect(r.text).toContain("consumer:standalone — current exposure ruled out; upgrade impact ruled out");
    expect(r.text).toContain("a shared repo is not a uses edge");
    expect(r.text).not.toContain("consumer:holder — current exposure confirmed");
    expect(r.text).not.toContain("consumer:standalone — current exposure confirmed");
  });

  it("missing surface-specific proof confirms a declared surface hit and leaves a blind pin unverified", async () => {
    writeResultProof("generic smoke test");
    const r = await impact();
    expect(r.error).toBe(false);
    expect(r.text).toContain("consumer:bridge — current exposure ruled out; upgrade impact confirmed");
    expect(r.text).toContain("the consumer declares the changed surface and no passing proof covers revision 2");
    expect(r.text).toContain("consumer:blinduser — current exposure ruled out; upgrade impact unverified");
    expect(r.text).toContain("no result proof names both the changed surface and revision 2");
    expect(r.text).not.toContain("result works on pi1 — build hash-v2 — proof generic smoke test");
    writeResultProof(fullProof);
  });

  it("a proof that names only the version field never counts as surface proof", async () => {
    // `version` is revision metadata, not interface surface: this proof names
    // the target revision and the version field, but no changed surface —
    // if version counted as a surface, the pin would wrongly read ruled out
    writeResultProof("smoke test on version 2");
    const r = await impact();
    expect(r.error).toBe(false);
    expect(r.text).toContain("consumer:bridge — current exposure ruled out; upgrade impact confirmed");
    expect(r.text).toContain("consumer:blinduser — current exposure ruled out; upgrade impact unverified");
    expect(r.text).not.toContain("upgrade impact ruled out — the pin selects an older revision");
    writeResultProof(fullProof);
  });

  it("partial proof does not rule out an upgrade across two changed surfaces", async () => {
    writeResultProof("verify endpoints on revision 2");
    const partial = await impact();
    expect(partial.error).toBe(false);
    expect(partial.text).toContain("consumer:bridge — current exposure ruled out; upgrade impact unverified");
    expect(partial.text).toContain("missing proof for run");
    expect(partial.text).not.toContain("consumer:bridge — current exposure ruled out; upgrade impact ruled out");

    writeResultProof(fullProof);
    const complete = await impact();
    expect(complete.error).toBe(false);
    expect(complete.text).toContain("consumer:bridge — current exposure ruled out; upgrade impact ruled out");
  });

  it("a pin older than the compared range must prove every intermediate change", async () => {
    const rangeFile = join(ownerRoot, "apps", "range.app.md");
    const rangeV1 = rangeDoc(1, "range connect v1", "./range-run-v1.sh");
    writeFileSync(rangeFile, rangeV1);
    commitAll(ownerRoot, "range revision 1");
    writeFileSync(rangeFile, rangeDoc(2, "range connect v1", "./range-run-v2.sh"));
    commitAll(ownerRoot, "range revision 2 changes run");
    writeFileSync(rangeFile, rangeDoc(3, "range connect v3", "./range-run-v2.sh"));
    commitAll(ownerRoot, "range revision 3 changes endpoints");
    await ctx.workspaces.get("owner")!.store.reindex();

    writeFileSync(
      join(consumerRoot, "apps", "rangeuser.app.md"),
      `---\nid: rangeuser\ntitle: Range user\nstatus: active\nkind: module\n` +
        `links:\n` +
        `  - name: range\n` +
        `    target: owner:range\n` +
        `    pin: {version: 1, sha256: "${sha256Of(rangeV1)}"}\n` +
        `uses: [range]\n` +
        `---\n\nrange user\n`,
    );
    await ctx.workspaces.get("consumer")!.store.reindex();
    const rangeResultsFile = join(consumerRoot, ".teamengage", "results", "rangeuser.jsonl");
    writeFileSync(
      rangeResultsFile,
      JSON.stringify(resultRecord("verify endpoints on revision 3")) + "\n",
    );

    const partial = await call("brief", { id: "owner:range", more: "impact" });
    expect(partial.error).toBe(false);
    expect(partial.text).toContain("from revision 2");
    expect(partial.text).toContain("to revision 3");
    expect(partial.text).toContain("consumer:rangeuser — current exposure ruled out; upgrade impact unverified");
    expect(partial.text).toContain("missing proof for run");
    expect(partial.text).toContain("proof must cover run, Endpoints");
    expect(partial.text).toContain("proof coverage limit: a surface counts when its name is a whole word");
    expect(partial.text).not.toContain("consumer:rangeuser — current exposure ruled out; upgrade impact ruled out");

    writeFileSync(
      rangeResultsFile,
      JSON.stringify(resultRecord("verify endpoints and run on revision 3")) + "\n",
    );
    const complete = await call("brief", { id: "owner:range", more: "impact" });
    expect(complete.error).toBe(false);
    expect(complete.text).toContain("consumer:rangeuser — current exposure ruled out; upgrade impact ruled out");
  });

  it("a machine with no sighting does not borrow another machine's build", async () => {
    const pi2File = join(consumerRoot, "machines", "pi2.machine.md");
    writeFileSync(pi2File, machine2Doc);
    try {
      const r = await impact();
      expect(r.error).toBe(false);
      expect(r.text).toContain("pi2 installs de_bridge, but no artifact hash is observed");
      expect(r.text).toContain("the deployment is not counted");
      expect(r.text).not.toContain("pi2 runs build hash-v2");
    } finally {
      rmSync(pi2File, { force: true });
    }
  });

  it("unreadable machine evidence makes upgrade impact and the report unverified", async () => {
    const before = readFileSync(machineFile, "utf8");
    const liveUserFile = join(consumerRoot, "apps", "liveuser.app.md");
    const blindUserFile = join(consumerRoot, "apps", "blinduser.app.md");
    const beforeLiveUser = readFileSync(liveUserFile, "utf8");
    const beforeBlindUser = readFileSync(blindUserFile, "utf8");
    writeFileSync(machineFile, "---\nid: pi1\nstatus: active\napps:\n  - {name: de_bridge\n---\n");
    writeFileSync(
      liveUserFile,
      "---\nid: liveuser\ntitle: Live user\nstatus: active\nkind: module\n---\n\nlive user\n",
    );
    writeFileSync(
      blindUserFile,
      "---\nid: blinduser\ntitle: Blind user\nstatus: active\nkind: module\n---\n\nblind user\n",
    );
    await ctx.workspaces.get("consumer")!.store.reindex();
    try {
      const r = await impact();
      expect(r.error).toBe(false);
      expect(r.text).toContain("machine record machines/pi1.machine.md cannot be read");
      expect(r.text).toContain("consumer:bridge — current exposure ruled out; upgrade impact unverified");
      expect(r.text).toContain("overall: unverified");
    } finally {
      writeFileSync(machineFile, before);
      writeFileSync(liveUserFile, beforeLiveUser);
      writeFileSync(blindUserFile, beforeBlindUser);
      await ctx.workspaces.get("consumer")!.store.reindex();
    }
  });

  it("unreadable build evidence makes upgrade impact unverified", async () => {
    const buildFile = join(consumerRoot, ".teamengage", "builds", "bridge.jsonl");
    const before = readFileSync(buildFile, "utf8");
    writeFileSync(buildFile, "not json\n");
    try {
      const r = await impact();
      expect(r.error).toBe(false);
      expect(r.text).toContain("build record builds/bridge.jsonl:1 does not parse");
      expect(r.text).toContain("consumer:bridge — current exposure ruled out; upgrade impact unverified");
    } finally {
      writeFileSync(buildFile, before);
    }
  });

  it("unreadable result evidence makes upgrade impact unverified", async () => {
    const before = readFileSync(resultsFile, "utf8");
    writeFileSync(resultsFile, "not json\n");
    try {
      const r = await impact();
      expect(r.error).toBe(false);
      expect(r.text).toContain("result records in results/bridge.jsonl do not parse");
      expect(r.text).toContain("consumer:bridge — current exposure ruled out; upgrade impact unverified");
    } finally {
      writeFileSync(resultsFile, before);
    }
  });

  it("an unavailable pinned revision is a gap and never falls back to the latest revision", async () => {
    writeFileSync(bridgeFile, bridgeDoc(1, "f".repeat(64)));
    await ctx.workspaces.get("consumer")!.store.reindex();
    const r = await impact();
    expect(r.error).toBe(false);
    expect(r.text).toContain("consumer:bridge — current exposure unverified; upgrade impact unverified");
    expect(r.text).toContain("the pinned revision 1");
    expect(r.text).toContain("the latest revision is never a substitute");
    writeFileSync(bridgeFile, bridgeDoc(1, v1Sha));
    await ctx.workspaces.get("consumer")!.store.reindex();
  });

  it("explicit revision selectors name the compared ends, and a reversed pair is a gap", async () => {
    const selected = await call("brief", { id: "owner:sim", more: "impact:1:2" });
    expect(selected.error).toBe(false);
    expect(selected.text).toContain("from revision 1");
    expect(selected.text).toContain("to revision 2");
    expect(selected.text).toContain("changed section Endpoints");

    const byHash = await call("brief", { id: "owner:sim", more: `impact:${v1Sha.slice(0, 12)}:2` });
    expect(byHash.error).toBe(false);
    expect(byHash.text).toContain("from revision 1");

    const reversed = await call("brief", { id: "owner:sim", more: "impact:2:1" });
    expect(reversed.error).toBe(false);
    expect(reversed.text).toContain("the from revision is not older than the to revision");
    expect(reversed.text).toContain("overall: unverified");

    const malformed = await call("brief", { id: "owner:sim", more: "impact:1" });
    expect(malformed.error).toBe(true);
    expect(malformed.text).toContain("more=impact:<from>:<to>");
  });

  it("a foreign consumer is named, but its private evidence stays an explicit gap", async () => {
    const otherRoot = join(home, "other");
    mkdirSync(join(otherRoot, ".teamengage", "claims"), { recursive: true });
    mkdirSync(join(otherRoot, "apps"), { recursive: true });
    writeFileSync(
      join(otherRoot, ".teamengage", "workspace.yaml"),
      "name: other\nprefix: T\nmode: overlay\ncommit: false\npacks: [teamengage, apps]\n",
    );
    writeFileSync(
      join(otherRoot, "apps", "tool.app.md"),
      "---\nid: tool\ntitle: Tool\nstatus: active\nkind: module\nuses: [owner:sim]\n---\n\ntool\n",
    );
    const store = new PlansStore(resolveWorkspace(otherRoot, { home }), "test");
    await store.init();
    ctx.workspaces.set("other", { ws: store.ws, store });

    const r = await impact();
    expect(r.error).toBe(false);
    expect(r.text).toContain("other:tool — current exposure unverified; upgrade impact unverified");
    expect(r.text).toContain("consumer workspace evidence is not authorized for this read");
    expect(r.text).toContain("not authorized for this read");
  });

  it("a current grant that omits version prints revision provenance without the version numbers", async () => {
    // the redaction is the private-workspace grant gate — in an open
    // workspace the version reads like every other stored field (TE-0875),
    // so this probe closes the producer workspace for its duration
    const yamlFile = join(ownerRoot, ".teamengage", "workspace.yaml");
    const yamlBefore = readFileSync(yamlFile, "utf8");
    writeFileSync(yamlFile, `${yamlBefore}private: true\n`);
    try {
      const noVersionGrant =
        `---\nid: sim\ntitle: Simulator\nstatus: active\nkind: module\nversion: 3\n` +
        `repo: shared-repo\nrun: ./owner-run.sh\n` +
        `publishes:\n  - to: [consumer]\n    fields: [title, run, repo]\n    sections: [Endpoints]\n` +
        `---\n\n## Endpoints\nconnect v3\n`;
      writeFileSync(join(ownerRoot, "apps", "sim.app.md"), noVersionGrant);
      await ctx.workspaces.get("owner")!.store.reindex();
      commitAll(ownerRoot, "publish without the version field");

      const r = await impact();
      expect(r.error).toBe(false);
      expect(r.text).toMatch(/from revision sha256 [0-9a-f]{12}/);
      expect(r.text).toMatch(/to revision sha256 [0-9a-f]{12}/);
      expect(r.text).not.toMatch(/from revision 2 \(/);
      expect(r.text).not.toMatch(/to revision 3 \(/);
    } finally {
      writeFileSync(yamlFile, yamlBefore);
    }
  });
});

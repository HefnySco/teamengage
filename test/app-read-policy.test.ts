import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace, type LoadedWorkspace } from "../src/core/config/config.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { WorkspaceOps } from "../src/daemon/api/ops.js";
import { EventBus } from "../src/daemon/api/events.js";
import type { DaemonCtx, WorkspaceRuntime } from "../src/daemon/server/context.js";
import type { AgentBinding } from "../src/mcp/server/mcp.js";
import { snapshotWriteContext } from "../src/mcp/server/mcp.js";
import { appReadAccess, isToolResult, opsFor } from "../src/mcp/tools/read.js";
import { AppAccess, appNode, type AppReadRequestContext } from "../src/daemon/links/app-access.js";
import { appLinkOverlays, composeAppLink } from "../src/daemon/links/app-overlay.js";
import { resolveLinkRevisionInput } from "../src/daemon/links/app-revisions.js";
import { createHash } from "node:crypto";
import { validate } from "../src/core/validate/validate.js";

/**
 * TE-0862 / E6-06: qualified App reads are policy-checked projections.
 * They use a read-only request context; the session binding, focus, role,
 * claim and next write stay with the active write workspace.
 */

let home: string;

interface Fixture {
  name: string;
  root: string;
  ws: LoadedWorkspace;
  store: PlansStore;
  runtime: WorkspaceRuntime;
}

const fixtures = new Map<string, Fixture>();

function item(id: string): string {
  return `---\nid: ${id}\ntype: task\ntitle: ${id}\nstatus: ready\nversion: 1\n---\n\n## Summary\n${id}\n`;
}

function publishedContractDoc(grants = true): string {
  const publication = grants
    ? `publishes:\n  - to: [other]\n    fields: [run]\n    sections: [Notes]\n  - to: [CONSUMER]\n    fields: [title, VERSION, design_files]\n    sections: [purpose, endpoints]\n`
    : "";
  return (
    `---\nid: contract\ntitle: Contract owner\nstatus: active\nkind: module\n` +
    `repo: contract-repo\nversion: 7\ndesign_files: [openapi.yaml]\n` +
    `run: secret-run-command\ncwd: /secret/contract\n${publication}` +
    `---\n\n## Purpose\n\nPublic purpose text.\n\n## Endpoints\n\nPublic endpoint list.\n\n## Notes\n\nprivate producer note\n`
  );
}

function unpublishedAppDoc(): string {
  return (
    `---\nid: private-app\ntitle: Private app\nstatus: active\nkind: module\n` +
    `repo: private-repo\nrun: secret-private-run\ncwd: /secret/private\n` +
    `---\n\n## Notes\n\nprivate hidden detail\n`
  );
}

async function makeWorkspace(
  name: string,
  prefix: string,
  packs: string,
  files: Record<string, string>,
  extraYaml = "",
): Promise<Fixture> {
  const root = join(home, name);
  const plans = join(root, ".teamengage");
  mkdirSync(join(plans, "claims"), { recursive: true });
  mkdirSync(join(plans, "decisions"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    `name: ${name}\nprefix: ${prefix}\nmode: overlay\ncommit: false\npacks: [${packs}]\n${extraYaml}`,
  );
  for (const [file, text] of Object.entries(files)) {
    const abs = join(root, file);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, text);
  }
  execFileSync("git", ["init", "-b", "main"], { cwd: root });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: root });
  execFileSync("git", ["config", "user.name", "t"], { cwd: root });
  execFileSync("git", ["add", "-A"], { cwd: root });
  execFileSync("git", ["commit", "-m", "init"], { cwd: root });
  const ws = resolveWorkspace(root, { home });
  const store = new PlansStore(ws, "test");
  await store.init();
  const fixture: Fixture = { name, root, ws, store, runtime: { ws, store } };
  fixtures.set(name, fixture);
  return fixture;
}

function access(): AppAccess {
  return new AppAccess(
    [...fixtures.values()].map((f) => ({ workspace: f.name, index: () => f.store.idx })),
  );
}

const request: AppReadRequestContext = {
  consumerWorkspace: "consumer",
  writeWorkspace: "consumer",
  sessionId: "coder@test#0001",
  role: "coder",
  focus: { workspace: "owner", apps: ["contract"], locked: true },
};

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-app-access-"));
  await makeWorkspace(
    "consumer",
    "C",
    "teamengage, apps",
    {
      ".teamengage/items/C/C-0001.md": item("C-0001"),
      "apps/local.app.md":
        `---\nid: local\ntitle: Local app\nstatus: active\nkind: module\nrepo: local-repo\n` +
        `---\n\n## Notes\nlocal\n`,
    },
    `links:\n  owner: ${join(home, "owner")}\nmemory_from: [owner]\n`,
  );
  await makeWorkspace(
    "owner",
    "O",
    "teamengage, apps",
    {
      ".teamengage/items/O/O-0001.md": item("O-0001"),
      "apps/contract.app.md": publishedContractDoc(),
      "apps/private.app.md": unpublishedAppDoc(),
    },
    "private: true\n",
  );
  await makeWorkspace("open", "P", "teamengage, apps", {
    "apps/open-app.app.md":
      `---\nid: open-app\ntitle: Open app\nstatus: active\nkind: module\n` +
      `repo: open-repo\nversion: 2\nrun: open-run-command\ncwd: /open/cwd\n` +
      `links:\n  - {name: dep, target: owner:contract}\n` +
      `---\n\n## Purpose\n\nOpen purpose text.\n\n## Notes\n\nopen producer note\n`,
    "apps/marked-app.app.md":
      `---\nid: marked-app\ntitle: Marked app\nstatus: active\nkind: module\n` +
      `version: 3\nrun: marked-run-command\n` +
      `publishes:\n  - to: [consumer]\n    fields: [version]\n    sections: [Purpose]\n` +
      `---\n\n## Purpose\n\nMarked purpose text.\n\n## Notes\n\nmarked producer note\n`,
  });
  await makeWorkspace("other", "T", "teamengage, apps", {});
  await makeWorkspace("silent", "S", "teamengage", {
    "apps/ignored.app.md": unpublishedAppDoc(),
  });
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("the App read policy separates discovery, projection and denial (TE-0862)", () => {
  it("a visible name carries discovery data only", () => {
    const a = access();
    const found = a.discover("owner:private-app", request);
    expect(found.ok).toBe(true);
    if (!found.ok) return;
    expect(found.entry.qualified).toBe("owner:private-app");
    expect(found.entry.workspace).toBe("owner");
    expect(found.entry.id).toBe("private-app");
    const wire = JSON.stringify(found.entry);
    expect(wire).not.toContain("private-repo");
    expect(wire).not.toContain("secret-private-run");
    expect(wire).not.toContain("private hidden detail");
  });

  it("a permitted contract read returns only the granted fields and sections", () => {
    const read = access().read("OWNER:Contract", request);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.projection.qualified).toBe("owner:contract");
    expect(read.projection.fields).toEqual({
      title: "Contract owner",
      version: 7,
      design_files: ["openapi.yaml"],
    });
    expect(read.projection.sections).toEqual([
      { heading: "Purpose", body: "Public purpose text.\n" },
      { heading: "Endpoints", body: "Public endpoint list.\n" },
    ]);
    const wire = JSON.stringify(read.projection);
    expect(wire).toContain("Public purpose text");
    expect(wire).not.toContain("secret-run-command");
    expect(wire).not.toContain("/secret/contract");
    expect(wire).not.toContain("private producer note");
    expect(wire).not.toContain("publishes");
  });

  it("an exact section spelling does not project a different-cased shadow section", async () => {
    const owner = fixtures.get("owner")!;
    const file = join(owner.root, "apps", "contract.app.md");
    writeFileSync(
      file,
      publishedContractDoc().replace(
        "## Endpoints",
        "## PURPOSE\n\nprivate shadow text\n\n## Endpoints",
      ),
    );
    await owner.store.reindex();
    try {
      const read = access().read("owner:contract", request);
      expect(read.ok).toBe(true);
      if (!read.ok) return;
      expect(read.projection.sections.map((s) => s.heading)).toEqual(["Purpose", "Endpoints"]);
      expect(JSON.stringify(read.projection)).not.toContain("private shadow text");
    } finally {
      writeFileSync(file, publishedContractDoc());
      await owner.store.reindex();
    }
  });

  it("an absent or non-matching grant denies the read without private detail", () => {
    const a = access();
    for (const ref of ["owner:private-app", "other:missing", "silent:ignored", "owner:missing"]) {
      const read = a.read(ref, request);
      expect(read.ok).toBe(false);
      if (read.ok) continue;
      expect(["FORBIDDEN", "NOT_FOUND"]).toContain(read.code);
      const wire = JSON.stringify(read);
      expect(wire).not.toContain("secret-private-run");
      expect(wire).not.toContain("private hidden detail");
      expect(wire).not.toContain("private-repo");
    }
    expect(a.discover("owner:private-app", request).ok).toBe(true);
    expect(a.discover("silent:ignored", request).ok).toBe(false);
    expect(a.discover("owner:missing", request).ok).toBe(false);
  });

  it("counts and cached discovery replies stay at discovery granularity", () => {
    const a = access();
    const entries = a.entries(request);
    expect(entries.map((e) => e.qualified)).toEqual([
      "consumer:local",
      "open:marked-app",
      "open:open-app",
      "owner:contract",
      "owner:private-app",
    ]);
    expect(a.count(request)).toBe(5);
    const wire = JSON.stringify({ entries, count: a.count(request) });
    expect(wire).not.toContain("contract-repo");
    expect(wire).not.toContain("secret-run-command");
    expect(wire).not.toContain("private hidden detail");
  });

  it("revocation takes effect on the next read", async () => {
    const owner = fixtures.get("owner")!;
    const file = join(owner.root, "apps", "contract.app.md");
    const a = access();
    expect(a.read("owner:contract", request).ok).toBe(true);
    writeFileSync(file, publishedContractDoc(false));
    await owner.store.reindex();
    try {
      const revoked = a.read("owner:contract", request);
      expect(revoked.ok).toBe(false);
      if (!revoked.ok) expect(revoked.code).toBe("FORBIDDEN");
      expect(JSON.stringify(revoked)).not.toContain("Public purpose text");
    } finally {
      writeFileSync(file, publishedContractDoc());
      await owner.store.reindex();
    }
  });

  it("memory_from and links do not act as a publication grant", () => {
    const denied = access().read("owner:private-app", request);
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.code).toBe("FORBIDDEN");
  });

  it("a consumer workspace different from the active write workspace is refused", () => {
    const borrowed = access().read("owner:contract", { ...request, consumerWorkspace: "owner" });
    expect(borrowed.ok).toBe(false);
    if (!borrowed.ok) expect(borrowed.code).toBe("FORBIDDEN");
    expect(JSON.stringify(borrowed)).not.toContain("Public purpose text");
  });

  it("a malformed publication grant fails closed", async () => {
    const owner = fixtures.get("owner")!;
    const file = join(owner.root, "apps", "contract.app.md");
    writeFileSync(
      file,
      publishedContractDoc().replace("fields: [title, VERSION, design_files]", "fields: 7"),
    );
    await owner.store.reindex();
    try {
      const denied = access().read("owner:contract", request);
      expect(denied.ok).toBe(false);
      if (!denied.ok) expect(denied.code).toBe("FORBIDDEN");
    } finally {
      writeFileSync(file, publishedContractDoc());
      await owner.store.reindex();
    }
  });

  it("a wildcard grant reaches every project workspace", async () => {
    const owner = fixtures.get("owner")!;
    const file = join(owner.root, "apps", "contract.app.md");
    writeFileSync(file, publishedContractDoc().replace("to: [CONSUMER]", 'to: "*"'));
    await owner.store.reindex();
    try {
      const read = access().read("owner:contract", request);
      expect(read.ok).toBe(true);
      if (read.ok) expect(read.projection.fields.title).toBe("Contract owner");
    } finally {
      writeFileSync(file, publishedContractDoc());
      await owner.store.reindex();
    }
  });

  it("two grants that both reach the consumer add up; a third consumer's grant stays out", async () => {
    const owner = fixtures.get("owner")!;
    const file = join(owner.root, "apps", "contract.app.md");
    writeFileSync(
      file,
      publishedContractDoc().replace(
        "publishes:\n",
        'publishes:\n  - to: "*"\n    fields: [repo]\n    sections: []\n',
      ),
    );
    await owner.store.reindex();
    try {
      const read = access().read("owner:contract", request);
      expect(read.ok).toBe(true);
      if (!read.ok) return;
      expect(Object.keys(read.projection.fields).sort()).toEqual([
        "design_files",
        "repo",
        "title",
        "version",
      ]);
      expect(read.projection.sections.map((s) => s.heading)).toEqual(["Purpose", "Endpoints"]);
      expect(JSON.stringify(read.projection)).not.toContain("secret-run-command");
    } finally {
      writeFileSync(file, publishedContractDoc());
      await owner.store.reindex();
    }
  });

  it("an open workspace answers a foreign read with every stored part except links and publishes (TE-0875)", () => {
    const read = access().read("open:open-app", request);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.projection.workspaceOpen).toBe(true);
    expect(read.projection.fields).toEqual({
      id: "open-app",
      title: "Open app",
      status: "active",
      kind: "module",
      repo: "open-repo",
      version: 2,
      run: "open-run-command",
      cwd: "/open/cwd",
    });
    expect(read.projection.sections).toEqual([
      { heading: "Purpose", body: "Open purpose text.\n" },
      { heading: "Notes", body: "open producer note\n" },
    ]);
    const wire = JSON.stringify(read.projection);
    expect(wire).toContain("open producer note");
    expect(wire).not.toContain('"links"');
    expect(wire).not.toContain("publishes");
    expect(read.projection.published).toBeUndefined();
  });

  it("an open read marks the parts a publishes grant names for the reader (TE-0875)", () => {
    const read = access().read("open:marked-app", request);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.projection.workspaceOpen).toBe(true);
    // every stored part stays readable — the grant only marks stability
    expect(read.projection.fields.run).toBe("marked-run-command");
    expect(read.projection.sections.map((s) => s.heading)).toEqual(["Purpose", "Notes"]);
    expect(read.projection.published).toEqual({ fields: ["version"], sections: ["Purpose"] });
    expect(JSON.stringify(read.projection)).not.toContain("publishes:");
  });

  it("a private value that is not a boolean closes the workspace, and validate reports the value (TE-0875)", async () => {
    const bad = await makeWorkspace(
      "badprivate",
      "B",
      "teamengage, apps",
      { "apps/secret.app.md": unpublishedAppDoc() },
      "private: yes\n",
    );
    try {
      const read = access().read("badprivate:private-app", request);
      expect(read.ok).toBe(false);
      if (!read.ok) expect(read.code).toBe("FORBIDDEN");
      expect(JSON.stringify(read)).not.toContain("secret-private-run");

      const findings = validate(bad.store.idx);
      const flagged = findings.filter((f) => f.kind === "workspace_private");
      expect(flagged).toHaveLength(1);
      expect(flagged[0].message).toContain('"yes"');
      expect(flagged[0].message).toContain("not a boolean");
    } finally {
      fixtures.delete("badprivate");
    }
  });

  it("a private: false workspace stays open (TE-0875)", async () => {
    await makeWorkspace(
      "free",
      "F",
      "teamengage, apps",
      { "apps/plain.app.md": unpublishedAppDoc() },
      "private: false\n",
    );
    try {
      const read = access().read("free:private-app", request);
      expect(read.ok).toBe(true);
      if (read.ok) expect(read.projection.fields.run).toBe("secret-private-run");
    } finally {
      fixtures.delete("free");
    }
  });

  it("a private edit takes effect on the next read (TE-0875)", () => {
    const open = fixtures.get("open")!;
    const file = join(open.root, ".teamengage", "workspace.yaml");
    const before = readFileSync(file, "utf8");
    expect(access().read("open:open-app", request).ok).toBe(true);
    try {
      writeFileSync(file, `${before}private: true\n`);
      const closed = access().read("open:open-app", request);
      expect(closed.ok).toBe(false);
      if (!closed.ok) expect(closed.code).toBe("FORBIDDEN");
    } finally {
      writeFileSync(file, before);
    }
    expect(access().read("open:open-app", request).ok).toBe(true);
  });

  it("a private workspace stays closed when its workspace.yaml cannot be read or validated (TE-0875)", () => {
    const owner = fixtures.get("owner")!;
    const file = join(owner.root, ".teamengage", "workspace.yaml");
    const before = readFileSync(file, "utf8");
    // the probe: the ungranted read must stay forbidden and the granted read
    // must not widen — a broken file may carry private: true, so it fails
    // closed to the grant gate instead of opening every section
    const probe = () => {
      const ungranted = access().read("owner:private-app", request);
      expect(ungranted.ok).toBe(false);
      if (!ungranted.ok) expect(ungranted.code).toBe("FORBIDDEN");
      expect(JSON.stringify(ungranted)).not.toContain("private hidden detail");
      const granted = access().read("owner:contract", request);
      expect(granted.ok).toBe(true);
      if (granted.ok) {
        expect(granted.projection.workspaceOpen).toBeUndefined();
        const wire = JSON.stringify(granted.projection);
        expect(wire).toContain("Public purpose text");
        expect(wire).not.toContain("private producer note");
        expect(wire).not.toContain("secret-run-command");
      }
    };
    probe();
    try {
      writeFileSync(file, "name: [unclosed\n");
      probe();
    } finally {
      writeFileSync(file, before);
    }
    try {
      writeFileSync(file, `${before}memory_from: nope\n`);
      probe();
    } finally {
      writeFileSync(file, before);
    }
    probe();
  });

  it("a broken workspace.yaml closes an open workspace too, and a missing file stays open (TE-0875)", () => {
    const open = fixtures.get("open")!;
    const file = join(open.root, ".teamengage", "workspace.yaml");
    const before = readFileSync(file, "utf8");
    expect(access().read("open:open-app", request).ok).toBe(true);
    try {
      // the open default is a reading of a valid file, not a guess: a file
      // that exists but cannot be validated may carry private: true
      writeFileSync(file, `${before}memory_from: nope\n`);
      const denied = access().read("open:open-app", request);
      expect(denied.ok).toBe(false);
      if (!denied.ok) expect(denied.code).toBe("FORBIDDEN");
    } finally {
      writeFileSync(file, before);
    }
    expect(access().read("open:open-app", request).ok).toBe(true);
    try {
      // no file holds no private key — the open default applies
      rmSync(file);
      const read = access().read("open:open-app", request);
      expect(read.ok).toBe(true);
      if (read.ok) expect(read.projection.workspaceOpen).toBe(true);
    } finally {
      writeFileSync(file, before);
    }
    expect(access().read("open:open-app", request).ok).toBe(true);
  });

  it("an open workspace answers a pinned foreign read without a grant (TE-0875)", async () => {
    // the producer history: revision 1 committed at setup, then revision 2 —
    // the live document carries no publishes grant at all and the workspace
    // has no private key. Before TE-0875 the live read succeeded here while
    // the pinned link answered 'not published'.
    const v1 =
      `---\nid: tool\ntitle: Tool\nstatus: active\nkind: module\nversion: 1\n` +
      `run: pin-run-command\n---\n\n## Endpoints\npin endpoints v1\n\n## Private\npin owner note\n`;
    const pinOwner = await makeWorkspace("pinowner", "N", "teamengage, apps", {
      "apps/tool.app.md": v1,
    });
    const pinConsumer = await makeWorkspace(
      "pinconsumer",
      "J",
      "teamengage, apps",
      { "apps/adapter.app.md": `---\nid: adapter\ntitle: Adapter\nstatus: active\nkind: module\n---\n\n## Notes\nlocal\n` },
    );
    try {
      const v1Sha = createHash("sha256").update(v1).digest("hex");
      const v2 = v1.replace("version: 1", "version: 2").replace("pin endpoints v1", "pin endpoints v2");
      writeFileSync(join(pinOwner.root, "apps", "tool.app.md"), v2);
      await pinOwner.store.reindex();
      execFileSync("git", ["add", "-A"], { cwd: pinOwner.root });
      execFileSync("git", ["commit", "-m", "revision 2"], { cwd: pinOwner.root });
      writeFileSync(
        join(pinConsumer.root, "apps", "adapter.app.md"),
        `---\nid: adapter\ntitle: Adapter\nstatus: active\nkind: module\n` +
          `links:\n  - name: sitl\n    target: pinowner:tool\n    pin: {version: 1, sha256: "${v1Sha}"}\n` +
          `---\n\n## Notes\nlocal\n`,
      );
      await pinConsumer.store.reindex();

      const node = appNode(pinConsumer.store.idx, "adapter");
      if (!node) throw new Error("consumer app missing");
      const overlay = appLinkOverlays("pinconsumer:adapter", node.meta).find((o) => o.name === "sitl");
      if (!overlay?.pin) throw new Error("pinned link missing");
      const pinSources = [...fixtures.values()].map((f) => ({
        workspace: f.name,
        index: () => f.store.idx,
      }));
      const input = await resolveLinkRevisionInput({
        target: overlay.target,
        pin: overlay.pin,
        consumerWorkspace: "pinconsumer",
        sources: pinSources,
      });
      const pinAccess = new AppAccess(pinSources);
      const pinRequest: AppReadRequestContext = {
        consumerWorkspace: "pinconsumer",
        writeWorkspace: "pinconsumer",
      };
      const link = composeAppLink(overlay, (r) => pinAccess.read(r, pinRequest), input);
      if (link.producer.state !== "current") {
        throw new Error(`the pinned read must answer in an open workspace: ${JSON.stringify(link.producer)}`);
      }
      // every stored part of the pinned bytes except links and publishes
      expect(link.producer.version).toBe(1);
      const part = (name: string) => link.producer.state === "current"
        ? link.producer.parts.find((x) => x.name === name)?.value
        : undefined;
      expect(part("Endpoints")).toBe("pin endpoints v1\n");
      expect(part("Private")).toBe("pin owner note\n");
      expect(part("run")).toBe("pin-run-command");
      expect(part("publishes")).toBeUndefined();
      expect(JSON.stringify(link.producer.parts)).not.toContain('"publishes"');
      // the revision numbers are visible like every other stored field —
      // the same gate answers the pinned selection and the latest revision
      expect(link.revisions.selected).toMatchObject({ version: 1, sha256: v1Sha });
      expect(link.revisions.latest).toMatchObject({ version: 2 });
      expect(link.revisions.newer).toBe(true);
    } finally {
      fixtures.delete("pinowner");
      fixtures.delete("pinconsumer");
    }
  });

  it("an App whose id another document wins is still read as the App", async () => {
    // the skill loads after the App here, so a plain id lookup answers the skill
    const shadow = await makeWorkspace("shadow", "H", "apps, teamengage", {
      "apps/contract.app.md": publishedContractDoc(),
      "skills/contract/SKILL.md":
        `---\nname: contract\ndescription: shadow skill\npublishes:\n  - to: "*"\n` +
        `    fields: [description]\n    sections: [Steps]\n---\n\n## Steps\nshadow skill text\n`,
    });
    try {
      expect(shadow.store.idx.get("contract")!.path).toContain("SKILL.md");
      const read = access().read("shadow:contract", request);
      expect(read.ok).toBe(true);
      if (!read.ok) return;
      expect(read.projection.fields.title).toBe("Contract owner");
      expect(JSON.stringify(read.projection)).not.toContain("shadow skill");
    } finally {
      fixtures.delete("shadow");
    }
  });
});

describe("the read request context never moves write authority (TE-0862)", () => {
  it("exposes no owner write path and leaves every write route unchanged", async () => {
    const consumer = fixtures.get("consumer")!;
    const owner = fixtures.get("owner")!;
    writeFileSync(join(owner.root, "apps", "contract.app.md"), publishedContractDoc());
    await owner.store.reindex();
    const sessions = new SessionRegistry("test");
    const session = sessions.hello("writer", {
      role: "coder",
      workspace: "consumer",
      focus: { workspace: "consumer", apps: ["local"], locked: true },
    });
    const ctx: DaemonCtx = {
      home,
      machine: "test",
      workspaces: new Map([...fixtures.values()].map((f) => [f.name, f.runtime])),
      sessions,
      bus: new EventBus(),
    };
    const binding: AgentBinding = { session, wsr: consumer.runtime };
    const routeText = (r: ReturnType<typeof opsFor>) =>
      isToolResult(r) ? r.content.map((c) => c.text).join("\n") : `workspace:${r.wsr.ws.name}`;
    const writeRoutes = () => ({
      // claim, edit and submit route an owner item through the same picker;
      // propose is the focus-defaulted write; Ops names its workspace explicitly
      claim: routeText(opsFor(binding, ctx, undefined, "O-0001")),
      edit: routeText(opsFor(binding, ctx, undefined, "O-0001")),
      submit: routeText(opsFor(binding, ctx, undefined, "O-0001")),
      propose: routeText(opsFor(binding, ctx, undefined, undefined, true)),
      ops: routeText(opsFor(binding, ctx, "owner")),
      localWrite: routeText(opsFor(binding, ctx, undefined, "C-0001")),
    });
    const before = writeRoutes();
    expect(before.claim).toContain("ERROR CONFLICT");
    expect(before.edit).toContain("ERROR CONFLICT");
    expect(before.submit).toContain("ERROR CONFLICT");
    expect(before.ops).toContain("ERROR CONFLICT");
    expect(before.propose).toBe("workspace:consumer");
    expect(before.localWrite).toBe("workspace:consumer");

    const resolved = appReadAccess(binding, ctx);
    expect("content" in resolved).toBe(false);
    if ("content" in resolved) return;
    expect(Object.keys(resolved).sort()).toEqual(["access", "request"]);
    expect(resolved.access.read("owner:contract", resolved.request).ok).toBe(true);
    expect(writeRoutes()).toEqual(before);
  });

  it("success, refusal and simultaneous reads keep binding, role, locked focus, claim and local write state", async () => {
    const consumer = fixtures.get("consumer")!;
    const owner = fixtures.get("owner")!;
    writeFileSync(join(owner.root, "apps", "contract.app.md"), publishedContractDoc());
    await owner.store.reindex();

    const sessions = new SessionRegistry("test");
    const session = sessions.hello("coder", {
      role: "coder",
      workspace: "consumer",
      focus: { workspace: "owner", apps: ["contract"], locked: true },
    });
    const ctx: DaemonCtx = {
      home,
      machine: "test",
      workspaces: new Map([...fixtures.values()].map((f) => [f.name, f.runtime])),
      sessions,
      bus: new EventBus(),
    };
    const binding: AgentBinding = { session, wsr: consumer.runtime };
    const ops = new WorkspaceOps(consumer.runtime, sessions, undefined, home);
    await ops.claim("C-0001", session);
    const beforeClaim = { ...consumer.store.idx.get("C-0001")!.claim! };
    const before = snapshotWriteContext(binding, ctx);
    expect(before).toMatchObject({
      boundWorkspace: "consumer",
      operationWorkspace: "consumer",
      focusDefaultWorkspace: "owner",
      sessionWorkspace: "consumer",
      role: "coder",
    });

    const resolved = appReadAccess(binding, ctx);
    expect("content" in resolved).toBe(false);
    if ("content" in resolved) return;
    const simultaneous = [
      resolved.access.read("owner:contract", resolved.request),
      resolved.access.read("owner:private-app", resolved.request),
      resolved.access.read("owner:missing", resolved.request),
    ];
    expect(simultaneous[0].ok).toBe(true);
    expect(simultaneous[1].ok).toBe(false);
    expect(simultaneous[2].ok).toBe(false);

    expect(snapshotWriteContext(binding, ctx)).toEqual(before);
    expect(binding.wsr).toBe(consumer.runtime);
    expect({ ...consumer.store.idx.get("C-0001")!.claim! }).toEqual(beforeClaim);
    expect(session.role).toBe("coder");
    expect(session.focus).toMatchObject({ workspace: "owner", apps: ["contract"], locked: true });
  });
});

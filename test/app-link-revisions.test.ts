import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { AppAccess, appNode, type AppReadRequestContext } from "../src/daemon/links/app-access.js";
import { appLinkOverlays, composeAppLink, type ComposedAppLink } from "../src/daemon/links/app-overlay.js";
import {
  resolveLinkRevisionInput,
  scanAppRevisions,
  type RevisionScan,
} from "../src/daemon/links/app-revisions.js";
import type { AppDirectorySource } from "../src/daemon/links/app-directory.js";
import { validate } from "../src/core/validate/validate.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startDaemon, type DaemonHandle } from "../src/daemon/server/server.js";
import type { DaemonCtx } from "../src/daemon/server/context.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { EventBus } from "../src/daemon/api/events.js";
import { registerMcpRoutes } from "../src/mcp/server/mcp.js";
import { registerReadTools } from "../src/mcp/tools/read.js";

/**
 * TE-0865 / E6-08: live and pinned contract revisions on App links. A live
 * link follows the latest published revision; a pinned link resolves the
 * exact pinned bytes from the producer's own git history, filtered through
 * the producer's CURRENT publication grant. An unknown, removed or
 * inaccessible revision is an explicit gap — the latest revision is never
 * substituted. A contract revision (version + content sha256 of the App
 * document) is a different identity from a release (a build artifact hash)
 * and from an unversioned source.
 */

let home: string;
let consumer: PlansStore;
let owner: PlansStore;
const ownerRoot = () => join(home, "owner");
const ownerFile = () => join(ownerRoot(), "apps", "sim.app.md");
const consumerFile = () => join(home, "consumer", "apps", "adapter.app.md");

const sha256Of = (text: string): string => createHash("sha256").update(text).digest("hex");

const ownerDoc = (version: number | undefined, endpoints: string, extra = "") =>
  `---\nid: sim\ntitle: Simulator\nstatus: active\nkind: module\n` +
  (version === undefined ? "" : `version: ${version}\n`) +
  `run: ./owner-run.sh\n${extra}` +
  `publishes:\n  - to: [consumer]\n    fields: [title, version, run]\n    sections: [Endpoints]\n` +
  `---\n\n## Endpoints\n${endpoints}\n\n## Private\nowner private note\n`;

const consumerDoc = (links: string) =>
  `---\nid: adapter\ntitle: Adapter\nstatus: active\nkind: module\n` +
  `links:\n${links}---\n\n## Notes\nlocal text\n`;

const LIVE_LINK =
  `  - name: sitl\n    target: OWNER:Sim\n    purpose: live link\n    deployment: {port: 9002}\n`;
const pinnedLink = (version: number, sha256: string, name = "sitl-pinned") =>
  `  - name: ${name}\n    target: OWNER:Sim\n    pin: {version: ${version}, sha256: "${sha256}"}\n` +
  `    purpose: pinned link\n    deployment: {port: 9003}\n    compatibility: tested with contract 1\n`;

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

async function workspace(name: string, prefix: string, file: string, text: string, useGit = false, extraYaml = "") {
  const root = join(home, name);
  mkdirSync(join(root, ".teamengage", "claims"), { recursive: true });
  mkdirSync(join(root, "apps"), { recursive: true });
  writeFileSync(
    join(root, ".teamengage", "workspace.yaml"),
    `name: ${name}\nprefix: ${prefix}\nmode: overlay\ncommit: false\npacks: [teamengage, apps]\n${extraYaml}`,
  );
  writeFileSync(join(root, file), text);
  if (useGit) gitIn(root, ["init", "-q", "-b", "main"]);
  const store = new PlansStore(resolveWorkspace(root, { home }), "test");
  await store.init();
  return store;
}

const request: AppReadRequestContext = {
  consumerWorkspace: "consumer",
  writeWorkspace: "consumer",
};
const sources = (): AppDirectorySource[] => [
  { workspace: "consumer", index: () => consumer.idx },
  { workspace: "owner", index: () => owner.idx },
];
const reader = () => {
  const access = new AppAccess(sources());
  return (ref: string) => access.read(ref, request);
};

/** Compose one named link exactly the way the brief tool does — pin-aware. */
async function composeLink(name: string): Promise<ComposedAppLink> {
  const node = appNode(consumer.idx, "adapter");
  if (!node) throw new Error("consumer app missing");
  const overlay = appLinkOverlays("consumer:adapter", node.meta).find((o) => o.name === name);
  if (!overlay) throw new Error(`link ${name} missing`);
  const input = await resolveLinkRevisionInput({
    target: overlay.target,
    ...(overlay.pin !== undefined ? { pin: overlay.pin } : {}),
    consumerWorkspace: "consumer",
    sources: sources(),
  });
  return composeAppLink(overlay, reader(), input);
}

/** Run one scan while one git subcommand fails, then scan again with git healed. */
async function scanAfterGitHeals(failingCommand: "log" | "show") {
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const fakeBin = join(home, `fake-git-${failingCommand}`);
  mkdirSync(fakeBin);
  const fakeGit = join(fakeBin, "git");
  writeFileSync(
    fakeGit,
    `#!/bin/sh\nif [ "$1" = "${failingCommand}" ]; then\n` +
      `  echo "injected git ${failingCommand} failure" >&2\n  exit 1\nfi\n` +
      `exec "${realGit}" "$@"\n`,
  );
  chmodSync(fakeGit, 0o755);
  const pathBefore = process.env.PATH;
  process.env.PATH = `${fakeBin}:${pathBefore ?? ""}`;
  let failed: RevisionScan;
  try {
    failed = await scanAppRevisions(ownerFile());
  } finally {
    if (pathBefore === undefined) delete process.env.PATH;
    else process.env.PATH = pathBefore;
  }
  const healed = await scanAppRevisions(ownerFile());
  return { failed, healed };
}

const value = (parts: { name: string; value: unknown }[], name: string) =>
  parts.find((p) => p.name === name)?.value;

let v1Text: string;
let v1Sha: string;
let v1Commit: string;
let v2Sha: string;

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "te-app-revisions-"));
  // the owner history: revision 1 committed, then revision 2 committed on top
  v1Text = ownerDoc(1, "connect v1");
  owner = await workspace("owner", "O", "apps/sim.app.md", v1Text, true, "private: true\n");
  v1Commit = commitAll(ownerRoot(), "sim revision 1");
  v1Sha = sha256Of(v1Text);
  const v2Text = ownerDoc(2, "connect v2");
  writeFileSync(ownerFile(), v2Text);
  await owner.reindex();
  commitAll(ownerRoot(), "sim revision 2");
  v2Sha = sha256Of(v2Text);
  consumer = await workspace(
    "consumer",
    "C",
    "apps/adapter.app.md",
    consumerDoc(LIVE_LINK + pinnedLink(1, v1Sha)),
  );
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe("live and pinned link revisions (TE-0865)", () => {
  it("a live link follows the second revision; the pin still returns the first contract", async () => {
    const live = await composeLink("sitl");
    expect(live.revisions.mode).toBe("live");
    if (live.producer.state !== "current") throw new Error("live producer must be readable");
    expect(live.producer.version).toBe(2);
    expect(value(live.producer.parts, "Endpoints")).toBe("connect v2\n");
    expect(live.revisions.latest).toMatchObject({ version: 2, sha256: v2Sha });

    const pinned = await composeLink("sitl-pinned");
    expect(pinned.revisions.mode).toBe("pinned");
    expect(pinned.revisions.pin).toEqual({ version: 1, sha256: v1Sha });
    if (pinned.producer.state !== "current") throw new Error("pinned producer must be readable");
    // the exact pinned bytes — the first contract, never the latest
    expect(pinned.producer.version).toBe(1);
    expect(value(pinned.producer.parts, "Endpoints")).toBe("connect v1\n");
    // provenance: the commit holding this content, read from a git object
    expect(pinned.revisions.selected).toMatchObject({
      version: 1,
      sha256: v1Sha,
      commit: v1Commit,
      origin: "commit",
    });
    // the private section never crosses the grant — at any revision
    expect(JSON.stringify(pinned)).not.toContain("owner private note");
  });

  it("the pin survives a reload of both workspaces with its origin intact", async () => {
    owner = new PlansStore(resolveWorkspace(ownerRoot(), { home }), "test");
    await owner.init();
    consumer = new PlansStore(resolveWorkspace(join(home, "consumer"), { home }), "test");
    await consumer.init();
    const pinned = await composeLink("sitl-pinned");
    if (pinned.producer.state !== "current") throw new Error("pinned producer must be readable");
    expect(pinned.producer.version).toBe(1);
    expect(value(pinned.producer.parts, "Endpoints")).toBe("connect v1\n");
    expect(pinned.revisions.selected).toMatchObject({
      sha256: v1Sha,
      commit: v1Commit,
      origin: "commit",
    });
  });

  it("a revised contract prompts a review and moves no deployment or local selection", async () => {
    const pinned = await composeLink("sitl-pinned");
    // the review prompt: a newer visible revision exists, shown separately
    expect(pinned.revisions.latest).toMatchObject({ version: 2, sha256: v2Sha });
    expect(pinned.revisions.newer).toBe(true);
    // … and nothing moved: the deployment, the local notes and the selection stay
    expect(value(pinned.local, "deployment")).toEqual({ port: 9003 });
    expect(value(pinned.local, "compatibility")).toBe("tested with contract 1");
    expect(pinned.revisions.selected).toMatchObject({ version: 1, sha256: v1Sha });
    // old proof does not verify the new revision — coverage binds the selection only
    expect(pinned.revisions.coverage).toBe("selected-only");
    expect(pinned.revisions.selected!.sha256).not.toBe(pinned.revisions.latest!.sha256);
  });

  it("a pin on the current content is current — nothing to review", async () => {
    writeFileSync(consumerFile(), consumerDoc(pinnedLink(2, v2Sha)));
    await consumer.reindex();
    const pinned = await composeLink("sitl-pinned");
    if (pinned.producer.state !== "current") throw new Error("pinned producer must be readable");
    expect(pinned.producer.version).toBe(2);
    // the working tree answers for the current content — no git object needed
    expect(pinned.revisions.selected).toMatchObject({ version: 2, sha256: v2Sha, origin: "worktree" });
    expect(pinned.revisions.newer).toBe(false);
    expect(pinned.revisions.coverage).toBe("current");
  });

  it("an unknown revision is an explicit gap — the latest is never substituted", async () => {
    const foreignSha = sha256Of("some other document entirely");
    writeFileSync(consumerFile(), consumerDoc(pinnedLink(1, foreignSha)));
    await consumer.reindex();
    const pinned = await composeLink("sitl-pinned");
    expect(pinned.producer.state).toBe("unavailable");
    if (pinned.producer.state !== "unavailable") throw new Error("must be a gap");
    expect(pinned.producer.code).toBe("REVISION_UNAVAILABLE");
    expect(pinned.producer.message).toContain("never a substitute");
    // no part of the latest content leaks into the gap
    expect(JSON.stringify(pinned)).not.toContain("connect v2");
    expect(JSON.stringify(pinned)).not.toContain("connect v1");
    expect(pinned.revisions.selected).toBeUndefined();
    expect(pinned.revisions.coverage).toBe("unknown");
  });

  it("a pin whose version disagrees with the content hash never matches", async () => {
    writeFileSync(consumerFile(), consumerDoc(pinnedLink(7, v1Sha)));
    await consumer.reindex();
    const pinned = await composeLink("sitl-pinned");
    expect(pinned.producer).toMatchObject({ state: "unavailable", code: "REVISION_UNAVAILABLE" });
  });

  it("a source no repository tracks answers only its current content", async () => {
    // the consumer workspace is not a git repository — a pin on its own
    // (moved-on) content can never answer from history
    const localTarget = `  - name: self\n    target: consumer:adapter\n    pin: {version: 1, sha256: "${v1Sha}"}\n`;
    writeFileSync(consumerFile(), consumerDoc(localTarget));
    await consumer.reindex();
    const link = await composeLink("self");
    expect(link.producer).toMatchObject({ state: "unavailable", code: "REVISION_UNAVAILABLE" });
    if (link.producer.state !== "unavailable") throw new Error("must be a gap");
    expect(link.producer.message).toContain("not git-tracked");
  });

  it("a malformed pin is a validation finding and a read gap — never a live fallback", async () => {
    writeFileSync(
      consumerFile(),
      consumerDoc(`  - name: bad\n    target: OWNER:Sim\n    pin: main\n`),
    );
    await consumer.reindex();
    const findings = validate(consumer.idx).filter((f) => f.message.includes("pin"));
    expect(findings.length).toBeGreaterThan(0);
    expect(findings[0].message).toContain("malformed");
    const link = await composeLink("bad");
    expect(link.producer).toMatchObject({ state: "unavailable", code: "REVISION_UNAVAILABLE" });
    if (link.producer.state !== "unavailable") throw new Error("must be a gap");
    expect(link.producer.message).toContain("malformed");
    expect(JSON.stringify(link)).not.toContain("connect v2");
  });

  it("a release artifact hash is not a contract revision — the list never holds it", async () => {
    // a build record's artifact bytes live next to the App — they are a
    // release identity and never enter the document's revision list
    const artifact = "binary-contents-of-build-1";
    writeFileSync(join(ownerRoot(), "dist-artifact.bin"), artifact);
    commitAll(ownerRoot(), "build 1 artifact");
    const scan = await scanAppRevisions(ownerFile());
    expect(scan.entries.length).toBeGreaterThanOrEqual(2);
    expect(scan.entries.map((e) => e.sha256)).not.toContain(sha256Of(artifact));
    // every entry is one document content — versioned or not, never a build
    for (const e of scan.entries) {
      expect([1, 2]).toContain(e.version);
    }
  });

  it("a failed git log scan is not cached — the next scan reads the history", async () => {
    const { failed, healed } = await scanAfterGitHeals("log");
    expect(failed.entries.some((e) => e.origin === "commit")).toBe(false);
    expect(healed.entries.some((e) => e.origin === "commit")).toBe(true);
  });

  it("a failed git show scan is not cached — the next scan reads the content", async () => {
    const { failed, healed } = await scanAfterGitHeals("show");
    expect(failed.entries.some((e) => e.origin === "commit")).toBe(false);
    expect(healed.entries.some((e) => e.origin === "commit")).toBe(true);
  });

  it("an unversioned source is readable live but can never be pinned", async () => {
    writeFileSync(ownerFile(), ownerDoc(undefined, "connect unversioned"));
    await owner.reindex();
    commitAll(ownerRoot(), "drop the version");
    const live = await composeLink("sitl");
    if (live.producer.state !== "current") throw new Error("live producer must be readable");
    expect(value(live.producer.parts, "Endpoints")).toBe("connect unversioned\n");
    // no declared version — the latest identity carries the hash but no version
    expect(live.revisions.latest?.version).toBeUndefined();
    expect(typeof live.revisions.latest?.sha256).toBe("string");
    // the versioned revision 1 still answers — the identity axes never mix
    const pinned = await composeLink("sitl-pinned");
    if (pinned.producer.state !== "current") throw new Error("pinned producer must be readable");
    expect(pinned.producer.version).toBe(1);
    // the content differs, so the selection does not cover the latest —
    // the comparison is content-exact and needs no version on either side
    expect(pinned.revisions.coverage).toBe("selected-only");
    // … but the unversioned content itself can never be a pin target:
    // a pin names version + sha256, and an unversioned entry has no version to match
    const unversionedSha = sha256Of(ownerDoc(undefined, "connect unversioned"));
    writeFileSync(consumerFile(), consumerDoc(pinnedLink(3, unversionedSha, "unversioned-pin")));
    await consumer.reindex();
    const impossible = await composeLink("unversioned-pin");
    expect(impossible.producer).toMatchObject({ state: "unavailable", code: "REVISION_UNAVAILABLE" });
  });

  it("a narrowed current grant applies to the pinned bytes too", async () => {
    const before = await composeLink("sitl-pinned");
    if (before.producer.state !== "current") throw new Error("pinned producer must be readable");
    expect(value(before.producer.parts, "run")).toBe("./owner-run.sh");
    // the producer narrows the grant — the new revision drops `run` and Endpoints
    const narrowed =
      `---\nid: sim\ntitle: Simulator\nstatus: active\nkind: module\nversion: 3\nrun: ./owner-run.sh\n` +
      `publishes:\n  - to: [consumer]\n    fields: [title, version]\n---\n\n## Endpoints\nconnect v3\n`;
    writeFileSync(ownerFile(), narrowed);
    await owner.reindex();
    commitAll(ownerRoot(), "narrow the grant");
    const after = await composeLink("sitl-pinned");
    if (after.producer.state !== "current") throw new Error("pinned producer must be readable");
    // the pinned revision is still revision 1 — but only the currently granted facts move
    expect(after.producer.version).toBe(1);
    expect(value(after.producer.parts, "run")).toBeUndefined();
    expect(value(after.producer.parts, "Endpoints")).toBeUndefined();
    expect(value(after.producer.parts, "title")).toBe("Simulator");
  });

  it("a current grant that omits version hides every producer revision number", async () => {
    const noVersionGrant =
      `---\nid: sim\ntitle: Simulator\nstatus: active\nkind: module\nversion: 3\nrun: ./owner-run.sh\n` +
      `publishes:\n  - to: [consumer]\n    fields: [title]\n---\n\n## Endpoints\nconnect v3\n`;
    writeFileSync(ownerFile(), noVersionGrant);
    await owner.reindex();
    commitAll(ownerRoot(), "publish without the version field");

    const live = await composeLink("sitl");
    if (live.producer.state !== "current") throw new Error("live producer must be readable");
    expect(live.producer.version).toBeUndefined();
    expect(live.revisions.latest?.version).toBeUndefined();

    const pinned = await composeLink("sitl-pinned");
    if (pinned.producer.state !== "current") throw new Error("pinned producer must be readable");
    // the pin still matches internally — only the producer-visible number is withheld
    expect(pinned.producer.version).toBeUndefined();
    expect(pinned.revisions.selected?.version).toBeUndefined();
    expect(pinned.revisions.latest?.version).toBeUndefined();
    expect(pinned.revisions.newer).toBe(true);
    expect(pinned.revisions.coverage).toBe("selected-only");
    expect(value(pinned.producer.parts, "title")).toBe("Simulator");
  });

  it("a revoked grant forbids the pinned read exactly like the live one", async () => {
    const revoked =
      `---\nid: sim\ntitle: Simulator\nstatus: active\nkind: module\nversion: 3\nrun: ./owner-run.sh\n` +
      `publishes:\n  - to: [other-workspace]\n    fields: [title]\n---\n\n## Endpoints\nconnect v3\n`;
    writeFileSync(ownerFile(), revoked);
    await owner.reindex();
    commitAll(ownerRoot(), "revoke the grant");
    const pinned = await composeLink("sitl-pinned");
    expect(pinned.producer).toMatchObject({ state: "unavailable", code: "FORBIDDEN" });
    expect(JSON.stringify(pinned)).not.toContain("connect v1");
  });

  it("a legacy local App link needs no pin and reads live as before", async () => {
    writeFileSync(
      consumerFile(),
      consumerDoc(`  - name: self\n    target: consumer:adapter\n    purpose: local link\n`),
    );
    await consumer.reindex();
    const link = await composeLink("self");
    expect(link.revisions.mode).toBe("live");
    if (link.producer.state !== "current") throw new Error("local producer must be readable");
    expect(value(link.producer.parts, "title")).toBe("Adapter");
    expect(link.revisions.newer).toBe(false);
  });

  it("a local pinned read serves the pinned bytes and excludes the publication metadata like the live read", async () => {
    // the consumer's own document, pinned at an earlier revision of itself:
    // C1 is committed without the pin, C2 adds the pin that names C1 — no
    // self-reference, because the pin names the previous content
    const consumerRoot = join(home, "consumer");
    gitIn(consumerRoot, ["init", "-q", "-b", "main"]);
    const c1 =
      `---\nid: adapter\ntitle: Adapter\nstatus: active\nkind: module\nversion: 3\n` +
      `publishes:\n  - to: [owner]\n    fields: [title]\n` +
      `links:\n  - name: self\n    target: consumer:adapter\n    purpose: first shape\n` +
      `---\n\n## Notes\nfirst notes\n`;
    writeFileSync(consumerFile(), c1);
    await consumer.reindex();
    commitAll(consumerRoot, "adapter first shape");
    const c1Sha = sha256Of(c1);
    const c2 = c1.replace("purpose: first shape", `purpose: second shape\n    pin: {version: 3, sha256: "${c1Sha}"}`);
    writeFileSync(consumerFile(), c2);
    await consumer.reindex();
    const link = await composeLink("self");
    if (link.producer.state !== "current") throw new Error("the pinned own revision must read");
    expect(link.revisions.selected).toMatchObject({ version: 3, sha256: c1Sha, origin: "commit" });
    // the owner reading its own workspace sees the pinned document — but
    // `publishes` is publication metadata, never a fact, exactly as live
    expect(value(link.producer.parts, "title")).toBe("Adapter");
    expect(value(link.producer.parts, "publishes")).toBeUndefined();
    expect(JSON.stringify(link.producer.parts)).not.toContain('"publishes"');
    expect(value(link.producer.parts, "Notes")).toBe("first notes\n");
  });

  it("a caller that resolves no pin gets the explicit gap, never a silent live read", async () => {
    const node = appNode(consumer.idx, "adapter");
    if (!node) throw new Error("consumer app missing");
    const overlay = appLinkOverlays("consumer:adapter", node.meta).find(
      (o) => o.name === "sitl-pinned",
    );
    if (!overlay) throw new Error("link missing");
    // the synchronous ops path — no revision input at all
    const link = composeAppLink(overlay, reader());
    expect(link.producer).toMatchObject({ state: "unavailable", code: "REVISION_UNAVAILABLE" });
    expect(JSON.stringify(link)).not.toContain("connect v2");
    expect(JSON.stringify(link)).not.toContain("connect v1");
  });

  it("claims compare against the pinned revision, not the latest", async () => {
    writeFileSync(
      consumerFile(),
      consumerDoc(pinnedLink(1, v1Sha) + `    version: 1\n    endpoints: connect v1\n`),
    );
    await consumer.reindex();
    const pinned = await composeLink("sitl-pinned");
    // against the latest revision both would differ — the pinned facts agree
    const claims = Object.fromEntries(pinned.claims.map((c) => [c.name, c.state]));
    expect(claims.version).toBe("agrees");
    expect(claims.endpoints).toBe("agrees");
  });
});

/**
 * The same pins on the MCP surface — the brief lines are the review prompt
 * the human and the agent read. One end-to-end pass: two committed
 * revisions, one live link, one pinned link, then `brief consumer:adapter`.
 */
describe("pinned link lines on the MCP brief (TE-0865)", () => {
  let surfaceHome: string;
  let daemon: DaemonHandle;
  let client: Client;
  let surfaceOwner: PlansStore;
  let surfaceOwnerRoot = "";
  let pinnedSha = "";
  let firstCommit = "";

  const call = async (name: string, args: Record<string, unknown>) => {
    const r = (await client.callTool({ name, arguments: args })) as {
      isError?: boolean;
      content: { text?: string }[];
    };
    return { error: r.isError === true, text: r.content.map((c) => c.text ?? "").join("") };
  };

  beforeAll(async () => {
    surfaceHome = mkdtempSync(join(tmpdir(), "te-app-revisions-surface-"));
    const ctx: DaemonCtx = {
      home: surfaceHome,
      machine: "test",
      workspaces: new Map(),
      sessions: new SessionRegistry("test"),
      bus: new EventBus(),
    } as DaemonCtx;
    const add = async (name: string, prefix: string, apps: Record<string, string>, useGit = false, extraYaml = "") => {
      const root = join(surfaceHome, name);
      mkdirSync(join(root, ".teamengage", "claims"), { recursive: true });
      mkdirSync(join(root, "apps"), { recursive: true });
      writeFileSync(
        join(root, ".teamengage", "workspace.yaml"),
        `name: ${name}\nprefix: ${prefix}\nmode: overlay\ncommit: false\npacks: [teamengage, apps]\n${extraYaml}`,
      );
      for (const [id, text] of Object.entries(apps)) {
        writeFileSync(join(root, "apps", `${id}.app.md`), text);
      }
      if (useGit) gitIn(root, ["init", "-q", "-b", "main"]);
      const store = new PlansStore(resolveWorkspace(root, { home: surfaceHome }), "test");
      await store.init();
      ctx.workspaces.set(name, { ws: store.ws, store });
      return store;
    };

    // the owner history: revision 1 committed, then revision 2 on top
    const v1 = ownerDoc(1, "connect v1");
    surfaceOwner = await add("owner", "O", { sim: v1 }, true, "private: true\n");
    surfaceOwnerRoot = join(surfaceHome, "owner");
    firstCommit = commitAll(surfaceOwnerRoot, "sim revision 1");
    pinnedSha = sha256Of(v1);
    writeFileSync(join(surfaceOwnerRoot, "apps", "sim.app.md"), ownerDoc(2, "connect v2"));
    await surfaceOwner.reindex();
    commitAll(surfaceOwnerRoot, "sim revision 2");

    await add("consumer", "C", {
      adapter: consumerDoc(LIVE_LINK + pinnedLink(1, pinnedSha)),
    });

    daemon = await startDaemon({
      home: surfaceHome,
      register: (server) =>
        registerMcpRoutes(server, {
          ctx,
          tools: (s, binding, c) => {
            registerReadTools(s, binding, c);
          },
        }),
    });
    client = new Client({ name: "reader", version: "0.0.1" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${daemon.url}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${daemon.token}` } },
      }),
    );
    await call("hello", { agent: "reader", workspace: "consumer", role: "coder" });
  }, 60000);

  afterAll(async () => {
    await client.close().catch(() => {});
    await daemon.close();
    rmSync(surfaceHome, { recursive: true, force: true });
  });

  it("the brief shows the selected and the latest revision separately, and nothing moved", async () => {
    const brief = (await call("brief", { id: "consumer:adapter" })).text;
    // the live link follows the second revision
    expect(brief).toContain("link sitl → OWNER:Sim\n");
    expect(brief).toContain("revision 2 — brief owner:sim");
    // the pinned link names its selection and prints the pinned facts
    expect(brief).toContain("link sitl-pinned → OWNER:Sim — pinned to revision 1");
    expect(brief).toContain(
      `revision 1 — the pinned selection, commit ${firstCommit.slice(0, 8)}`,
    );
    expect(brief).toContain("connect v1");
    // the review prompt: a newer revision exists, the selection did not move
    expect(brief).toContain("latest visible revision 2 — newer than the pinned revision");
    expect(brief).toContain("the pin, the local selection and every deployment are unchanged");
    expect(brief).toContain("proof of the pinned revision does not verify revision 2");
    // the private section never prints — at any revision
    expect(brief).not.toContain("owner private note");
  });

  it("the brief names an unversioned newer revision by its short hash", async () => {
    const unversioned = ownerDoc(undefined, "connect unversioned");
    writeFileSync(join(surfaceOwnerRoot, "apps", "sim.app.md"), unversioned);
    await surfaceOwner.reindex();
    commitAll(surfaceOwnerRoot, "drop the version");
    const shortHash = sha256Of(unversioned).slice(0, 12);

    const brief = (await call("brief", { id: "consumer:adapter" })).text;
    expect(brief).toContain(`latest visible revision sha256 ${shortHash} — newer than the pinned revision`);
    expect(brief).toContain(
      `proof of the pinned revision does not verify revision sha256 ${shortHash}`,
    );
    expect(brief).toContain("the pin, the local selection and every deployment are unchanged");
    expect(brief).not.toContain("latest visible revision 2 — newer than the pinned revision");
  });

  it("the brief prints no producer version number when the current grant omits version", async () => {
    const noVersionGrant =
      `---\nid: sim\ntitle: Simulator\nstatus: active\nkind: module\nversion: 4\nrun: ./owner-run.sh\n` +
      `publishes:\n  - to: [consumer]\n    fields: [title]\n---\n\n## Endpoints\nconnect v4\n`;
    writeFileSync(join(surfaceOwnerRoot, "apps", "sim.app.md"), noVersionGrant);
    await surfaceOwner.reindex();
    commitAll(surfaceOwnerRoot, "publish without the version field");
    const shortHash = sha256Of(noVersionGrant).slice(0, 12);

    const brief = (await call("brief", { id: "consumer:adapter" })).text;
    expect(brief).toContain("revision not published — brief owner:sim");
    expect(brief).toContain("revision not published — the pinned selection");
    expect(brief).toContain(`latest visible revision sha256 ${shortHash} — newer than the pinned revision`);
    expect(brief).toContain(
      `proof of the pinned revision does not verify revision sha256 ${shortHash}`,
    );
    expect(brief).not.toContain("latest visible revision 4");
    expect(brief).not.toContain("revision 1 — the pinned selection");
  });
});

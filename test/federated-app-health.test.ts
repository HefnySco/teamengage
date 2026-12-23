import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, realpathSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace, type LoadedWorkspace } from "../src/core/config/config.js";
import { LinkedWorkspaces, type KnownWorkspaceIndex } from "../src/daemon/links/links.js";
import {
  AppDirectory,
  type AppDirectorySource,
} from "../src/daemon/links/app-directory.js";
import { AppAccess } from "../src/daemon/links/app-access.js";
import { appLinkHealthFindings } from "../src/daemon/links/app-health.js";
import { appLinkOverlays, composeAppLink } from "../src/daemon/links/app-overlay.js";
import { WorkspaceOps } from "../src/daemon/api/ops.js";
import { PlansWatcher } from "../src/daemon/watch/watch.js";
import { OverlayTracker } from "../src/daemon/overlay/tracker.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { FakeClock } from "../src/core/clock/clock.js";
import type { WorkspaceRuntime } from "../src/daemon/server/context.js";
import type { Finding } from "../src/core/validate/validate.js";

/**
 * TE-0868 / E6-11: bounded health for declared App links and `links:` roots.
 * One warning per broken link, permission kept off the availability axis,
 * and a restored source clears the finding on the next pass — no consumer
 * edit, no stale reply, no hang on a cycle.
 */

let home: string;

interface Fixture {
  name: string;
  root: string;
  ws: LoadedWorkspace;
  store: PlansStore;
}

const fixtures = new Map<string, Fixture>();
/** test-controlled availability — a registered source whose index throws */
let ownerDown = false;

function appDoc(
  id: string,
  extra = "",
  body = `## Notes\n\n${id} body\n`,
): string {
  return (
    `---\nid: ${id}\ntitle: ${id} title\nstatus: active\nkind: module\n${extra}` +
    `---\n\n${body}`
  );
}

const publishesTo = (to: string) =>
  `publishes:\n  - {to: "${to}", fields: [title, version], sections: []}\n`;

const linksField = (links: { name: string; target: string; extra?: string }[]) =>
  `links:\n${links.map((l) => `  - {name: ${l.name}, target: "${l.target}"${l.extra ? `, ${l.extra}` : ""}}\n`).join("")}`;

async function makeWorkspace(
  name: string,
  prefix: string,
  packs: string,
  apps: Record<string, string>,
  extraYaml = "",
): Promise<Fixture> {
  const root = join(home, name);
  const plans = join(root, ".teamengage");
  mkdirSync(join(plans, "claims"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    `name: ${name}\nprefix: ${prefix}\nmode: overlay\ncommit: false\npacks: [${packs}]\n${extraYaml}`,
  );
  for (const [file, text] of Object.entries(apps)) {
    const abs = join(root, "apps", file);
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
  const f: Fixture = { name, root, ws, store };
  fixtures.set(name, f);
  return f;
}

const fx = (name: string) => fixtures.get(name)!;

const ownerIndex = () => {
  if (ownerDown) throw new Error("disk path /private/owner-secret");
  return fx("owner").store.idx;
};

/** The directory sources LinkedWorkspaces.load derives — owner can be taken down. */
const sources = (): AppDirectorySource[] => [
  { workspace: "consumer", index: () => fx("consumer").store.idx },
  { workspace: "owner", index: ownerIndex },
  { workspace: "bare", index: () => fx("bare").store.idx },
  { workspace: "peer-a", index: () => fx("peer-a").store.idx },
  { workspace: "peer-b", index: () => fx("peer-b").store.idx },
];

const healthOf = (
  index = fx("consumer").store.idx,
  workspace = "consumer",
): Finding[] => {
  const srcs = sources();
  const directory = new AppDirectory(srcs);
  return appLinkHealthFindings(index, directory, new AppAccess(srcs, directory), workspace);
};

const findingsFor = (findings: Finding[], item: string, link: string) =>
  findings.filter((f) => f.item === item && f.message.includes(`'${link}'`));

const known = (): Map<string, KnownWorkspaceIndex> => {
  const out = new Map<string, KnownWorkspaceIndex>();
  for (const name of ["consumer", "owner", "bare", "peer-a", "peer-b"]) {
    const f = fx(name);
    out.set(realpathSync(f.ws.plansDir), {
      name,
      index: name === "owner" ? ownerIndex : () => f.store.idx,
    });
  }
  return out;
};

let consumerLinks: LinkedWorkspaces;
let consumerOps: WorkspaceOps;
const ghostRoot = () => join(home, "ghostws");

async function makeGhostWorkspace() {
  const root = ghostRoot();
  const plans = join(root, ".teamengage");
  mkdirSync(plans, { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ghostws\nprefix: GW\nmode: overlay\ncommit: false\npacks: [teamengage, apps]\n",
  );
  mkdirSync(join(root, "apps"), { recursive: true });
  writeFileSync(
    join(root, "apps", "thing.app.md"),
    appDoc("thing", publishesTo("consumer")),
  );
  execFileSync("git", ["init", "-b", "main"], { cwd: root });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: root });
  execFileSync("git", ["config", "user.name", "t"], { cwd: root });
  execFileSync("git", ["add", "-A"], { cwd: root });
  execFileSync("git", ["commit", "-m", "init"], { cwd: root });
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-app-health-"));

  await makeWorkspace("consumer", "C", "teamengage, apps", {
    "bench.app.md": appDoc("bench"),
    "hub.app.md": appDoc(
      "hub",
      linksField([
        { name: "sim", target: "owner:sim", extra: 'purpose: "outage test", version: 9' },
        { name: "probe-fast", target: "owner:probe-fast" },
        { name: "probe-normal", target: "owner:probe-normal" },
        { name: "probe-short", target: "owner:probe-short" },
        { name: "probe-frozen", target: "owner:probe-frozen" },
        { name: "gone", target: "owner:gone" },
        { name: "closed", target: "owner:closed" },
        { name: "bareapp", target: "bare:thing" },
        { name: "ghostapp", target: "ghost:thing" },
        { name: "lateapp", target: "late:thing" },
      ]),
    ),
    "selfish.app.md": appDoc(
      "selfish",
      linksField([{ name: "mine", target: "consumer:bench" }]),
    ),
    "malformed.app.md": appDoc(
      "malformed",
      linksField([{ name: "bad", target: "not a ref" }]),
    ),
  }, `links:\n  ghost: ${ghostRoot()}\n`);

  // TE-0875: the owner is private, so its grants still gate the reads and
  // owner:closed exercises the rule that a privacy refusal is not availability
  await makeWorkspace(
    "owner",
    "O",
    "teamengage, apps",
    {
      "sim.app.md": appDoc("sim", `version: 7\n${publishesTo("consumer")}`),
      "probe-fast.app.md": appDoc("probe-fast", `version: 11\n${publishesTo("consumer")}`),
      "probe-normal.app.md": appDoc("probe-normal", `version: 41\n${publishesTo("consumer")}`),
      "probe-short.app.md": appDoc("probe-short", `version: 21\n${publishesTo("consumer")}`),
      "probe-frozen.app.md": appDoc("probe-frozen", `version: 31\n${publishesTo("consumer")}`),
      "closed.app.md": appDoc(
        "closed",
        "token: s3cr3t-field\n",
        "## Private\n\ns3cr3t-section body\n",
      ),
    },
    "private: true\n",
  );

  // registered, readable, but no Apps pack — a link into it is broken, not missing
  await makeWorkspace("bare", "B", "teamengage", {
    "ignored.app.md": appDoc("ignored"),
  });

  // a two-workspace cycle: each side links an App the other publishes
  await makeWorkspace("peer-a", "PA", "teamengage, apps", {
    "sim.app.md": appDoc("sim", publishesTo("*")),
    "linker-a.app.md": appDoc(
      "linker-a",
      linksField([{ name: "bsim", target: "peer-b:sim" }]),
    ),
  });
  await makeWorkspace("peer-b", "PB", "teamengage, apps", {
    "sim.app.md": appDoc("sim", publishesTo("*")),
    "linker-b.app.md": appDoc(
      "linker-b",
      linksField([{ name: "asim", target: "peer-a:sim" }]),
    ),
  });

  mkdirSync(join(home, ".teamengage"), { recursive: true });
  writeFileSync(
    join(home, ".teamengage", "workspaces.yaml"),
    "workspaces:\n" +
      ["consumer", "owner", "bare", "peer-a", "peer-b"]
        .map((name) => `  ${name}:\n    root: ${fx(name).root}\n`)
        .join("") +
      `  late:\n    root: ${join(home, "late")}\n`,
  );

  consumerLinks = await LinkedWorkspaces.load(fx("consumer").ws, home, known());
  const clock = new FakeClock();
  const wsr: WorkspaceRuntime = { ws: fx("consumer").ws, store: fx("consumer").store, links: consumerLinks };
  consumerOps = new WorkspaceOps(wsr, new SessionRegistry("test", undefined, clock), consumerLinks, home, clock);
}, 60_000);

afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("broken App link findings (TE-0868)", () => {
  it("reports one warning per broken link and none for a healthy, self or denied link", () => {
    const findings = healthOf();
    // owner:gone is absent, bare has no Apps pack — one finding each
    expect(findingsFor(findings, "hub", "gone")).toHaveLength(1);
    expect(findingsFor(findings, "hub", "bareapp")).toHaveLength(1);
    expect(findingsFor(findings, "hub", "gone")[0].severity).toBe("warning");
    expect(findingsFor(findings, "hub", "gone")[0].kind).toBe("app_link");
    expect(findingsFor(findings, "hub", "gone")[0].fix).toBeTruthy();
    // owner:sim is published to consumer — healthy
    expect(findingsFor(findings, "hub", "sim")).toHaveLength(0);
    // owner:closed resolves but refuses the read — permission is not availability
    expect(findingsFor(findings, "hub", "closed")).toHaveLength(0);
    // a self-link reads locally — healthy
    expect(findings.filter((f) => f.item === "selfish")).toHaveLength(0);
    // a malformed target is the shape pass's job — health stays silent
    expect(findings.filter((f) => f.item === "malformed")).toHaveLength(0);
  });

  it("an unavailable source reports unavailable and leaks no private detail", () => {
    ownerDown = true;
    try {
      const findings = healthOf();
      const gone = findingsFor(findings, "hub", "gone");
      expect(gone).toHaveLength(1);
      expect(gone[0].message).toContain("unavailable");
      // every owner:* link degrades the same way — one finding per link
      expect(findingsFor(findings, "hub", "sim")).toHaveLength(1);
      const wire = JSON.stringify(findings);
      expect(wire).not.toContain("/private");
      expect(wire).not.toContain("s3cr3t");
    } finally {
      ownerDown = false;
    }
    // the source is back — the same pass clears without any edit
    const healed = healthOf();
    expect(findingsFor(healed, "hub", "sim")).toHaveLength(0);
    expect(findingsFor(healed, "hub", "gone")).toHaveLength(1);
  });

  it("a removed App breaks the link; a renamed App never binds by name alone", async () => {
    const owner = fx("owner");
    const goneFile = join(owner.root, "apps", "gone.app.md");
    // restore the App — the finding clears on the next pass
    writeFileSync(goneFile, appDoc("gone", publishesTo("consumer")));
    await owner.store.reindex();
    let findings = healthOf();
    expect(findingsFor(findings, "hub", "gone")).toHaveLength(0);

    // rename it — the stored target owner:gone must not follow the new name
    writeFileSync(goneFile, appDoc("gone-renamed", publishesTo("consumer")));
    await owner.store.reindex();
    findings = healthOf();
    const broken = findingsFor(findings, "hub", "gone");
    expect(broken).toHaveLength(1);
    expect(broken[0].message).toContain("not in workspace 'owner'");
    expect(broken[0].fix).toContain("never binds by name alone");
    expect(JSON.stringify(findings)).not.toContain("gone-renamed");
    rmSync(goneFile, { force: true });
    await owner.store.reindex();
  });

  it("a two-workspace cycle terminates and reports no false broken link", () => {
    const a = healthOf(fx("peer-a").store.idx, "peer-a");
    const b = healthOf(fx("peer-b").store.idx, "peer-b");
    expect(a).toEqual([]);
    expect(b).toEqual([]);
  });
});

describe("findings() surface and recovery (TE-0868)", () => {
  it("te validate carries one workspace_link finding per missing links: root", async () => {
    const findings = await consumerOps.findings();
    const links = findings.filter((f) => f.kind === "workspace_link");
    expect(links).toHaveLength(1);
    expect(links[0].message).toContain("ghost");
    expect(links[0].path).toContain("workspace.yaml");
    // the App-link health findings ride the same surface
    expect(findingsFor(findings, "hub", "gone")).toHaveLength(1);
    expect(findingsFor(findings, "hub", "bareapp")).toHaveLength(1);
    expect(findingsFor(findings, "hub", "ghostapp")).toHaveLength(1);
    expect(findingsFor(findings, "hub", "closed")).toHaveLength(0);
    // nothing private crosses the boundary
    expect(JSON.stringify(findings)).not.toContain("s3cr3t");
  });

  it("a restored links: root clears the finding on refresh — no consumer edit", async () => {
    expect(consumerLinks.missing()).toEqual(["ghost"]);
    await makeGhostWorkspace();
    const findings = await consumerOps.findings();
    expect(consumerLinks.missing()).toEqual([]);
    expect(findings.filter((f) => f.kind === "workspace_link")).toEqual([]);
    // the link now resolves read-only through the same index path, and its
    // published App enters the directory without a consumer edit
    expect(consumerLinks.index("ghost")).toBeDefined();
    expect(consumerLinks.appDirectory.get("ghost:thing")).toBeDefined();
    expect(findingsFor(findings, "hub", "ghostapp")).toHaveLength(0);
  });

  it("a healthy links: root reports unavailable while away and re-enters the directory on return", async () => {
    const root = ghostRoot();
    const away = `${root}-away`;
    expect(consumerLinks.missing()).toEqual([]);
    renameSync(root, away);
    try {
      const down = await consumerOps.findings();
      expect(consumerLinks.missing()).toEqual(["ghost"]);
      expect(down.filter((f) => f.kind === "workspace_link")).toHaveLength(1);
      const broken = findingsFor(down, "hub", "ghostapp");
      expect(broken).toHaveLength(1);
      expect(broken[0].message).toContain("workspace 'ghost' is unavailable");
      expect(consumerLinks.index("ghost")).toBeUndefined();
    } finally {
      renameSync(away, root);
    }

    const up = await consumerOps.findings();
    expect(consumerLinks.missing()).toEqual([]);
    expect(up.filter((f) => f.kind === "workspace_link")).toEqual([]);
    expect(findingsFor(up, "hub", "ghostapp")).toHaveLength(0);
    expect(consumerLinks.index("ghost")).toBeDefined();
    expect(consumerLinks.appDirectory.get("ghost:thing")).toBeDefined();

    writeFileSync(
      join(root, "apps", "thing.app.md"),
      appDoc("thing", `version: 2\n${publishesTo("consumer")}`),
    );
    const access = new AppAccess(sources(), consumerLinks.appDirectory);
    const read = () =>
      access.read("ghost:thing", { consumerWorkspace: "consumer", writeWorkspace: "consumer" });
    const directEditedRead = read();
    if (directEditedRead.ok) {
      expect(directEditedRead.projection.fields.version).toBe(2);
    } else {
      expect(directEditedRead.code).toBe("UNAVAILABLE");
    }
    await vi.waitFor(
      () => {
        const healedRead = read();
        expect(healedRead.ok).toBe(true);
        if (healedRead.ok) expect(healedRead.projection.fields.version).toBe(2);
      },
      { timeout: 2_000, interval: 50 },
    );
  });

  it("a source outage and recovery bust the findings cache both ways", async () => {
    ownerDown = true;
    try {
      const down = await consumerOps.findings();
      expect(findingsFor(down, "hub", "sim")).toHaveLength(1);
      expect(findingsFor(down, "hub", "sim")[0].message).toContain("unavailable");
    } finally {
      ownerDown = false;
    }
    const up = await consumerOps.findings();
    expect(findingsFor(up, "hub", "sim")).toHaveLength(0);
    // and the gone link is still reported — recovery is per-source, not blanket
    expect(findingsFor(up, "hub", "gone")).toHaveLength(1);
  });
});

/** A live owner store with the production watcher and overlay tracker running. */
async function realOwnerHarness() {
  const owner = fx("owner");
  const realKnown = known();
  let reloadCount = 0;
  realKnown.set(realpathSync(owner.ws.plansDir), {
    name: "owner",
    index: () => owner.store.idx,
    reload: () => {
      reloadCount += 1;
      return owner.store.enqueue(() => owner.store.reindex());
    },
  });
  const links = await LinkedWorkspaces.load(fx("consumer").ws, home, realKnown);
  const clock = new FakeClock();
  const ops = new WorkspaceOps(
    { ws: fx("consumer").ws, store: fx("consumer").store, links },
    new SessionRegistry("test", undefined, clock),
    links,
    home,
    clock,
  );
  const watcher = new PlansWatcher(owner.store, { debounceMs: 20 });
  const overlayTracker = new OverlayTracker(owner.store, { debounceMs: 20 });
  await watcher.start();
  await overlayTracker.start();
  const access = new AppAccess(sources(), links.appDirectory);
  const read = (ref: string) =>
    access.read(ref, { consumerWorkspace: "consumer", writeWorkspace: "consumer" });
  return {
    owner,
    ops,
    read,
    reloads: () => reloadCount,
    close: async () => {
      await overlayTracker.close();
      await watcher.close();
    },
  };
}

describe("real source outage and late recovery (TE-0868)", () => {
  it("a real folder outage reports unavailable, recovery reloads, and the local overlay survives", async () => {
    const owner = fx("owner");
    const away = `${owner.root}-away`;
    // Production reuses the owning store's live index. Override the shared fake
    // owner getter here so this test proves that the store itself is reloaded.
    const realKnown = known();
    realKnown.set(realpathSync(owner.ws.plansDir), {
      name: "owner",
      index: () => owner.store.idx,
      reload: () => owner.store.enqueue(() => owner.store.reindex()),
    });
    const realLinks = await LinkedWorkspaces.load(fx("consumer").ws, home, realKnown);
    const clock = new FakeClock();
    const realOps = new WorkspaceOps(
      { ws: fx("consumer").ws, store: fx("consumer").store, links: realLinks },
      new SessionRegistry("test", undefined, clock),
      realLinks,
      home,
      clock,
    );
    const watcher = new PlansWatcher(owner.store, { debounceMs: 20 });
    const overlayTracker = new OverlayTracker(owner.store, { debounceMs: 20 });
    await watcher.start();
    await overlayTracker.start();
    try {
      const access = new AppAccess(sources(), realLinks.appDirectory);
      const read = (ref: string) =>
        access.read(ref, { consumerWorkspace: "consumer", writeWorkspace: "consumer" });
      const simOverlay = () =>
        appLinkOverlays("consumer:hub", fx("consumer").store.idx.get("hub")!.meta).find(
          (l) => l.name === "sim",
        )!;
      const before = composeAppLink(simOverlay(), read);
      expect(before.producer.state).toBe("current");
      expect(before.local.find((p) => p.name === "purpose")?.value).toBe("outage test");
      expect(before.claims.find((c) => c.name === "version")?.claimed).toBe(9);

      let moved = false;
      try {
        renameSync(owner.root, away);
        moved = true;
        await new Promise((resolve) => setTimeout(resolve, 250));
        // Even before the health pass runs, the read path probes the root and
        // never serves the in-memory index as current bytes.
        const unavailableRead = read("owner:sim");
        expect(unavailableRead.ok).toBe(false);
        if (!unavailableRead.ok) expect(unavailableRead.code).toBe("UNAVAILABLE");
        const down = await realOps.findings();
        const simDown = findingsFor(down, "hub", "sim");
        expect(simDown).toHaveLength(1);
        expect(simDown[0].message).toContain("workspace 'owner' is unavailable");
        expect(simDown[0].message).not.toContain("not in workspace 'owner'");
        const during = composeAppLink(simOverlay(), read);
        expect(during.producer.state).toBe("unavailable");
        expect(during.local.find((p) => p.name === "purpose")?.value).toBe("outage test");
        expect(during.claims.find((c) => c.name === "version")).toMatchObject({
          claimed: 9,
          state: "unverified",
        });
      } finally {
        if (moved) renameSync(away, owner.root);
      }

      await new Promise((resolve) => setTimeout(resolve, 250));
      const up = await realOps.findings();
      expect(findingsFor(up, "hub", "sim")).toHaveLength(0);
      expect(findingsFor(up, "hub", "gone")).toHaveLength(1);
      const recoveredRead = read("owner:sim");
      expect(recoveredRead.ok).toBe(true);
      if (recoveredRead.ok) expect(recoveredRead.projection.fields.version).toBe(7);
      const after = composeAppLink(simOverlay(), read);
      expect(after.producer.state).toBe("current");
      expect(after.claims.find((c) => c.name === "version")).toMatchObject({
        claimed: 9,
        state: "differs",
      });

      writeFileSync(
        join(owner.root, "apps", "sim.app.md"),
        appDoc("sim", `version: 8\n${publishesTo("consumer")}`),
      );
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      const directEditedRead = read("owner:sim");
      if (directEditedRead.ok) {
        expect(directEditedRead.projection.fields.version).toBe(8);
      } else {
        expect(directEditedRead.code).toBe("UNAVAILABLE");
      }
      await vi.waitFor(
        () => {
          const healedRead = read("owner:sim");
          expect(healedRead.ok).toBe(true);
          if (healedRead.ok) expect(healedRead.projection.fields.version).toBe(8);
        },
        { timeout: 2_000, interval: 50 },
      );
      await realOps.findings();
      const editedRead = read("owner:sim");
      expect(editedRead.ok).toBe(true);
      if (editedRead.ok) expect(editedRead.projection.fields.version).toBe(8);
    } finally {
      await overlayTracker.close();
      await watcher.close();
    }
  }, 20_000);

  it("a registered source cannot serve a producer edit its live index missed", async () => {
    const owner = fx("owner");
    const frozenIndex = owner.store.idx;
    const frozenKnown = known();
    frozenKnown.set(realpathSync(owner.ws.plansDir), {
      name: "owner",
      index: () => frozenIndex,
    });
    const frozenLinks = await LinkedWorkspaces.load(fx("consumer").ws, home, frozenKnown);
    const access = new AppAccess(sources(), frozenLinks.appDirectory);
    const read = () =>
      access.read("owner:probe-frozen", {
        consumerWorkspace: "consumer",
        writeWorkspace: "consumer",
      });
    const before = read();
    expect(before.ok).toBe(true);
    if (before.ok) expect(before.projection.fields.version).toBe(31);

    writeFileSync(
      join(owner.root, "apps", "probe-frozen.app.md"),
      appDoc("probe-frozen", `version: 32\n${publishesTo("consumer")}`),
    );
    const directEditedRead = read();
    if (directEditedRead.ok) {
      expect(directEditedRead.projection.fields.version).toBe(32);
    } else {
      expect(directEditedRead.code).toBe("UNAVAILABLE");
    }
    await vi.waitFor(
      () => {
        const healedRead = read();
        expect(healedRead.ok).toBe(true);
        if (healedRead.ok) expect(healedRead.projection.fields.version).toBe(32);
      },
      { timeout: 2_000, interval: 50 },
    );
  }, 20_000);

  it("a normal edit in a healthy producer stays readable and never reloads the store", async () => {
    const h = await realOwnerHarness();
    try {
      const before = h.read("owner:probe-normal");
      expect(before.ok).toBe(true);
      if (before.ok) expect(before.projection.fields.version).toBe(41);

      writeFileSync(
        join(h.owner.root, "apps", "probe-normal.app.md"),
        appDoc("probe-normal", `version: 42\n${publishesTo("consumer")}`),
      );
      // Start the health pass before chokidar can publish the edit. The
      // source must wait for the live index to prove the bytes, not reload.
      const during = await h.ops.findings();
      expect(findingsFor(during, "hub", "probe-normal")).toHaveLength(0);
      await new Promise((resolve) => setTimeout(resolve, 1_500));

      // The edit is in another document: even an unchanged App must not
      // read as unavailable, and the live index must not pay a full reload.
      const unchanged = h.read("owner:sim");
      expect(unchanged.ok).toBe(true);
      const edited = h.read("owner:probe-normal");
      expect(edited.ok).toBe(true);
      if (edited.ok) expect(edited.projection.fields.version).toBe(42);
      expect(h.reloads()).toBe(0);
    } finally {
      await h.close();
    }
  }, 20_000);

  it("a normal document add and remove in a healthy producer never reloads the store", async () => {
    const h = await realOwnerHarness();
    const file = join(h.owner.root, "apps", "probe-dynamic.app.md");
    try {
      writeFileSync(
        file,
        appDoc("probe-dynamic", `version: 51\n${publishesTo("consumer")}`),
      );
      await h.ops.findings();
      const added = h.read("owner:probe-dynamic");
      expect(added.ok).toBe(true);
      if (added.ok) expect(added.projection.fields.version).toBe(51);
      expect(h.reloads()).toBe(0);

      rmSync(file);
      await h.ops.findings();
      const unchanged = h.read("owner:sim");
      expect(unchanged.ok).toBe(true);
      const removed = h.read("owner:probe-dynamic");
      expect(removed.ok).toBe(false);
      if (!removed.ok) expect(removed.code).toBe("NOT_FOUND");
      expect(h.reloads()).toBe(0);
    } finally {
      rmSync(file, { force: true });
      await h.close();
    }
  }, 20_000);

  it("a normal guideline add in a healthy producer never reloads the store", async () => {
    const h = await realOwnerHarness();
    const file = join(h.owner.root, "guidelines", "g1.guideline.md");
    try {
      mkdirSync(join(h.owner.root, "guidelines"), { recursive: true });
      writeFileSync(
        file,
        "---\nid: g1\ntitle: g1 title\nstatus: proposed\n---\n\n## Notes\n\ng1 body\n",
      );
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      // A guideline is not an input an App read depends on: the unchanged
      // App stays readable and the live index pays no full reload.
      const unchanged = h.read("owner:sim");
      expect(unchanged.ok).toBe(true);
      expect(h.reloads()).toBe(0);
      const up = await h.ops.findings();
      expect(findingsFor(up, "hub", "sim")).toHaveLength(0);
      expect(h.reloads()).toBe(0);
    } finally {
      rmSync(file, { force: true });
      await h.close();
    }
  }, 20_000);

  it("a plain file in apps/ in a healthy producer never reloads the store", async () => {
    const h = await realOwnerHarness();
    const file = join(h.owner.root, "apps", "README.md");
    try {
      writeFileSync(file, "# owner apps\n\nplain notes, not a document\n");
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      const unchanged = h.read("owner:sim");
      expect(unchanged.ok).toBe(true);
      expect(h.reloads()).toBe(0);
      const up = await h.ops.findings();
      expect(findingsFor(up, "hub", "sim")).toHaveLength(0);
      expect(h.reloads()).toBe(0);
    } finally {
      rmSync(file, { force: true });
      await h.close();
    }
  }, 20_000);

  it("a fast unseen folder rename stays correct when the producer later changes", async () => {
    const h = await realOwnerHarness();
    const away = `${h.owner.root}-away`;
    let moved = false;
    try {
      const before = h.read("owner:probe-fast");
      expect(before.ok).toBe(true);
      if (before.ok) expect(before.projection.fields.version).toBe(11);

      renameSync(h.owner.root, away);
      moved = true;
      renameSync(away, h.owner.root);
      moved = false;

      // Nothing looked at the source while it was away. The first health pass
      // after the return must still leave the source ready for a later edit.
      const up = await h.ops.findings();
      expect(findingsFor(up, "hub", "probe-fast")).toHaveLength(0);

      writeFileSync(
        join(h.owner.root, "apps", "probe-fast.app.md"),
        appDoc("probe-fast", `version: 12\n${publishesTo("consumer")}`),
      );
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      const afterEdit = await h.ops.findings();
      expect(findingsFor(afterEdit, "hub", "probe-fast")).toHaveLength(0);
      const editedRead = h.read("owner:probe-fast");
      expect(editedRead.ok).toBe(true);
      if (editedRead.ok) expect(editedRead.projection.fields.version).toBe(12);
    } finally {
      if (moved) renameSync(away, h.owner.root);
      await h.close();
    }
  }, 20_000);

  it("a short unseen folder outage reloads an App the watcher removed", async () => {
    const h = await realOwnerHarness();
    const away = `${h.owner.root}-away`;
    let moved = false;
    try {
      const before = h.read("owner:probe-short");
      expect(before.ok).toBe(true);
      if (before.ok) expect(before.projection.fields.version).toBe(21);

      renameSync(h.owner.root, away);
      moved = true;
      await new Promise((resolve) => setTimeout(resolve, 250));
      renameSync(away, h.owner.root);
      moved = false;

      // No read and no findings pass happened while the folder was away.
      const up = await h.ops.findings();
      expect(findingsFor(up, "hub", "probe-short")).toHaveLength(0);
      const recoveredRead = h.read("owner:probe-short");
      expect(recoveredRead.ok).toBe(true);
      if (recoveredRead.ok) expect(recoveredRead.projection.fields.version).toBe(21);

      await new Promise((resolve) => setTimeout(resolve, 6_000));
      const later = await h.ops.findings();
      expect(findingsFor(later, "hub", "probe-short")).toHaveLength(0);
      const laterRead = h.read("owner:probe-short");
      expect(laterRead.ok).toBe(true);
      if (laterRead.ok) expect(laterRead.projection.fields.version).toBe(21);
    } finally {
      if (moved) renameSync(away, h.owner.root);
      await h.close();
    }
  }, 20_000);

  it("a registered workspace absent at load enters the directory when its root returns", async () => {
    expect(consumerLinks.appDirectory.sourceState("late").status).not.toBe("available");
    expect(consumerLinks.appDirectory.get("late:thing")).toBeUndefined();

    await makeWorkspace("late", "L", "teamengage, apps", {
      "thing.app.md": appDoc("thing", publishesTo("consumer")),
    });
    const findings = await consumerOps.findings();
    expect(consumerLinks.appDirectory.get("late:thing")).toBeDefined();
    expect(findingsFor(findings, "hub", "lateapp")).toHaveLength(0);
  }, 20_000);
});

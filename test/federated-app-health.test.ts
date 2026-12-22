import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, realpathSync } from "node:fs";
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
import { WorkspaceOps } from "../src/daemon/api/ops.js";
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
  `publishes:\n  - {to: "${to}", fields: [title], sections: []}\n`;

const linksField = (links: { name: string; target: string }[]) =>
  `links:\n${links.map((l) => `  - {name: ${l.name}, target: "${l.target}"}\n`).join("")}`;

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
    "name: ghostws\nprefix: GW\nmode: overlay\ncommit: false\npacks: [teamengage]\n",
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
        { name: "sim", target: "owner:sim" },
        { name: "gone", target: "owner:gone" },
        { name: "closed", target: "owner:closed" },
        { name: "bareapp", target: "bare:thing" },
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

  await makeWorkspace("owner", "O", "teamengage, apps", {
    "sim.app.md": appDoc("sim", publishesTo("consumer")),
    "closed.app.md": appDoc(
      "closed",
      "token: s3cr3t-field\n",
      "## Private\n\ns3cr3t-section body\n",
    ),
  });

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
    // the link now resolves read-only through the same index path
    expect(consumerLinks.index("ghost")).toBeDefined();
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

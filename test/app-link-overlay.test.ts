import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { WorkspaceOps } from "../src/daemon/api/ops.js";
import { AppAccess, type AppReadRequestContext } from "../src/daemon/links/app-access.js";
import type { ProducerRead, SourcedPart } from "../src/daemon/links/app-overlay.js";
import { loadApps } from "../src/core/ops/apps.js";
import { workspaceSkillSources } from "../src/cli/commands/skills.js";
import { validate } from "../src/core/validate/validate.js";

/**
 * TE-0861 / E6-04: a consumer keeps its own notes about a foreign App, and
 * the producer keeps its facts. The two are composed per read, each part
 * with its source; neither side can write or replace the other.
 */

let home: string;
let consumer: PlansStore;
let owner: PlansStore;
const ownerFile = () => join(home, "owner", "apps", "sim.app.md");
const consumerFile = () => join(home, "consumer", "apps", "adapter.app.md");

const ownerDoc = (version: number, endpoints: string, extra = "") =>
  `---\nid: sim\ntitle: Simulator\nstatus: active\nkind: module\nversion: ${version}\n` +
  `run: ./owner-run.sh\nskill: owner-skill\n${extra}` +
  `publishes:\n  - to: [consumer]\n    fields: [title, version, run, skill, policy]\n    sections: [Endpoints]\n` +
  `---\n\n## Endpoints\n${endpoints}\n\n## Private\nowner private note\n`;

const LINK_NOTES =
  `    purpose: drive the simulator from the adapter\n` +
  `    Aliases: [simulator]\n` +
  `    domains: [sim]\n` +
  `    rules: [never use simulator truth as feedback]\n` +
  `    tests: [test/adapter.test.ts]\n` +
  `    deployment: {port: 9002}\n` +
  `    compatibility: tested with contract 1\n`;

const consumerDoc = (extra = "") =>
  `---\nid: adapter\ntitle: Adapter\nstatus: active\nkind: module\nrepo: adapter\nuses: [sitl]\n` +
  `links:\n  - name: sitl\n    target: OWNER:Sim\n${LINK_NOTES}${extra}---\n\n## Notes\nlocal text\n`;

async function workspace(name: string, prefix: string, file: string, text: string, extraYaml = "") {
  const root = join(home, name);
  mkdirSync(join(root, ".teamengage", "claims"), { recursive: true });
  mkdirSync(join(root, "apps"), { recursive: true });
  writeFileSync(
    join(root, ".teamengage", "workspace.yaml"),
    `name: ${name}\nprefix: ${prefix}\nmode: overlay\ncommit: false\npacks: [teamengage, apps]\n${extraYaml}`,
  );
  writeFileSync(join(root, file), text);
  const store = new PlansStore(resolveWorkspace(root, { home }), "test");
  await store.init();
  return store;
}

const request: AppReadRequestContext = {
  consumerWorkspace: "consumer",
  writeWorkspace: "consumer",
};
const reader = (): ProducerRead => {
  const access = new AppAccess([
    { workspace: "consumer", index: () => consumer.idx },
    { workspace: "owner", index: () => owner.idx },
  ]);
  return (ref) => access.read(ref, request);
};
const ops = () =>
  new WorkspaceOps(
    { ws: consumer.ws, store: consumer },
    new SessionRegistry("test"),
    undefined,
    home,
  );
const compose = (read: ProducerRead = reader()) => {
  const links = ops().linkedApps("ADAPTER", read);
  expect(links).toHaveLength(1);
  return links[0];
};
const value = (parts: SourcedPart[], name: string) => parts.find((p) => p.name === name)?.value;

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "te-app-overlay-"));
  owner = await workspace("owner", "O", "apps/sim.app.md", ownerDoc(1, "connect v1"), "private: true\n");
  consumer = await workspace("consumer", "C", "apps/adapter.app.md", consumerDoc());
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe("App link overlay (TE-0861)", () => {
  it("names a source on every part and keeps the two owners in separate lists", () => {
    const link = compose();
    expect(link).toMatchObject({ holder: "consumer:adapter", name: "sitl", target: "OWNER:Sim" });
    expect(link.local.map((p) => p.name)).toEqual([
      "purpose",
      "aliases",
      "domains",
      "rules",
      "tests",
      "deployment",
      "compatibility",
    ]);
    expect(new Set(link.local.map((p) => `${p.owner} ${p.source}`))).toEqual(
      new Set(["consumer consumer:adapter"]),
    );
    if (link.producer.state !== "current") throw new Error("producer must be readable");
    expect(link.producer.version).toBe(1);
    expect(new Set(link.producer.parts.map((p) => `${p.owner} ${p.source}`))).toEqual(
      new Set(["producer owner:sim"]),
    );
    expect(value(link.producer.parts, "Endpoints")).toBe("connect v1\n");
    expect(JSON.stringify(link)).not.toContain("owner private note");
  });

  it("an owner update changes the live facts and keeps every local note", async () => {
    const before = compose();
    writeFileSync(ownerFile(), ownerDoc(2, "connect v2"));
    await owner.reindex();
    const after = compose();
    if (after.producer.state !== "current") throw new Error("producer must be readable");
    expect(after.producer.version).toBe(2);
    expect(value(after.producer.parts, "Endpoints")).toBe("connect v2\n");
    expect(after.local).toEqual(before.local);
  });

  it("a consumer edit leaves the owner document byte-identical", async () => {
    const bytes = readFileSync(ownerFile());
    writeFileSync(consumerFile(), consumerDoc().replace("tested with contract 1", "tested with 2"));
    await consumer.reindex();
    const link = compose();
    expect(value(link.local, "compatibility")).toBe("tested with 2");
    // the reply is a copy: a caller that edits it reaches neither index
    (value(link.local, "rules") as string[]).push("injected");
    if (link.producer.state === "current") link.producer.parts[0].value = "injected";
    expect(JSON.stringify(compose())).not.toContain("injected");
    expect(readFileSync(ownerFile()).equals(bytes)).toBe(true);
  });

  it("a local claim about a published fact is reported and never replaces the owner value", async () => {
    writeFileSync(
      consumerFile(),
      consumerDoc("    version: 9\n    endpoints: connect v1\n    protocol: udp\n"),
    );
    await consumer.reindex();
    const link = compose();
    if (link.producer.state !== "current") throw new Error("producer must be readable");
    expect(link.producer.version).toBe(1);
    expect(value(link.producer.parts, "version")).toBe(1);
    expect(link.claims).toEqual([
      { source: "consumer:adapter", name: "version", claimed: 9, state: "differs" },
      { source: "consumer:adapter", name: "endpoints", claimed: "connect v1", state: "agrees" },
      { source: "consumer:adapter", name: "protocol", claimed: "udp", state: "unverified" },
    ]);
    expect(link.local.map((p) => p.name)).not.toContain("version");
  });

  it("the local record survives an unavailable source; no earlier fact stands in", async () => {
    writeFileSync(consumerFile(), consumerDoc("    version: 1\n"));
    await consumer.reindex();
    const live = compose();
    expect(live.claims[0].state).toBe("agrees");
    const outages: ProducerRead[] = [
      () => {
        throw new Error("EACCES /secret/owner/path");
      },
      () => ({ ok: false, code: "UNAVAILABLE", message: "app source unavailable" }),
      () => ({ ok: false, code: "NOT_FOUND", message: "app reference not visible" }),
    ];
    for (const read of outages) {
      const down = compose(read);
      expect(down.local).toEqual(live.local);
      expect(down.producer.state).toBe("unavailable");
      expect(down.producer).not.toHaveProperty("parts");
      expect(down.producer).not.toHaveProperty("version");
      expect(down.claims).toEqual([
        { source: "consumer:adapter", name: "version", claimed: 1, state: "unverified" },
      ]);
      expect(JSON.stringify(down)).not.toContain("connect v1");
      expect(JSON.stringify(down)).not.toContain("/secret/owner/path");
    }
  });

  it("a read that answers for a different App never fills the link", () => {
    const link = compose(() => ({
      ok: true,
      projection: {
        workspace: "other",
        id: "sim",
        qualified: "other:sim",
        aliases: [],
        fields: { version: 7 },
        sections: [],
      },
    }));
    expect(link.producer).toMatchObject({ state: "unavailable", code: "NOT_FOUND" });
    expect(JSON.stringify(link)).not.toContain("other:sim");
  });

  it("no published skill, run command or policy becomes active in the consumer", async () => {
    const active = () => ({
      apps: loadApps(consumer.ws.root),
      skills: workspaceSkillSources(consumer.ws),
      policies: structuredClone(consumer.ws.config.app_policies),
      nodes: [...consumer.idx.items.keys()].sort(),
    });
    const before = active();
    writeFileSync(ownerFile(), ownerDoc(1, "connect v1", "policy: {autonomy: full}\n"));
    await owner.reindex();
    const link = compose();
    if (link.producer.state !== "current") throw new Error("producer must be readable");
    // the granted values are readable text about the producer …
    expect(value(link.producer.parts, "skill")).toBe("owner-skill");
    expect(value(link.producer.parts, "run")).toBe("./owner-run.sh");
    expect(value(link.producer.parts, "policy")).toEqual({ autonomy: "full" });
    // … and nothing the consumer runs, loads or obeys has changed
    expect(active()).toEqual(before);
    const app = before.apps.find((a) => a.id === "adapter")!;
    expect(app.run).toBeUndefined();
    expect(app.skill).toBeUndefined();
  });

  it("the pack declares publishes and links, so neither document gets a field finding", () => {
    for (const s of [owner, consumer]) {
      const kinds = validate(s.idx)
        .filter((f) => /publishes|links/.test(f.message))
        .map((f) => f.message);
      expect(kinds).toEqual([]);
    }
  });
});

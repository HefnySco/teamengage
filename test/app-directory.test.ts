import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace, type LoadedWorkspace } from "../src/core/config/config.js";
import { LinkedWorkspaces, type KnownWorkspaceIndex } from "../src/daemon/links/links.js";
import { AppDirectory } from "../src/daemon/links/app-directory.js";
import { Index } from "../src/core/index/index.js";

/**
 * TE-0859 / E6-02: the derived directory of visible Apps — a read-only
 * aggregate of the registered workspace indexes (docs/FEDERATED-APPS.md).
 * Fixtures: three overlay workspaces — `alpha` and `beta` carry the apps
 * pack with overlapping App ids, `gamma` has no apps pack at all.
 */

let home: string;

interface Fixture {
  name: string;
  root: string;
  ws: LoadedWorkspace;
  store: PlansStore;
}

const fixtures = new Map<string, Fixture>();

function appDoc(
  id: string,
  opts: { title?: string; kind?: string; repo?: string; aliases?: string[]; note?: string } = {},
): string {
  const aliases = opts.aliases?.length ? `aliases: [${opts.aliases.join(", ")}]\n` : "";
  return (
    `---\nid: ${id}\ntitle: ${opts.title ?? id}\nstatus: active\nkind: ${opts.kind ?? "module"}\n` +
    `repo: ${opts.repo ?? `${id}-repo`}\nrun: secret-run-${id}\ncwd: /secret/${id}\n${aliases}` +
    `---\n\n## Notes\n\n${opts.note ?? `private note for ${id}`}\n`
  );
}

function skillDoc(name: string): string {
  return (
    `---\nid: ${name}\nname: ${name}\ndescription: ${name} skill\nstatus: done\n` +
    `---\n\n## Steps\n\n${name}\n`
  );
}

async function makeWorkspace(
  name: string,
  prefix: string,
  packs: string,
  apps: Record<string, string>,
  extraYaml = "",
  files: Record<string, string> = {},
): Promise<Fixture> {
  const root = join(home, name);
  const plans = join(root, ".teamengage");
  mkdirSync(join(plans, "claims"), { recursive: true });
  mkdirSync(join(plans, "decisions"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    `name: ${name}\nprefix: ${prefix}\nmode: overlay\ncommit: false\npacks: [${packs}]\n${extraYaml}`,
  );
  for (const [file, text] of Object.entries(apps)) {
    const abs = join(root, "apps", file);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, text);
  }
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
  const f: Fixture = { name, root, ws, store };
  fixtures.set(name, f);
  return f;
}

const source = (f: Fixture) => ({ workspace: f.name, index: () => f.store.idx });
const directory = (...names: string[]) =>
  new AppDirectory(names.map((n) => source(fixtures.get(n)!)));

const known = (): Map<string, KnownWorkspaceIndex> => {
  const out = new Map<string, KnownWorkspaceIndex>();
  for (const f of fixtures.values()) {
    out.set(realpathSync(f.ws.plansDir), { name: f.name, index: () => f.store.idx });
  }
  return out;
};

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-app-dir-"));
  await makeWorkspace(
    "alpha",
    "A",
    "teamengage, apps",
    {
      "sim.app.md": appDoc("sim", {
        title: "Alpha sim",
        repo: "shared-sim",
        aliases: ["alpha-sim", "sim-alpha"],
        note: "alpha private note",
      }),
      "solo.app.md": appDoc("solo", { kind: "tool", repo: "alpha-repo" }),
    },
    `links:\n  beta: ${join(home, "beta")}\n  ghost: /nonexistent/teamengage-ghost\n`,
  );
  await makeWorkspace("beta", "B", "teamengage, apps", {
    "sim.app.md": appDoc("sim", { title: "Beta sim", repo: "shared-sim", aliases: ["beta-sim"] }),
    "extra.app.md": appDoc("extra", { kind: "server" }),
  });
  // no apps pack — an apps/ file here must contribute nothing
  await makeWorkspace("gamma", "G", "teamengage", {
    "ignored.app.md": appDoc("ignored"),
  });
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("two owners, identical ids (TE-0859)", () => {
  it("yield distinct qualified records with owner, aliases and public metadata", () => {
    const dir = directory("alpha", "beta");
    const entries = dir.entries();
    const a = entries.find((e) => e.qualified === "alpha:sim");
    const b = entries.find((e) => e.qualified === "beta:sim");
    expect(a).toBeDefined();
    expect(b).toBeDefined();
    expect(a).not.toBe(b);
    expect(a!.workspace).toBe("alpha");
    expect(a!.id).toBe("sim");
    expect(a!.kind).toBe("module");
    expect(a!.aliases).toEqual(["alpha-sim", "sim-alpha"]);
    expect(b!.workspace).toBe("beta");
    expect(b!.aliases).toEqual(["beta-sim"]);
    // the directory is sorted and deterministic
    expect(entries.map((e) => e.qualified)).toEqual([
      "alpha:sim",
      "alpha:solo",
      "beta:extra",
      "beta:sim",
    ]);
  });

  it("keeps producer records and local paths out of the public projection", () => {
    const dir = directory("alpha", "beta", "gamma");
    for (const e of dir.entries()) {
      expect(Object.keys(e).sort()).toEqual(
        e.kind === undefined
          ? ["aliases", "id", "qualified", "workspace"]
          : ["aliases", "id", "kind", "qualified", "workspace"],
      );
    }
    const wire = JSON.stringify(dir.entries());
    expect(wire).not.toContain("shared-sim");
    expect(wire).not.toContain("alpha-repo");
    expect(wire).not.toContain("secret-run");
    expect(wire).not.toContain("/secret/");
    expect(wire).not.toContain("private note");
    // gamma has no apps pack — it contributes no record at all
    expect(dir.entries().some((e) => e.workspace === "gamma")).toBe(false);
  });
});

describe("the visibility filter runs before counts (TE-0859)", () => {
  const alphaOnly = (e: { workspace: string }) => e.workspace === "alpha";

  it("removes unauthorized results before entries and count", () => {
    const dir = directory("alpha", "beta");
    expect(dir.count()).toBe(4);
    expect(dir.count(alphaOnly)).toBe(2);
    expect(dir.entries(alphaOnly).map((e) => e.qualified)).toEqual(["alpha:sim", "alpha:solo"]);
  });

  it("applies to get and match too — a hidden owner never answers", () => {
    const dir = directory("alpha", "beta");
    expect(dir.get("beta:sim", alphaOnly)).toBeUndefined();
    expect(dir.get("beta:sim")).toBeDefined();
    expect(dir.match("sim", alphaOnly).map((e) => e.qualified)).toEqual(["alpha:sim"]);
    expect(dir.match("beta-sim", alphaOnly)).toEqual([]);
    expect(dir.match("sim").map((e) => e.qualified)).toEqual(["alpha:sim", "beta:sim"]);
  });
});

describe("rename, alias, removal and reload (TE-0859)", () => {
  it("a reindex updates the directory — rename, alias change, removal", async () => {
    const dir = directory("alpha", "beta", "gamma");
    const beta = fixtures.get("beta")!;
    // rename the App id and change its aliases
    writeFileSync(
      join(beta.root, "apps", "sim.app.md"),
      appDoc("sim-renamed", { title: "Beta sim", repo: "shared-sim", aliases: ["beta-sim", "renamed-alias"] }),
    );
    // remove the other beta App
    rmSync(join(beta.root, "apps", "extra.app.md"), { force: true });
    await beta.store.reindex();

    const quals = dir.entries().map((e) => e.qualified);
    expect(quals).not.toContain("beta:sim");
    expect(quals).not.toContain("beta:extra");
    expect(quals).toContain("beta:sim-renamed");
    expect(dir.get("beta:sim-renamed")?.aliases).toEqual(["beta-sim", "renamed-alias"]);
    expect(dir.match("renamed-alias").map((e) => e.qualified)).toEqual(["beta:sim-renamed"]);
    // alpha's Apps are untouched by beta's reload
    expect(dir.get("alpha:sim")).toBeDefined();
    expect(dir.get("alpha:solo")).toBeDefined();
  });

  it("a single-file reload drops a removed App that lost its id to a skill", async () => {
    const delta = await makeWorkspace(
      "delta",
      "D",
      "apps, teamengage",
      { "database.app.md": appDoc("database", { aliases: ["db"] }) },
      "",
      { "skills/database/SKILL.md": skillDoc("database") },
    );
    fixtures.delete("delta");
    const dir = new AppDirectory([{ workspace: delta.name, index: () => delta.store.idx }]);
    const appFile = join(delta.root, "apps", "database.app.md");
    const skillFile = join(delta.root, "skills", "database", "SKILL.md");
    expect(dir.get("delta:database")).toBeDefined();
    expect(delta.store.idx.get("database")!.path).toContain("SKILL.md");
    await delta.store.reloadDocument(skillFile);
    rmSync(appFile);
    await delta.store.reloadDocument(appFile);
    expect(dir.get("delta:database")).toBeUndefined();
    expect(dir.entries().some((e) => e.workspace === "delta")).toBe(false);
  });

  it("reloadDocument applies edits, renames and removals without a full reindex", async () => {
    const eps = await makeWorkspace(
      "epsilon",
      "E",
      "apps, teamengage",
      {
        "database.app.md": appDoc("database"),
        "solo.app.md": appDoc("solo", { aliases: ["solo-old"] }),
      },
      "",
      { "skills/database/SKILL.md": skillDoc("database") },
    );
    fixtures.delete("epsilon");
    const dir = new AppDirectory([{ workspace: eps.name, index: () => eps.store.idx }]);
    const soloFile = join(eps.root, "apps", "solo.app.md");
    const dbFile = join(eps.root, "apps", "database.app.md");
    const skillFile = join(eps.root, "skills", "database", "SKILL.md");
    expect(eps.store.idx.get("database")!.path).toContain("SKILL.md");

    writeFileSync(soloFile, appDoc("solo", { title: "Solo edited", aliases: ["solo-new"] }));
    await eps.store.reloadDocument(soloFile);
    expect(dir.get("epsilon:solo")?.aliases).toEqual(["solo-new"]);

    writeFileSync(soloFile, appDoc("solo-two", { aliases: ["solo-two-alias"] }));
    await eps.store.reloadDocument(soloFile);
    expect(dir.get("epsilon:solo")).toBeUndefined();
    expect(dir.get("epsilon:solo-two")?.aliases).toEqual(["solo-two-alias"]);

    await eps.store.reloadDocument(skillFile);
    writeFileSync(dbFile, appDoc("datastore", { aliases: ["db2"] }));
    await eps.store.reloadDocument(dbFile);
    expect(dir.get("epsilon:database")).toBeUndefined();
    expect(dir.get("epsilon:datastore")?.aliases).toEqual(["db2"]);

    rmSync(dbFile);
    await eps.store.reloadDocument(dbFile);
    expect(dir.get("epsilon:datastore")).toBeUndefined();
    expect(dir.entries().map((e) => e.qualified)).toEqual(["epsilon:solo-two"]);
  });
});

describe("repeated lookup reuses the loaded indexes (TE-0859)", () => {
  it("entries, get and match never rescan and never duplicate", () => {
    const dir = directory("alpha", "beta", "gamma");
    const spy = vi.spyOn(Index, "load");
    try {
      const first = dir.entries().map((e) => e.qualified);
      const second = dir.entries().map((e) => e.qualified);
      dir.get("alpha:sim");
      dir.match("sim");
      dir.count();
      expect(second).toEqual(first);
      expect(new Set(first).size).toBe(first.length);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});

describe("LinkedWorkspaces carries the directory (TE-0859)", () => {
  it("a links: entry that names a registered workspace reuses its live index", async () => {
    const alpha = fixtures.get("alpha")!;
    const beta = fixtures.get("beta")!;
    const spy = vi.spyOn(Index, "load");
    let lw: LinkedWorkspaces;
    try {
      lw = await LinkedWorkspaces.load(alpha.ws, home, known());
      // the registered link resolved without a second Index.load scan
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
    expect(lw.index("beta")).toBe(beta.store.idx);
    // the provider stays live across a store reindex
    const before = lw.index("beta");
    await beta.store.reindex();
    expect(lw.index("beta")).toBe(beta.store.idx);
    expect(lw.index("beta")).not.toBe(before);
    // the missing link is still a finding, not a crash
    expect(lw.missing()).toEqual(["ghost"]);
    // the directory sees every registered workspace, including alpha itself
    const quals = lw.appDirectory.entries().map((e) => e.qualified);
    expect(quals).toContain("alpha:sim");
    expect(quals).toContain("beta:sim-renamed");
    expect(quals.some((q) => q.startsWith("gamma:"))).toBe(false);
  });
});

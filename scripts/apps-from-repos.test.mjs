// scripts/apps-from-repos.test.mjs — vitest for the App generator.
// Runs the script against a fixture task folder in a temp dir and checks
// the generated apps/*.app.md: one doc per repos-glob repo, deployment
// names resolved or placeheld, and — the acceptance item — a field the
// human changed survives a second run.
//
//   npx vitest run scripts/apps-from-repos.test.mjs

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import YAML from "yaml";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "apps-from-repos.mjs");

let root; // fixture task folder
let repos; // fixture repos root (repos/* glob target)

const write = (p, text) => {
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, text);
};

/** A git checkout the repos glob will pick up (.git dir + layout files). */
function fakeRepo(name, files) {
  const dir = join(repos, name);
  mkdirSync(join(dir, ".git"), { recursive: true });
  for (const [rel, content] of Object.entries(files)) write(join(dir, rel), content);
  return dir;
}

const run = (...extra) =>
  execFileSync("node", [SCRIPT, "--root", root, ...extra], { encoding: "utf8" });

const appDoc = (id) => {
  const p = join(root, "apps", `${id}.app.md`);
  if (!existsSync(p)) return null;
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(readFileSync(p, "utf8"));
  return m ? { meta: YAML.parse(m[1]), body: m[2] } : null;
};

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "apps-from-repos-"));
  repos = join(root, "repos");
  write(
    join(root, ".teamengage", "workspace.yaml"),
    YAML.stringify({
      repos: ["repos/*"],
      targets: {
        "alpha-main": { app: "de_mod_a", machine: "alpha", probe: "/opt/stack/de_mod_a" },
      },
    }),
  );
  // a module repo: own config name + CMake binary + prefix-swap alias
  fakeRepo("droneengage_mod_a", {
    "de_mod_a.config.module.json": "{}",
    "CMakeLists.txt": "add_executable(de_mod_a src/main.cpp)\n",
    "build.sh": "#!/bin/sh\n",
  });
  // a rust server repo claiming the same alias weakly (de_comm.local)
  fakeRepo("droneengage_box", {
    "Cargo.toml": '[package]\nname = "droneengage_box"\n[[bin]]\nname = "boxd"\n',
    "de_comm.local": "{}",
  });
  // the comm module repo claiming de_comm strongly
  fakeRepo("droneengage_comm", {
    "de_comm.config.module.json": "{}",
    "CMakeLists.txt": "add_executable(de_comm src/comm.cpp)\n",
  });
  write(
    join(root, "machines", "alpha.machine.md"),
    `---\nid: alpha\napps:\n  - { name: de_mod_a, path: /opt/stack/de_mod_a, port: 9001 }\n  - { name: ghost_app, path: /srv/ghost }\n---\nA machine.\n`,
  );
  write(
    join(root, "apps", "aliases.yaml"),
    YAML.stringify({ aliases: { renamed_thing: "droneengage_mod_a" } }),
  );
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("apps-from-repos", () => {
  it("writes one App doc per repos-glob repo and resolves deployment names", () => {
    run();
    for (const id of ["droneengage_mod_a", "droneengage_box", "droneengage_comm"]) {
      const doc = appDoc(id);
      expect(doc, id).not.toBeNull();
      expect(doc.meta.id).toBe(id);
      expect(doc.meta.repo).toBe(id);
    }
    // the module repo guessed its kind, aliases and build
    const mod = appDoc("droneengage_mod_a");
    expect(mod.meta.kind).toBe("module");
    expect(mod.meta.aliases).toContain("de_mod_a");
    expect(mod.meta.build).toBe("./build.sh");
    // the weak de_comm claim lost to the strong config name
    expect(appDoc("droneengage_box").meta.aliases ?? []).not.toContain("de_comm");
    expect(appDoc("droneengage_comm").meta.aliases).toContain("de_comm");
    // machine entries and targets land in the generated block
    expect(mod.body).toContain("**alpha** — name `de_mod_a` at `/opt/stack/de_mod_a`");
    expect(mod.body).toContain("Targets: `alpha-main`");
    // a name matching no repo gets a placeholder doc that owns it
    const ghost = appDoc("ghost_app");
    expect(ghost).not.toBeNull();
    expect(ghost.body).toContain("placeholder");
    // the forced alias from aliases.yaml is on the App
    expect(mod.meta.aliases).toContain("renamed_thing");
  });

  it("keeps a human-changed field on a second run", () => {
    run();
    const file = join(root, "apps", "droneengage_mod_a.app.md");
    const first = readFileSync(file, "utf8");
    const edited = first.replace(/^title: droneengage_mod_a$/m, "title: The A module");
    expect(edited).not.toBe(first);
    writeFileSync(file, edited);
    run();
    const doc = appDoc("droneengage_mod_a");
    expect(doc.meta.title).toBe("The A module"); // human value kept
    expect(doc.meta.kind).toBe("module"); // untouched fields still generated
  });

  it("keeps a hand-set skill field on a rerun (TE-0785)", () => {
    run();
    const file = join(root, "apps", "droneengage_mod_a.app.md");
    const first = readFileSync(file, "utf8");
    expect(first).not.toContain("skill:");
    writeFileSync(file, first.replace(/^kind: module$/m, "$&\nskill: de-cpp-engineer"));
    run();
    expect(appDoc("droneengage_mod_a").meta.skill).toBe("de-cpp-engineer");
    // and a second rerun still keeps it — the field is not generated
    run();
    expect(appDoc("droneengage_mod_a").meta.skill).toBe("de-cpp-engineer");
  });

  it("keeps a hand-set owner line on a rerun (TE-0888)", () => {
    run();
    const file = join(root, "apps", "droneengage_mod_a.app.md");
    const first = readFileSync(file, "utf8");
    expect(first).not.toContain("owner:");
    writeFileSync(file, first.replace(/^kind: module$/m, "$&\nowner: teamengage_os"));
    run();
    expect(appDoc("droneengage_mod_a").meta.owner).toBe("teamengage_os");
    // and a second rerun still keeps it — the field is not generated
    run();
    expect(appDoc("droneengage_mod_a").meta.owner).toBe("teamengage_os");
  });

  it("carries an owner declared in aliases.yaml (TE-0888)", () => {
    writeFileSync(
      join(root, "apps", "aliases.yaml"),
      YAML.stringify({
        aliases: { renamed_thing: "droneengage_mod_a" },
        apps: { foreign_tool: { kind: "tool", owner: "de_tasks" } },
      }),
    );
    run();
    const doc = appDoc("foreign_tool");
    expect(doc).not.toBeNull();
    expect(doc.meta.owner).toBe("de_tasks");
    // the generated baseline holds it — an untouched rerun refreshes, keeps
    run();
    expect(appDoc("foreign_tool").meta.owner).toBe("de_tasks");
    writeFileSync(
      join(root, "apps", "aliases.yaml"),
      YAML.stringify({ aliases: { renamed_thing: "droneengage_mod_a" } }),
    );
  });

  it("merges set fields: human additions kept, human removals honoured", () => {
    run();
    const file = join(root, "apps", "droneengage_mod_a.app.md");
    const doc = appDoc("droneengage_mod_a");
    const aliases = [...doc.meta.aliases, "human_alias"].filter((a) => a !== "de_mod_a");
    writeFileSync(
      file,
      readFileSync(file, "utf8").replace(
        /^aliases:\n(?: {2}- .*\n)*/m,
        `aliases:\n${aliases.map((a) => `  - ${a}\n`).join("")}`,
      ),
    );
    run();
    const after = appDoc("droneengage_mod_a").meta.aliases;
    expect(after).toContain("human_alias"); // addition kept
    expect(after).not.toContain("de_mod_a"); // removal honoured
    expect(after).toContain("renamed_thing"); // generated members stay
  });
});

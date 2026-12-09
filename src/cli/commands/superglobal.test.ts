import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import YAML from "yaml";
import { superglobalCmd } from "./superglobal.js";
import { loadMachines, machineFindings, splitFrontmatter } from "../../core/ops/machine.js";

/**
 * TE-0671 / GLOBAL-WORKSPACE §5: `te superglobal import` merges the
 * machines/ copies of every project workspace into the superglobal
 * workspace — dry run prints the differing fields and writes nothing;
 * --apply writes one base per machine plus per-project overlays, moves
 * ad hoc trans lines and .agents.md, sets machine_merge, validates and
 * commits each repo. It refuses while a plans repo has uncommitted
 * changes.
 */

let home: string;
let sgRoot: string;
let projA: string;
let projB: string;

const git = (cwd: string, args: string[]) =>
  execFileSync("git", args, { cwd, env: process.env, stdio: "pipe" }).toString();

const writeFile = (path: string, text: string) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
};

const machineMd = (fields: Record<string, unknown>, body = "") =>
  `---\n${YAML.stringify(fields).trimEnd()}\n---\n${body ? `${body}\n` : ""}`;

const writeMachine = (root: string, id: string, fields: Record<string, unknown>, body = "") =>
  writeFile(join(root, "machines", `${id}.machine.md`), machineMd(fields, body));

const writeWorkspaceYaml = (root: string, yaml: string, atRoot = false) => {
  const dir = atRoot ? root : join(root, ".teamengage");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "workspace.yaml"), yaml);
};

/** a clean git repo holding the workspace's tracked files */
const initRepo = (root: string) => {
  git(root, ["init", "-b", "main"]);
  writeFile(join(root, ".gitignore"), "*.local\n");
  git(root, ["add", "-A"]);
  git(root, ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"]);
};

const projectYaml = (name: string, prefix: string) =>
  `name: ${name}\nprefix: ${prefix}\npacks: [ops]\nsync: manual\n`;

const dtA = {
  id: "mhefny-dt",
  title: "mhefny desktop",
  host: "dt-a.local",
  tier: "dev",
  roles: ["runner"],
  ssh: { user: "mhefny" },
  apps: [{ name: "app-a", role: "run" }],
  rules: ["shared rule", "proj-a rule"],
  edges: [
    { kind: "deploy", to: "peer/svc", repo: "/x" },
    { kind: "sync", to: "peer", note: "note-a" },
  ],
};

const dtB = {
  id: "mhefny-dt",
  title: "mhefny desktop",
  host: "dt-b.local",
  tier: "prod",
  roles: ["build"],
  ssh: { user: "mhefny" },
  apps: [{ name: "app-b", role: "run" }],
  rules: ["shared rule", "proj-b rule"],
  edges: [
    { kind: "deploy", to: "peer/svc", repo: "/y" },
    { kind: "sync", to: "peer", note: "note-b" },
  ],
};

const peer = () => ({
  id: "peer",
  title: "peer box",
  apps: [{ name: "svc" }],
});

const fmOf = (path: string) => {
  const { fm } = splitFrontmatter(readFileSync(path, "utf8"), path);
  return fm as Record<string, unknown>;
};

const machineFindingsFor = (root: string) =>
  machineFindings(loadMachines(root, { home })).filter((f) => f.kind.startsWith("ops_machine"));

const capture = async (fn: () => Promise<number>): Promise<{ code: number; out: string; err: string }> => {
  const out: string[] = [];
  const err: string[] = [];
  const so = process.stdout.write.bind(process.stdout);
  const se = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((c: unknown) => (out.push(String(c)), true)) as typeof process.stdout.write;
  process.stderr.write = ((c: unknown) => (err.push(String(c)), true)) as typeof process.stderr.write;
  try {
    return { code: await fn(), out: out.join(""), err: err.join("") };
  } finally {
    process.stdout.write = so;
    process.stderr.write = se;
  }
};

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "te-sg-home-"));
  sgRoot = join(home, "superglobal");
  projA = join(home, "proj-a");
  projB = join(home, "proj-b");
  for (const [root, yaml, atRoot] of [
    [sgRoot, "name: superglobal\nprefix: SGL\nplans: .\npacks: [ops]\nsync: manual\n", true],
    [projA, projectYaml("proj-a", "PA"), false],
    [projB, projectYaml("proj-b", "PB"), false],
  ] as const) {
    writeWorkspaceYaml(root, yaml, atRoot);
    mkdirSync(join(home, ".teamengage"), { recursive: true });
  }
  writeFile(
    join(home, ".teamengage", "workspaces.yaml"),
    `workspaces:\n  superglobal:\n    root: ${sgRoot}\n    superglobal: true\n  proj-a:\n    root: ${projA}\n  proj-b:\n    root: ${projB}\n`,
  );
  // the fixture: mhefny-dt in both projects (host/tier/roles/edge note differ),
  // peer in both so deploy edges resolve, one trans file and one local file
  for (const [root, fields] of [
    [projA, dtA],
    [projB, dtB],
  ] as const) {
    writeMachine(root, "mhefny-dt", fields, "notes body");
    writeMachine(root, "peer", peer());
  }
  writeFile(
    join(projA, "machines", "mhefny-dt.machine.local"),
    YAML.stringify({ runner: true, env: { FOO: "bar" } }),
  );
  writeFile(
    join(projA, "machines", "mhefny-dt.machine.trans.md"),
    "# mhefny-dt — activity log\n\n### 2026-01-01T00:00:00Z · adhoc · te\nmoved the desk\n### 2026-01-01T01:00:00Z · job deploy-x · te\nran the deploy\n",
  );
  writeFile(join(projA, "machines", "mhefny-dt.agents.md"), "# mhefny-dt agents\n");
  for (const root of [sgRoot, projA, projB]) initRepo(root);
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe("te superglobal import (TE-0671)", () => {
  it("dry run prints the differing fields and changes nothing", async () => {
    const before = readFileSync(join(projA, "machines", "mhefny-dt.machine.md"), "utf8");
    const { code, out } = await capture(() => superglobalCmd(["import"], home));
    expect(code).toBe(0);
    expect(out).toContain("dry run");
    expect(out).toContain("mhefny-dt.host");
    expect(out).toContain("mhefny-dt.tier");
    expect(out).toContain("mhefny-dt.roles");
    expect(out).toContain("mhefny-dt.edge.sync.peer");
    expect(out).toContain("--choose");
    // nothing was written
    expect(readFileSync(join(projA, "machines", "mhefny-dt.machine.md"), "utf8")).toBe(before);
    expect(existsSync(join(sgRoot, "machines", "mhefny-dt.machine.md"))).toBe(false);
  });

  it("--apply with --choose writes the base, the overlays, flags and commits", async () => {
    const { code, out } = await capture(() =>
      superglobalCmd(
        [
          "import",
          "--apply",
          "--choose", "mhefny-dt.host=proj-a",
          "--choose", "mhefny-dt.tier=proj-b",
          "--choose", "mhefny-dt.roles=proj-b",
          "--choose", "mhefny-dt.edge.sync.peer=proj-a",
        ],
        home,
      ),
    );
    expect(code).toBe(0);
    expect(out).toContain("imported");

    // the superglobal base holds the chosen values + the shared rule + the union edge
    const base = fmOf(join(sgRoot, "machines", "mhefny-dt.machine.md"));
    expect(base.host).toBe("dt-a.local");
    expect(base.tier).toBe("prod");
    expect(base.roles).toEqual(["build"]);
    expect(base.rules).toEqual(["shared rule"]);
    const baseEdges = base.edges as Array<Record<string, unknown>>;
    expect(baseEdges).toHaveLength(1);
    expect(baseEdges[0]).toMatchObject({ kind: "sync", to: "peer", note: "note-a" });
    expect(base.apps).toBeUndefined();
    expect(base.ssh).toEqual({ user: "mhefny" });

    // proj-a overlay: apps + own rule + deploy edge; tier/roles differ from base so kept
    const ovA = fmOf(join(projA, "machines", "mhefny-dt.machine.md"));
    expect(ovA.id).toBe("mhefny-dt");
    expect(ovA.apps).toEqual([{ name: "app-a", role: "run" }]);
    expect(ovA.rules).toEqual(["proj-a rule"]);
    expect(ovA.tier).toBe("dev");
    expect(ovA.roles).toEqual(["runner"]);
    expect((ovA.edges as Array<Record<string, unknown>>).map((e) => e.kind)).toEqual(["deploy"]);
    expect(ovA.host).toBeUndefined();

    // proj-b overlay: tier/roles match the base — not repeated
    const ovB = fmOf(join(projB, "machines", "mhefny-dt.machine.md"));
    expect(ovB.apps).toEqual([{ name: "app-b", role: "run" }]);
    expect(ovB.rules).toEqual(["proj-b rule"]);
    expect(ovB.tier).toBeUndefined();
    expect(ovB.roles).toBeUndefined();

    // peer: base is id+title, overlays keep their apps
    const peerBase = fmOf(join(sgRoot, "machines", "peer.machine.md"));
    expect(peerBase.title).toBe("peer box");
    expect(peerBase.apps).toBeUndefined();
    expect(fmOf(join(projA, "machines", "peer.machine.md")).apps).toEqual([{ name: "svc" }]);
    expect(fmOf(join(projB, "machines", "peer.machine.md")).apps).toEqual([{ name: "svc" }]);

    // .machine.local: runner moved to the super side, env stayed
    const sgLocal = YAML.parse(readFileSync(join(sgRoot, "machines", "mhefny-dt.machine.local"), "utf8")) as Record<string, unknown>;
    expect(sgLocal.runner).toBe(true);
    const aLocal = YAML.parse(readFileSync(join(projA, "machines", "mhefny-dt.machine.local"), "utf8")) as Record<string, unknown>;
    expect(aLocal.env).toEqual({ FOO: "bar" });
    expect(aLocal.runner).toBeUndefined();

    // .agents.md moved; trans split — adhoc to super, job stays
    expect(existsSync(join(sgRoot, "machines", "mhefny-dt.agents.md"))).toBe(true);
    expect(existsSync(join(projA, "machines", "mhefny-dt.agents.md"))).toBe(false);
    const sgTrans = readFileSync(join(sgRoot, "machines", "mhefny-dt.machine.trans.md"), "utf8");
    expect(sgTrans).toContain("moved the desk");
    expect(sgTrans).not.toContain("ran the deploy");
    const aTrans = readFileSync(join(projA, "machines", "mhefny-dt.machine.trans.md"), "utf8");
    expect(aTrans).toContain("ran the deploy");
    expect(aTrans).not.toContain("moved the desk");

    // machine_merge flag set in both projects
    expect(readFileSync(join(projA, ".teamengage", "workspace.yaml"), "utf8")).toContain("machine_merge: true");
    expect(readFileSync(join(projB, ".teamengage", "workspace.yaml"), "utf8")).toContain("machine_merge: true");

    // the merged view validates clean and each repo got a commit
    for (const root of [projA, projB, sgRoot]) expect(machineFindingsFor(root)).toEqual([]);
    expect(git(projA, ["log", "--oneline"])).toContain("superglobal import");
    expect(git(sgRoot, ["log", "--oneline"])).toContain("superglobal import");
  });

  it("refuses while a plans repo has uncommitted changes", async () => {
    writeFile(join(projA, "machines", "peer.machine.md"), machineMd(peer(), "dirty edit\n"));
    const { code, out } = await capture(() =>
      superglobalCmd(
        ["import", "--apply", "--choose", "mhefny-dt.host=proj-a", "--choose", "mhefny-dt.tier=proj-b", "--choose", "mhefny-dt.roles=proj-b", "--choose", "mhefny-dt.edge.sync.peer=proj-a"],
        home,
      ),
    );
    expect(code).toBe(1);
    expect(out).toContain("refused");
    expect(out).toContain("uncommitted");
    // nothing was written
    expect(existsSync(join(sgRoot, "machines", "mhefny-dt.machine.md"))).toBe(false);
    expect(fmOf(join(projA, "machines", "mhefny-dt.machine.md")).host).toBe("dt-a.local");
  });

  it("a second --apply is a no-op: base rules stay, no phantom tier, no doubled body", async () => {
    const args = [
      "import", "--apply",
      "--choose", "mhefny-dt.host=proj-a",
      "--choose", "mhefny-dt.tier=proj-b",
      "--choose", "mhefny-dt.roles=proj-b",
      "--choose", "mhefny-dt.edge.sync.peer=proj-a",
    ];
    expect((await capture(() => superglobalCmd(args, home))).code).toBe(0);
    const base1 = fmOf(join(sgRoot, "machines", "mhefny-dt.machine.md"));
    expect(base1.rules).toEqual(["shared rule"]);
    // the overlays' bodies matched the base — they were dropped, not doubled
    expect(readFileSync(join(projA, "machines", "mhefny-dt.machine.md"), "utf8")).not.toContain("notes body");
    expect(readFileSync(join(projB, "machines", "mhefny-dt.machine.md"), "utf8")).not.toContain("notes body");

    const second = await capture(() => superglobalCmd(args, home));
    expect(second.code).toBe(0);
    const base2 = fmOf(join(sgRoot, "machines", "mhefny-dt.machine.md"));
    expect(base2.rules).toEqual(["shared rule"]);
    expect(base2.host).toBe("dt-a.local");
    expect(base2.tier).toBe("prod");
    // proj-b never asserted a tier — the rerun must not stamp "dev" over the base's "prod"
    expect(fmOf(join(projB, "machines", "mhefny-dt.machine.md")).tier).toBeUndefined();
    // proj-a's explicit dev override survives the rerun
    expect(fmOf(join(projA, "machines", "mhefny-dt.machine.md")).tier).toBe("dev");
    for (const root of [projA, projB, sgRoot]) expect(machineFindingsFor(root)).toEqual([]);
  });
});

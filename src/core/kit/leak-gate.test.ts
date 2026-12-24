import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { scanLeakGate } from "./leak-gate.js";
import { kitCmd } from "../../cli/commands/kit.js";

const dirs: string[] = [];

function fixture(): string {
  const dir = mkdtempSync(join(tmpdir(), "te-leak-gate-"));
  dirs.push(dir);
  return dir;
}

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function writeMachine(root: string, name: string, text: string): void {
  write(join(root, "machines", name), text);
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

async function captureOutput(
  fn: () => Promise<number>,
): Promise<{ code: number; text: string; error: string }> {
  const outChunks: string[] = [];
  const errChunks: string[] = [];
  const originalOut = process.stdout.write.bind(process.stdout);
  const originalErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: unknown) => (
    outChunks.push(String(chunk)),
    true
  )) as typeof process.stdout.write;
  process.stderr.write = ((chunk: unknown) => (
    errChunks.push(String(chunk)),
    true
  )) as typeof process.stderr.write;
  try {
    return { code: await fn(), text: outChunks.join(""), error: errChunks.join("") };
  } finally {
    process.stdout.write = originalOut;
    process.stderr.write = originalErr;
  }
}

describe("scanLeakGate", () => {
  it("finds each private shape with file and line", () => {
    const dir = fixture();
    writeFileSync(join(dir, "kit.yaml"), "private_markers: [prv_]\n");
    writeFileSync(
      join(dir, "dirty.txt"),
      [
        "15.235.101.105",
        "rpi5.local",
        "/home/someone/x",
        "a@b.com",
        "ghp_0123456789abcdef0123456789",
        "prv_repo",
      ].join("\n"),
    );

    expect(scanLeakGate(dir, { workspaceDir: dir })).toEqual([
      { file: "dirty.txt", line: 1, rule: "ipv4" },
      { file: "dirty.txt", line: 2, rule: "local_host" },
      { file: "dirty.txt", line: 3, rule: "home_path" },
      { file: "dirty.txt", line: 4, rule: "email" },
      { file: "dirty.txt", line: 5, rule: "github_token" },
      { file: "dirty.txt", line: 6, rule: "private_marker" },
    ]);
  });

  it("ignores loopback and documentation IPv4 addresses", () => {
    const dir = fixture();
    writeFileSync(
      join(dir, "clean.txt"),
      ["127.0.0.1", "192.0.2.1", "198.51.100.24", "203.0.113.8"].join("\n"),
    );

    expect(scanLeakGate(dir)).toEqual([]);
  });

  it("matches an IPv4 address before a sentence-final dot and refuses five-part numbers", () => {
    const dir = fixture();
    writeFileSync(
      join(dir, "content.txt"),
      ["The server is 15.235.101.105.", "The version is 1.2.3.4.5."].join("\n"),
    );

    expect(scanLeakGate(dir)).toEqual([{ file: "content.txt", line: 1, rule: "ipv4" }]);
  });

  it("reports symbolic links instead of skipping them", () => {
    const dir = fixture();
    symlinkSync("/home/someone/secret", join(dir, "link.txt"));

    expect(scanLeakGate(dir)).toEqual([{ file: "link.txt", line: 0, rule: "symlink" }]);
  });

  it("does not treat a local file suffix as a local host", () => {
    const dir = fixture();
    writeFileSync(
      join(dir, "content.txt"),
      [".claude/settings.local.json", "Use rpi5.local.", "settings.local."].join("\n"),
    );

    expect(scanLeakGate(dir)).toEqual([
      { file: "content.txt", line: 2, rule: "local_host" },
      { file: "content.txt", line: 3, rule: "local_host" },
    ]);
  });

  it("finds machine ids and hosts from the workspace machines folder", () => {
    const dir = fixture();
    writeMachine(
      dir,
      "builder.machine.md",
      "---\nid: builder\nhost: builder.internal\nhostnames: [mirror.internal]\n---\nnotes\n",
    );
    writeFileSync(
      join(dir, "content.txt"),
      ["builder", "builder.internal", "mirror.internal"].join("\n"),
    );

    expect(scanLeakGate(dir, { workspaceDir: dir })).toEqual([
      { file: "content.txt", line: 1, rule: "machine_id" },
      { file: "content.txt", line: 2, rule: "machine_host" },
      { file: "content.txt", line: 3, rule: "machine_host" },
    ]);
  });

  it("matches machine names before sentence-final dots", () => {
    const dir = fixture();
    writeMachine(
      dir,
      "builder.machine.md",
      "---\nid: builder\nhost: builder.internal\n---\nnotes\n",
    );
    writeFileSync(
      join(dir, "content.txt"),
      [
        "Deploy to builder.internal.",
        "Log in to builder.",
        "builder.internalx",
        "builder.internal.foo",
      ].join("\n"),
    );

    expect(scanLeakGate(dir, { workspaceDir: dir })).toEqual([
      { file: "content.txt", line: 1, rule: "machine_host" },
      { file: "content.txt", line: 2, rule: "machine_id" },
    ]);
  });

  it("scans copied reference files unless the caller names the folder as its workspace", () => {
    const dir = fixture();
    writeMachine(dir, "x.machine.md", "---\nid: x\nhost: 15.235.101.105\n---\nnotes\n");

    const strictHits = scanLeakGate(dir);
    expect(strictHits).toContainEqual({ file: "machines/x.machine.md", line: 3, rule: "ipv4" });
    expect(scanLeakGate(dir, { workspaceDir: dir })).toEqual([]);
  });

  it("fails closed when kit.yaml or a machine file is invalid", () => {
    const badYaml = fixture();
    writeFileSync(join(badYaml, "kit.yaml"), "private_markers: [\n");
    expect(() => scanLeakGate(badYaml)).toThrow(/kit\.yaml: invalid YAML/);

    const badMarkers = fixture();
    writeFileSync(join(badMarkers, "kit.yaml"), "private_markers: prv_\n");
    expect(() => scanLeakGate(badMarkers)).toThrow(/private_markers must be a list of strings/);

    const badMachine = fixture();
    writeMachine(badMachine, "broken.machine.md", "---\nid: broken\nhost: [broken\n---\n");
    expect(() => scanLeakGate(badMachine)).toThrow(/machines\/broken\.machine\.md/);

    const badSchema = fixture();
    writeMachine(
      badSchema,
      "schema.machine.md",
      "---\nid: schema\nhostnames: mirror.internal\n---\n",
    );
    expect(() => scanLeakGate(badSchema)).toThrow(/machines\/schema\.machine\.md/);
  });

  it("uses merged machine hosts from the superglobal workspace", () => {
    const home = fixture();
    const superglobal = join(home, "superglobal");
    const project = join(home, "project");
    const output = fixture();
    write(
      join(superglobal, "workspace.yaml"),
      "name: superglobal\nprefix: SGL\nplans: .\nsync: manual\npacks: [ops]\n",
    );
    writeMachine(superglobal, "site.machine.md", "---\nid: site\nhost: teamengage.online\n---\n");
    write(
      join(project, ".teamengage", "workspace.yaml"),
      "name: project\nprefix: P\nmachine_merge: true\npacks: [ops]\nsync: manual\n",
    );
    writeMachine(project, "site.machine.md", "---\nid: site\n---\n");
    write(
      join(home, ".teamengage", "workspaces.yaml"),
      `workspaces:\n  superglobal:\n    root: ${superglobal}\n    superglobal: true\n  project:\n    root: ${project}\n`,
    );
    writeFileSync(join(output, "export.txt"), "mirror at teamengage.online\n");

    expect(scanLeakGate(output, { workspaceDir: project, home })).toEqual([
      { file: "export.txt", line: 1, rule: "machine_host" },
    ]);
  });

  it("checks file and folder names for private markers and machine names", () => {
    const dir = fixture();
    writeFileSync(join(dir, "kit.yaml"), "private_markers: [prv_]\n");
    writeMachine(
      dir,
      "builder.machine.md",
      "---\nid: builder\nhost: mirror.internal\n---\nnotes\n",
    );
    mkdirSync(join(dir, "builder"));
    writeFileSync(join(dir, "builder.txt"), "public\n");
    mkdirSync(join(dir, "mirror.internal"));
    writeFileSync(join(dir, "mirror.internal.md"), "public\n");
    writeFileSync(join(dir, "notes-prv_repo.txt"), "public\n");
    mkdirSync(join(dir, "prv_repo"));

    expect(scanLeakGate(dir, { workspaceDir: dir })).toEqual([
      { file: "builder", line: 0, rule: "machine_id" },
      { file: "builder.txt", line: 0, rule: "machine_id" },
      { file: "mirror.internal", line: 0, rule: "machine_host" },
      { file: "mirror.internal.md", line: 0, rule: "machine_host" },
      { file: "notes-prv_repo.txt", line: 0, rule: "private_marker" },
      { file: "prv_repo", line: 0, rule: "private_marker" },
    ]);
  });

  it("scans an export folder against a separate reference workspace", () => {
    const workspace = fixture();
    const output = fixture();
    writeMachine(
      workspace,
      "builder.machine.md",
      "---\nid: builder\nhost: builder.internal\n---\nnotes\n",
    );
    writeFileSync(join(output, "export.txt"), "built on builder.internal\n");

    expect(scanLeakGate(output, { workspaceDir: workspace })).toEqual([
      { file: "export.txt", line: 1, rule: "machine_host" },
    ]);
  });

  it("te kit check exits 0 for a clean folder and 1 with file:line:rule hits", async () => {
    const clean = fixture();
    writeFileSync(join(clean, "clean.txt"), "public text\n");
    const dirty = fixture();
    writeFileSync(join(dirty, "dirty.txt"), "15.235.101.105\na@b.com\n");

    const cleanRun = await captureOutput(() => kitCmd(["check", clean]));
    expect(cleanRun.code).toBe(0);
    expect(cleanRun.text).toBe(`${clean}: clean\n`);

    const dirtyRun = await captureOutput(() => kitCmd(["check", dirty]));
    expect(dirtyRun.code).toBe(1);
    expect(dirtyRun.text).toBe("dirty.txt:1:ipv4\ndirty.txt:2:email\n");

    const reference = fixture();
    writeMachine(
      reference,
      "builder.machine.md",
      "---\nid: builder\nhost: builder.internal\n---\n",
    );
    const exported = fixture();
    writeFileSync(join(exported, "export.txt"), "built on builder.internal\n");
    const referenceRun = await captureOutput(() =>
      kitCmd(["check", exported, "--workspace", reference]),
    );
    expect(referenceRun.code).toBe(1);
    expect(referenceRun.text).toBe("export.txt:1:machine_host\n");
  });

  it("te kit check exits 2 for invalid reference input and unknown options", async () => {
    const badKit = fixture();
    writeFileSync(join(badKit, "kit.yaml"), "private_markers: prv_\n");
    const badMachine = fixture();
    writeMachine(badMachine, "broken.machine.md", "---\nid: broken\nhost: [broken\n---\n");

    for (const folder of [badKit, badMachine]) {
      const run = await captureOutput(() => kitCmd(["check", folder]));
      expect(run.code).toBe(2);
      expect(run.error).toContain("te kit check:");
    }

    const unknown = await captureOutput(() => kitCmd(["check", badKit, "--workspace=/tmp/x"]));
    expect(unknown.code).toBe(2);
    expect(unknown.error).toContain("unknown option: --workspace=/tmp/x");
  });
});

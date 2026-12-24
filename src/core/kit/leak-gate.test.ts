import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scanLeakGate } from "./leak-gate.js";
import { kitCmd } from "../../cli/commands/kit.js";

const dirs: string[] = [];

function fixture(): string {
  const dir = mkdtempSync(join(tmpdir(), "te-leak-gate-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

async function captureStdout(fn: () => Promise<number>): Promise<{ code: number; text: string }> {
  const chunks: string[] = [];
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: unknown) => (
    chunks.push(String(chunk)),
    true
  )) as typeof process.stdout.write;
  try {
    return { code: await fn(), text: chunks.join("") };
  } finally {
    process.stdout.write = original;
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

    expect(scanLeakGate(dir)).toEqual([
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

  it("finds machine ids and hosts from the workspace machines folder", () => {
    const dir = fixture();
    mkdirSync(join(dir, "machines"), { recursive: true });
    writeFileSync(
      join(dir, "machines", "builder.machine.md"),
      "---\nid: builder\nhost: builder.internal\nhostnames: [mirror.internal]\n---\nnotes\n",
    );
    writeFileSync(
      join(dir, "content.txt"),
      ["builder", "builder.internal", "mirror.internal"].join("\n"),
    );

    expect(scanLeakGate(dir)).toEqual([
      { file: "content.txt", line: 1, rule: "machine_id" },
      { file: "content.txt", line: 2, rule: "machine_host" },
      { file: "content.txt", line: 3, rule: "machine_host" },
    ]);
  });

  it("scans an export folder against a separate reference workspace", () => {
    const workspace = fixture();
    const output = fixture();
    mkdirSync(join(workspace, "machines"), { recursive: true });
    writeFileSync(
      join(workspace, "machines", "builder.machine.md"),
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

    const cleanRun = await captureStdout(() => kitCmd(["check", clean]));
    expect(cleanRun.code).toBe(0);
    expect(cleanRun.text).toBe(`${clean}: clean\n`);

    const dirtyRun = await captureStdout(() => kitCmd(["check", dirty]));
    expect(dirtyRun.code).toBe(1);
    expect(dirtyRun.text).toBe("dirty.txt:1:ipv4\ndirty.txt:2:email\n");

    const reference = fixture();
    mkdirSync(join(reference, "machines"), { recursive: true });
    writeFileSync(
      join(reference, "machines", "builder.machine.md"),
      "---\nid: builder\nhost: builder.internal\n---\n",
    );
    const exported = fixture();
    writeFileSync(join(exported, "export.txt"), "built on builder.internal\n");
    const referenceRun = await captureStdout(() =>
      kitCmd(["check", exported, "--workspace", reference]),
    );
    expect(referenceRun.code).toBe(1);
    expect(referenceRun.text).toBe("export.txt:1:machine_host\n");
  });
});

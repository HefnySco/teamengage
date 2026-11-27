import { describe, it, expect } from "vitest";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");

describe("scaffold", () => {
  it("package.json declares ESM, node>=22 and the te/teamengage bins", () => {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
      type: string;
      version: string;
      engines: { node: string };
      bin: Record<string, string>;
    };
    expect(pkg.type).toBe("module");
    expect(pkg.engines.node).toBe(">=22");
    expect(pkg.bin.te).toBeDefined();
    expect(pkg.bin.teamengage).toBeDefined();
    expect(pkg.bin.teamengaged).toBeDefined();
    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+/);
  });

  it("module folders exist", () => {
    for (const d of ["core", "daemon", "mcp", "cli"]) {
      expect(existsSync(join(root, "src", d, "index.ts")), `src/${d}`).toBe(true);
    }
    expect(existsSync(join(root, "web"))).toBe(true);
  });
});

/**
 * `te help` / `te help all` (TE-0266): help is the map of the CLI — a command
 * in the dispatch switch with no usage row is invisible to the human. main()
 * runs on import, so this reads the source like the ops-floor css scan does:
 * the USAGE/ USAGE_ALL literals and the `case` labels of the switch.
 */

const src = readFileSync(join(here, "main.ts"), "utf8");

const template = (name: string) => {
  const m = new RegExp(`const ${name} = \`([\\s\\S]*?)\`;`).exec(src);
  expect(m, `${name} literal not found in main.ts`).not.toBeNull();
  return m![1];
};
const USAGE = template("USAGE");
const USAGE_ALL = template("USAGE_ALL");
const cases = [...src.matchAll(/^\s+case "([^"]+)"/gm)].map((m) => m[1]);

describe("te help", () => {
  it("no args or --help prints the short usage, which names the loop commands", () => {
    expect(src).toContain("args.length === 0");
    expect(src).toContain('args.includes("--help")');
    expect(src).toContain("printUsage(USAGE)");
    for (const cmd of ["te run", "te wait", "te status", "te approve", "te answer", "te accept", "te reject", "te help all"]) {
      expect(USAGE, `USAGE misses '${cmd}'`).toContain(cmd);
    }
  });

  it("te help all prints USAGE_ALL — every dispatched command has a usage row", () => {
    expect(src).toContain('rest[0] === "all" ? USAGE_ALL : USAGE');
    expect(cases.length).toBeGreaterThan(50);
    for (const c of cases) {
      expect(USAGE_ALL, `USAGE_ALL has no row for '${c}'`).toMatch(new RegExp(`\\b${c}\\b`));
    }
  });

  it("an unknown command prints the short usage and exits 2", () => {
    const def = /default:([\s\S]*?)\n {2}\}\n\}/.exec(src);
    expect(def, "default case not found").not.toBeNull();
    expect(def![1]).toContain("unknown command");
    expect(def![1]).toContain("process.stdout.write(USAGE)");
    expect(def![1]).toContain("return 2");
  });
});

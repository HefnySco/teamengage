import { describe, it, expect, afterAll } from "vitest";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import {
  detectClient,
  detectClients,
  formatDetectionReport,
  foundClients,
  setupPreview,
} from "./detect.js";
import { CLIENT_REGISTRY, normalizeClientName, registryEntry, resolveClient } from "./registry.js";
import { KNOWN_CLIENT_IDS, type SetupEnv } from "./types.js";

/** every fixture home is a fresh tmp dir — never the real one, never user data */
const homes: string[] = [];
function tmpHome(prefix = "te-setup-detect-"): string {
  const home = mkdtempSync(join(tmpdir(), prefix));
  homes.push(home);
  return home;
}
afterAll(() => {
  for (const home of homes) rmSync(home, { recursive: true, force: true });
});

function seedCmd(binDir: string, name: string): void {
  mkdirSync(binDir, { recursive: true });
  const p = join(binDir, name);
  writeFileSync(p, "#!/bin/sh\nexit 0\n");
  chmodSync(p, 0o755);
}

function seedFile(base: string, rel: string, content = "{}\n"): string {
  const p = join(base, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content);
  return p;
}

/** every path under root, relative — the "detection writes nothing" snapshot */
function treeSnapshot(root: string): string[] {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .map((e) => join(relative(root, e.parentPath), e.name))
    .sort();
}

const entry = (id: string) => {
  const e = registryEntry(id);
  if (e === undefined) throw new Error(`no registry entry for ${id}`);
  return e;
};

describe("detection over a fixture home", () => {
  it("reports every client absent in an empty home and writes nothing", () => {
    const home = tmpHome();
    const env: SetupEnv = { home };
    const before = treeSnapshot(home);
    const detections = detectClients(env, { pathDirs: [] });
    for (const d of detections) {
      expect(d.host, d.client).toBe("absent");
      expect(d.hits, d.client).toHaveLength(0);
      expect(d.ambiguous, d.client).toBeUndefined();
    }
    expect(foundClients(detections)).toHaveLength(0);
    expect(treeSnapshot(home)).toEqual(before);
  });

  it("finds several clients at once and leaves the others absent", () => {
    const home = tmpHome();
    const bin = join(home, "bin");
    seedCmd(bin, "claude");
    seedFile(home, ".claude.json");
    seedCmd(bin, "cursor");
    seedFile(home, ".cursor/mcp.json");
    seedFile(home, ".config/devin/mcp_config.json");
    const env: SetupEnv = { home };

    const detections = detectClients(env, { pathDirs: [bin] });
    const byId = new Map(detections.map((d) => [d.client, d]));

    expect(byId.get("claude-code")!.host).toBe("installed");
    expect(byId.get("claude-code")!.hits.some((h) => h.kind === "command")).toBe(true);
    expect(byId.get("cursor")!.host).toBe("installed");
    expect(byId.get("devin")!.host).toBe("installed");
    // .config/devin is a shared marker for Windsurf — found but unproven
    expect(byId.get("windsurf")!.host).toBe("partial");
    expect(byId.get("windsurf")!.ambiguous).toContain("Devin CLI");
    for (const id of [
      "antigravity",
      "vscode-copilot",
      "gemini-cli",
      "codex",
      "opencode",
      "cline",
      "roo-code",
    ]) {
      expect(byId.get(id)!.host, id).toBe("absent");
    }
    expect(
      foundClients(detections)
        .map((d) => d.client)
        .sort(),
    ).toEqual(["claude-code", "cursor", "devin", "windsurf"]);
    expect(treeSnapshot(home)).toContain(join(".cursor", "mcp.json"));
  });

  it("marks stale markers partial — an empty file, an empty dir, a dangling link", () => {
    const home = tmpHome();
    seedFile(home, ".gemini/settings.json", ""); // zero bytes
    mkdirSync(join(home, ".cursor"), { recursive: true }); // empty dir
    mkdirSync(join(home, ".copilot"), { recursive: true });
    symlinkSync(join(home, "missing-target"), join(home, ".copilot", "mcp-config.json"));

    const env: SetupEnv = { home };
    const opts = { pathDirs: [] };

    const gemini = detectClient(env, entry("gemini-cli"), opts);
    expect(gemini.host).toBe("partial");
    expect(gemini.hits[0].detail).toContain("stale: empty file");

    const cursor = detectClient(env, entry("cursor"), opts);
    expect(cursor.host).toBe("partial");
    expect(cursor.hits[0].detail).toContain("stale: empty dir");

    const copilot = detectClient(env, entry("vscode-copilot"), opts);
    expect(copilot.host).toBe("partial");
    expect(copilot.hits.map((h) => h.detail).join()).toContain("stale: dangling link");
  });

  it("finds an editor and an extension that have no command on PATH", () => {
    const home = tmpHome();
    // cursor installed but `cursor` not on PATH — its config dir proves it
    seedFile(home, ".cursor/mcp.json");
    // VS Code present with the Copilot extension, no `code` on PATH
    seedFile(home, ".vscode/extensions/github.copilot-3.1.0/package.json");

    const env: SetupEnv = { home };
    const opts = { pathDirs: [] };

    const cursor = detectClient(env, entry("cursor"), opts);
    expect(cursor.host).toBe("installed");
    expect(cursor.hits.every((h) => h.kind !== "command")).toBe(true);

    const copilot = detectClient(env, entry("vscode-copilot"), opts);
    expect(copilot.host).toBe("installed");
    expect(
      copilot.hits.some(
        (h) => h.kind === "extension" && h.detail!.includes("github.copilot-3.1.0"),
      ),
    ).toBe(true);
    expect(copilot.hits.every((h) => h.kind !== "command")).toBe(true);
  });

  it("separates the editor install from the agent extension", () => {
    const home = tmpHome();
    // VS Code itself present, but no Copilot extension — the client is unproven
    seedFile(home, ".vscode/extensions/other.publisher-1.0.0/package.json");
    seedCmd(join(home, "bin"), "code");
    const env: SetupEnv = { home };

    const copilot = detectClient(env, entry("vscode-copilot"), { pathDirs: [join(home, "bin")] });
    expect(copilot.host).toBe("partial");
    expect(copilot.hits.some((h) => h.kind === "extension")).toBe(false);
    expect(copilot.hits.map((h) => h.detail).join()).toContain("VS Code command");
  });

  it("reports shared and split install markers as ambiguous", () => {
    const home = tmpHome();
    // only Devin's shared config — Windsurf is unproven
    seedFile(home, ".config/devin/mcp_config.json");
    const env: SetupEnv = { home };
    const opts = { pathDirs: [] };

    const devin = detectClient(env, entry("devin"), opts);
    expect(devin.host).toBe("installed");

    const windsurf = detectClient(env, entry("windsurf"), opts);
    expect(windsurf.host).toBe("partial");
    expect(windsurf.ambiguous).toContain("shared with the Devin CLI");

    // `agy` alone could be the Antigravity CLI — the IDE is unproven
    const home2 = tmpHome();
    const bin2 = join(home2, "bin");
    seedCmd(bin2, "agy");
    const agy = detectClient({ home: home2 }, entry("antigravity"), { pathDirs: [bin2] });
    expect(agy.host).toBe("partial");
    expect(agy.ambiguous).toContain("Antigravity CLI");

    // two install roots → could be two installs
    const home3 = tmpHome();
    seedFile(home3, ".config/devin/mcp_config.json");
    seedFile(home3, ".codeium/windsurf/mcp_config.json");
    seedCmd(join(home3, "bin"), "windsurf");
    const both = detectClient({ home: home3 }, entry("windsurf"), {
      pathDirs: [join(home3, "bin")],
    });
    expect(both.host).toBe("installed");
    expect(both.ambiguous).toContain("two installs");
  });
});

describe("client name resolution", () => {
  it("accepts mixed-case names and aliases", () => {
    for (const [input, id] of [
      ["VS Code", "vscode-copilot"],
      ["VSCODE-COPILOT", "vscode-copilot"],
      ["Claude-Code", "claude-code"],
      ["CLAUDE", "claude-code"],
      ["Devin", "devin"],
      ["WINDSURF", "windsurf"],
      ["OpenCode", "opencode"],
      ["Roo Code", "roo-code"],
      ["AGY", "antigravity"],
      ["Google Antigravity", "antigravity"],
    ] as const) {
      const r = resolveClient(input);
      expect(r.kind, input).toBe("ok");
      if (r.kind === "ok") expect(r.entry.record.id, input).toBe(id);
    }
  });

  it("reports ambiguous matches with their candidates", () => {
    const r = resolveClient("open");
    expect(r.kind).toBe("ambiguous");
    if (r.kind === "ambiguous") {
      expect(r.matches.map((e) => e.record.id).sort()).toEqual(["codex", "opencode"]);
    }
  });

  it("answers unknown for a name nothing matches", () => {
    const r = resolveClient("emacs");
    expect(r.kind).toBe("unknown");
  });

  it("resolves every known client id", () => {
    for (const id of KNOWN_CLIENT_IDS) {
      const r = resolveClient(id);
      expect(r.kind, id).toBe("ok");
      if (r.kind === "ok") expect(r.entry.record.id).toBe(id);
    }
  });

  it("allows explicit selection of a client detection missed", () => {
    const home = tmpHome();
    const env: SetupEnv = { home };
    const detection = detectClient(env, entry("cursor"), { pathDirs: [] });
    expect(detection.host).toBe("absent");
    const r = resolveClient("cursor");
    expect(r.kind).toBe("ok");
    if (r.kind === "ok") {
      const preview = setupPreview(env, r.entry, "user", { pathDirs: [] });
      expect(preview.host).toBe("absent");
      expect(preview.paths).toEqual([join(home, ".cursor", "mcp.json")]);
    }
  });

  it("keeps normalized names unique across the registry", () => {
    const seen = new Map<string, string>();
    for (const e of CLIENT_REGISTRY) {
      for (const name of [e.record.id, ...e.aliases]) {
        const n = normalizeClientName(name);
        const prev = seen.get(n);
        expect(
          prev === undefined || prev === e.record.id,
          `${e.record.id}: '${name}' also names ${prev}`,
        ).toBe(true);
        seen.set(n, e.record.id);
      }
    }
  });
});

describe("the read-only setup preview", () => {
  it("names the host, selected scope and intended paths", () => {
    const home = tmpHome();
    const ws = join(home, "ws");
    seedFile(home, ".vscode/extensions/github.copilot-9.9.9/package.json");
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: "/opt/te/bin/te" };

    const preview = setupPreview(env, entry("vscode-copilot"), "workspace", { pathDirs: [] });
    const text = preview.lines.join("\n");
    expect(text).toContain("VS Code + Copilot");
    expect(text).toContain("extension in vscode");
    expect(text).toContain("host: installed");
    expect(text).toContain("scope: workspace");
    expect(text).toContain(join(ws, ".mcp.json"));
    expect(text).toContain('stdio "/opt/te/bin/te mcp"');
    expect(preview.paths).toEqual([join(ws, ".mcp.json")]);
  });

  it("names the user-scope path and the reload step", () => {
    const home = tmpHome();
    const env: SetupEnv = { home };
    const preview = setupPreview(env, entry("gemini-cli"), "user", { pathDirs: [] });
    const text = preview.lines.join("\n");
    expect(text).toContain("scope: user");
    expect(text).toContain(join(home, ".gemini", "settings.json"));
    expect(text).toContain("new session");
  });

  it("says when a scope has no file target and names the client's own command", () => {
    const home = tmpHome();
    const ws = join(home, "ws");
    const env: SetupEnv = { home, workspaceRoot: ws };
    const preview = setupPreview(env, entry("cline"), "workspace", { pathDirs: [] });
    const text = preview.lines.join("\n");
    expect(preview.paths).toEqual([]);
    expect(text).toContain("cline mcp");
  });

  it("never prints unrelated settings or secrets — marker contents are not read", () => {
    const home = tmpHome();
    seedFile(
      home,
      ".copilot/mcp-config.json",
      '{"mcpServers":{"other":{"env":{"TOKEN":"SECRETXYZ"}}}}',
    );
    const env: SetupEnv = { home };
    const detection = detectClient(env, entry("vscode-copilot"), { pathDirs: [] });
    expect(detection.host).toBe("installed");

    const text = [
      ...setupPreview(env, entry("vscode-copilot"), "user", { pathDirs: [] }).lines,
      ...formatDetectionReport(env, detectClients(env, { pathDirs: [] })),
    ].join("\n");
    expect(text).not.toContain("SECRETXYZ");
    expect(text).not.toContain("mcpServers");
    expect(text).toContain("Copilot user MCP config");
  });

  it("keeps fixtures out of the real home", () => {
    for (const home of homes) {
      expect(home.startsWith(tmpdir())).toBe(true);
      expect(home).not.toBe(homedir());
    }
  });
});

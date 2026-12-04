import { mkdtempSync, mkdirSync, writeFileSync, utimesSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { loadWorkspacePacks } from "./load.js";

/**
 * TE-0549 — the workspace pack registry is cached on file mtime+size:
 * findings() asks for it on every inbox request, so an unchanged
 * workspace must not pay the YAML parse again, while an edit, add or
 * delete shows at the next call.
 */

const roots: string[] = [];
let tick = 1_760_000_000_000;

/** writeFileSync plus an explicit mtime bump — same-size edits stay visible to the cache. */
function write(file: string, content: string): void {
  writeFileSync(file, content);
  tick += 5_000;
  const at = new Date(tick);
  utimesSync(file, at, at);
}

function makeWorkspace(packsLine?: string): { wsRoot: string; plansDir: string } {
  const wsRoot = mkdtempSync(join(tmpdir(), "te-packcache-"));
  roots.push(wsRoot);
  const plansDir = join(wsRoot, ".teamengage");
  mkdirSync(plansDir, { recursive: true });
  write(join(plansDir, "workspace.yaml"), `name: ws\nprefix: WS\n${packsLine ?? ""}`);
  return { wsRoot, plansDir };
}

function makePackDir(wsRoot: string, name: string, yaml: string): string {
  const dir = join(wsRoot, "packs", name);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "pack.yaml");
  write(file, yaml);
  return file;
}

const PACK = (version: string) => `name: alpha
version: "${version}"
phases: [draft, ready, done, closed]
statuses:
  - {id: draft, phase: draft}
  - {id: open, phase: ready}
  - {id: achieved, phase: done, terminal: true}
  - {id: dropped, phase: closed, terminal: true, closed_as: dropped}
turn: {human: [draft], agent: [open, achieved, dropped]}
actors: [agent, human]
types:
  - {id: box}
transitions:
  - {action: open, from: [draft], to: open, by: any}
fields:
  title: {kind: string}
`;

const BETA = PACK("0.1.0").replace("name: alpha", "name: beta");

afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

describe("workspace pack cache (TE-0549)", () => {
  it("a second load on unchanged files returns the cached registry — no YAML re-parse", () => {
    const { wsRoot, plansDir } = makeWorkspace("packs: [alpha]\n");
    makePackDir(wsRoot, "alpha", PACK("0.1.0"));

    const first = loadWorkspacePacks(plansDir);
    const second = loadWorkspacePacks(plansDir);
    // a re-parse would build fresh Pack objects — identity proves the cache hit
    expect(second).toBe(first);
    expect(second.packs.get("alpha")).toBe(first.packs.get("alpha"));
    expect(second.packs.get("alpha")!.version).toBe("0.1.0");
  });

  it("an edit to a pack.yaml shows at the next call", () => {
    const { wsRoot, plansDir } = makeWorkspace("packs: [alpha]\n");
    const file = makePackDir(wsRoot, "alpha", PACK("0.1.0"));

    expect(loadWorkspacePacks(plansDir).packs.get("alpha")!.version).toBe("0.1.0");
    write(file, PACK("0.2.0"));
    const reg = loadWorkspacePacks(plansDir);
    expect(reg.packs.get("alpha")!.version).toBe("0.2.0");
  });

  it("a packs: list edit and a new pack file show at the next call", () => {
    const { wsRoot, plansDir } = makeWorkspace("packs: [alpha]\n");
    makePackDir(wsRoot, "alpha", PACK("0.1.0"));

    expect([...loadWorkspacePacks(plansDir).packs.keys()]).toEqual(["alpha"]);
    makePackDir(wsRoot, "beta", BETA);
    write(join(plansDir, "workspace.yaml"), "name: ws\nprefix: WS\npacks: [alpha, beta]\n");
    expect([...loadWorkspacePacks(plansDir).packs.keys()]).toEqual(["alpha", "beta"]);
  });

  it("a deleted pack.yaml is a load error at the next call — never a stale hit", () => {
    const { wsRoot, plansDir } = makeWorkspace("packs: [alpha]\n");
    const file = makePackDir(wsRoot, "alpha", PACK("0.1.0"));

    expect(loadWorkspacePacks(plansDir).packs.get("alpha")!.name).toBe("alpha");
    rmSync(file);
    expect(() => loadWorkspacePacks(plansDir)).toThrow(/pack 'alpha' not found/);
  });
});

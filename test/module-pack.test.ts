import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { modulePackName, resolveModulePackPath } from "../src/core/pack/load.js";

/**
 * TE-0420 — the module pack derives from the workspace primary pack: the
 * first `packs:` name of every registered workspace, read through the
 * home's `.teamengage/workspaces.yaml`. TE_PACK_PATH stays the
 * test/fixture override; no registry or mixed primaries keep the shipped
 * default.
 */

function home(): string {
  return mkdtempSync(join(tmpdir(), "te-modpack-"));
}

function workspace(homeDir: string, name: string, packsLine?: string): string {
  const root = join(homeDir, name);
  mkdirSync(join(root, ".teamengage"), { recursive: true });
  writeFileSync(
    join(root, ".teamengage", "workspace.yaml"),
    `name: ${name}\nprefix: ${name.slice(0, 2).toUpperCase()}\n${packsLine ?? ""}`,
  );
  return root;
}

function register(homeDir: string, roots: Record<string, string>): void {
  mkdirSync(join(homeDir, ".teamengage"), { recursive: true });
  const body = Object.entries(roots)
    .map(([name, root]) => `  ${name}:\n    root: ${root}`)
    .join("\n");
  writeFileSync(join(homeDir, ".teamengage", "workspaces.yaml"), `workspaces:\n${body}\n`);
}

const ENV = process.env.TE_PACK_PATH;
afterEach(() => {
  if (ENV === undefined) delete process.env.TE_PACK_PATH;
  else process.env.TE_PACK_PATH = ENV;
});

describe("the module pack derives from the workspace primary pack (TE-0420)", () => {
  it("a brainstorm-only workspace names brainstorm and resolves the shipped pack", () => {
    const h = home();
    register(h, { bs_ws: workspace(h, "bs_ws", "packs: [brainstorm]\n") });
    expect(modulePackName(h)).toBe("brainstorm");
    expect(resolveModulePackPath(h)).toContain(join("src", "packs", "brainstorm", "pack.yaml"));
  });

  it("a workspace-side pack file resolves under the workspace's packs/ dir", () => {
    const h = home();
    const root = workspace(h, "ws", "packs: [ownpack]\n");
    mkdirSync(join(root, "packs", "ownpack"), { recursive: true });
    writeFileSync(join(root, "packs", "ownpack", "pack.yaml"), "name: ownpack\n");
    register(h, { ws: root });
    expect(modulePackName(h)).toBe("ownpack");
    expect(resolveModulePackPath(h)).toBe(join(root, "packs", "ownpack", "pack.yaml"));
  });

  it("no registry keeps the shipped default", () => {
    const h = home();
    expect(modulePackName(h)).toBe("teamengage");
    expect(resolveModulePackPath(h)).toContain(join("src", "packs", "teamengage", "pack.yaml"));
  });

  it("a workspace with no packs: line keeps the shipped default", () => {
    const h = home();
    register(h, { ws: workspace(h, "ws") });
    expect(modulePackName(h)).toBe("teamengage");
    expect(resolveModulePackPath(h)).toContain(join("src", "packs", "teamengage", "pack.yaml"));
  });

  it("mixed primaries keep the shipped default", () => {
    const h = home();
    register(h, {
      bs_ws: workspace(h, "bs_ws", "packs: [brainstorm]\n"),
      te_ws: workspace(h, "te_ws", "packs: [teamengage]\n"),
    });
    expect(modulePackName(h)).toBe("teamengage");
    expect(resolveModulePackPath(h)).toContain(join("src", "packs", "teamengage", "pack.yaml"));
  });

  it("TE-0669: the superglobal workspace's primary pack does not vote", () => {
    const h = home();
    const sg = join(h, "superglobal");
    mkdirSync(join(sg, ".teamengage"), { recursive: true });
    // superglobal plans live at its root (plans: ".") — the marker skip must
    // read the registry flag, not the layout
    writeFileSync(join(sg, "workspace.yaml"), "name: superglobal\nprefix: SGL\npacks: [ops]\n");
    register(h, { bs_ws: workspace(h, "bs_ws", "packs: [brainstorm]\n") });
    writeFileSync(
      join(h, ".teamengage", "workspaces.yaml"),
      `workspaces:\n  bs_ws:\n    root: ${join(h, "bs_ws")}\n  superglobal:\n    root: ${sg}\n    superglobal: true\n`,
    );
    // without the skip the ops primary would make this "mixed" → teamengage
    expect(modulePackName(h)).toBe("brainstorm");
  });

  it("TE_PACK_PATH stays the override — it beats the workspace primary", () => {
    const h = home();
    register(h, { bs_ws: workspace(h, "bs_ws", "packs: [brainstorm]\n") });
    const env = join("src", "packs", "ops", "pack.yaml");
    process.env.TE_PACK_PATH = env;
    expect(resolveModulePackPath(h)).toBe(env);
  });
});

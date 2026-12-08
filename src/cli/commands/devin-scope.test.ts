import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { mergeScope, scopeGrants, scopeRules, shellAllowRules, SHELL_DENY_RULES } from "./devin-scope.js";
import type { LoadedWorkspace } from "../../core/config/config.js";

let root: string;
let wsRoot: string;
let repoA: string;
let repoLink: string;

/** a fake workspace: task folder + two repos (one reached through a symlink) */
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "te-devin-scope-"));
  wsRoot = join(root, "Tasks");
  repoA = join(root, "repo-a");
  const repoReal = join(root, "real", "teamengage");
  repoLink = join(root, "out", "teamengage");
  for (const d of [wsRoot, repoA, repoReal, join(root, "out")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(wsRoot, "TASK-1.md"), "# t\n");
  symlinkSync(repoReal, repoLink, "dir");
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

const fakeWs = (): LoadedWorkspace =>
  ({
    name: "w",
    root: wsRoot,
    plansDir: join(wsRoot, ".teamengage"),
    config: { repos: [repoA, repoLink] },
    resources: new Map(),
    prefixToProject: new Map(),
  }) as unknown as LoadedWorkspace;

describe("scopeGrants", () => {
  it("covers the workspace root and every repo dir, with realpath for symlinks", () => {
    const grants = scopeGrants(fakeWs());
    expect(grants).toContain(`Write(${resolve(wsRoot)}/**)`);
    expect(grants).toContain(`Write(${resolve(repoA)}/**)`);
    // the symlinked repo yields both paths — an agent may write through either
    expect(grants).toContain(`Write(${resolve(repoLink)}/**)`);
    expect(grants).toContain(`Write(${resolve(root, "real", "teamengage")}/**)`);
  });
});

describe("shellAllowRules", () => {
  it("grants the coder's shell commands and the daemon curl prefix", () => {
    const rules = shellAllowRules(root);
    for (const cmd of ["Exec(npm)", "Exec(npx)", "Exec(node)", "Exec(te)", "Exec(git)"]) {
      expect(rules).toContain(cmd);
    }
    expect(rules.some((r) => r.startsWith("Exec(curl http://127.0.0.1:"))).toBe(true);
  });

  it("never allows git push, sudo or rm -rf — the denies cover them", () => {
    const allow = [...scopeGrants(fakeWs()), ...shellAllowRules(root)];
    for (const banned of ["Exec(git push)", "Exec(sudo)", "Exec(rm)", "Exec(rm -rf)"]) {
      expect(allow).not.toContain(banned);
    }
    for (const deny of ["Exec(git push)", "Exec(sudo)", "Exec(rm -rf)", "Exec(rm -fr)"]) {
      expect(SHELL_DENY_RULES).toContain(deny);
    }
  });
});

describe("scopeRules", () => {
  it("bundles the Write() grants with the shell allow and deny rules", () => {
    const rules = scopeRules(fakeWs(), root);
    expect(rules.allow).toContain(`Write(${resolve(wsRoot)}/**)`);
    expect(rules.allow).toContain("Exec(npm)");
    expect(rules.deny).toEqual(SHELL_DENY_RULES);
  });
});

describe("mergeScope", () => {
  const rules = {
    allow: ["Write(/a/**)", "Write(/b/**)", "Exec(npm)", "Exec(git)"],
    deny: ["Exec(git push)", "Exec(sudo)"],
  };

  it("adds allow and deny rules and keeps foreign entries", () => {
    const cur = {
      permissions: {
        allow: ["Exec(docker)", "Write(~/mine/**)"],
        deny: ["Exec(curl evil.example.com)"],
        ask: ["Exec(ssh)"],
      },
    };
    const next = mergeScope(cur, rules);
    expect(next.permissions?.allow).toEqual([
      "Exec(docker)",
      "Write(~/mine/**)",
      "Write(/a/**)",
      "Write(/b/**)",
      "Exec(npm)",
      "Exec(git)",
    ]);
    expect(next.permissions?.deny).toEqual(["Exec(curl evil.example.com)", "Exec(git push)", "Exec(sudo)"]);
    expect(next.permissions?.ask).toEqual(["Exec(ssh)"]);
  });

  it("is idempotent — installing twice does not duplicate", () => {
    const once = mergeScope({ permissions: { allow: rules.allow, deny: rules.deny } }, rules);
    expect(once.permissions?.allow).toEqual(rules.allow);
    expect(once.permissions?.deny).toEqual(rules.deny);
  });

  it("remove: true drops only our rules and empty sections", () => {
    const next = mergeScope(
      { permissions: { allow: rules.allow, deny: rules.deny } },
      rules,
      true,
    );
    expect(next.permissions).toBeUndefined();
    const kept = mergeScope(
      {
        permissions: {
          allow: [...rules.allow, "Exec(docker)"],
          deny: [...rules.deny, "Exec(ssh)"],
        },
      },
      rules,
      true,
    );
    expect(kept.permissions?.allow).toEqual(["Exec(docker)"]);
    expect(kept.permissions?.deny).toEqual(["Exec(ssh)"]);
  });
});

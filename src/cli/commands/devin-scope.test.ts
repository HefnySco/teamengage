import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  GIT_SUBCOMMANDS,
  mergeScope,
  scopeGrants,
  scopeRules,
  shellAllowRules,
  SHELL_DENY_RULES,
  SHELL_SUPERSEDED_ALLOW_RULES,
} from "./devin-scope.js";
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

/** Devin `Exec(prefix)` semantics: the rule prefix must match the start of
 *  the command as a complete word — `Exec(git)` matches "git status" but not
 *  "gitk". A deny match wins over every allow. */
function execPermitted(allow: string[], deny: string[], command: string): boolean {
  const match = (rule: string) => {
    const prefix = rule.slice("Exec(".length, -1);
    if (command === prefix) return true;
    if (!command.startsWith(prefix)) return false;
    const next = command.charAt(prefix.length);
    return next !== "" && !/[A-Za-z0-9]/.test(next);
  };
  const execRules = (rules: string[]) => rules.filter((r) => r.startsWith("Exec(")).map(match);
  if (execRules(deny).some(Boolean)) return false;
  return execRules(allow).some(Boolean);
}

describe("shellAllowRules", () => {
  it("grants the coder's shell commands, git per subcommand, and the daemon curl prefix", () => {
    const rules = shellAllowRules(root);
    for (const cmd of ["Exec(npm)", "Exec(npx)", "Exec(node)", "Exec(te)"]) {
      expect(rules).toContain(cmd);
    }
    expect(rules).not.toContain("Exec(git)");
    expect(rules).toContain("Exec(git status)");
    expect(rules).toContain("Exec(git commit)");
    expect(rules.filter((r) => r.startsWith("Exec(git "))).toHaveLength(GIT_SUBCOMMANDS.length);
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

  it("no git spelling reaches a remote write — flag forms match no allow", () => {
    const allow = shellAllowRules(root);
    const deny = [...SHELL_DENY_RULES];
    for (const push of [
      "git push",
      "git push origin main",
      "git -C repo push",
      "git -C repo push origin main",
      "git --no-pager push",
      "git -c user.email=x push",
      "git --git-dir=/tmp/r push",
      "git --work-tree=/tmp push",
      "git send-email",
      "git request-pull",
      "git svn dcommit",
      "git p4 submit",
      "git imap-send",
      "git receive-pack",
      "git upload-pack",
      "git credential fill",
    ]) {
      expect(execPermitted(allow, deny, push), push).toBe(false);
    }
    // a broad Exec(git) the human adds by hand still loses to the deny on
    // the literal form — flag forms are the documented residual of prefix
    // rules, which is why --install removes the stale Exec(git) below
    const broad = [...allow, "Exec(git)"];
    expect(execPermitted(broad, deny, "git push")).toBe(false);
  });

  it("the subcommand allows cover the coder's git and refuse flag forms", () => {
    const allow = shellAllowRules(root);
    const deny = [...SHELL_DENY_RULES];
    for (const ok of [
      "git status",
      "git status --short",
      "git diff HEAD~1",
      "git log --oneline -5",
      "git commit -m 'msg'",
      "git add -A",
      "git checkout -b te/TE-1",
      "git fetch origin",
      "git pull --ff-only",
      "git worktree add ../wt HEAD",
      "git rev-parse HEAD",
      "npm test",
      "te validate",
    ]) {
      expect(execPermitted(allow, deny, ok), ok).toBe(true);
    }
    for (const refused of [
      "git",
      "git -C repo status", // global flags are refused on purpose — cd instead
      "git --no-pager log",
      "git -c core.x=y status",
      "git statusx", // prefix must end on a word boundary
      "gitk",
      "sudo ls",
      "rm -rf /tmp/x",
      "rm -fr /tmp/x",
    ]) {
      expect(execPermitted(allow, deny, refused), refused).toBe(false);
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

  it("drops superseded rules — a stale Exec(git) never survives an install", () => {
    const current = {
      permissions: {
        allow: ["Exec(git)", "Exec(npm)", "Write(/mine/**)"],
        deny: ["Exec(git push)"],
      },
    };
    const next = mergeScope(current, scopeRules(fakeWs(), root));
    expect(next.permissions?.allow).not.toContain("Exec(git)");
    expect(next.permissions?.allow).toContain("Exec(git status)");
    expect(next.permissions?.allow).toContain("Write(/mine/**)");
    // and --uninstall takes the superseded rule out too
    const gone = mergeScope(current, scopeRules(fakeWs(), root), true);
    expect(gone.permissions?.allow ?? []).not.toContain("Exec(git)");
    expect(SHELL_SUPERSEDED_ALLOW_RULES).toContain("Exec(git)");
  });
});

import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  expandTilde,
  loadRegistry,
  resolveRepoDirs,
  resolveWorkspace,
  resolveWorkspaceByName,
  teHome,
  type LoadedWorkspace,
} from "../../core/config/config.js";

/**
 * `te devin-scope [--install|--uninstall|--check] [--ws <name>]`
 *
 * Agents spawned by `te run` / dispatch start in the workspace root — that is
 * their whole write scope. A claim that hands them a repo checkout outside it
 * (git resources, `repos:` entries) fails every write, and `devin -p` cannot
 * approve the scope prompt: the tool call is rejected in print mode, so the
 * agent can only ask the human. The same goes for shell commands — a coder
 * needs npm/npx/node/git/te and the daemon's curl endpoint or every build and
 * every `te` call dies on a refused tool call.
 *
 * The fix is a project-level Devin config: `<root>/.devin/config.local.json`
 * with `Write(<dir>/**)` grants for every directory a claim can hand out plus
 * the `Exec(...)` allow rules a coder runs under, and `Exec(...)` deny rules
 * for what must never run (git push, sudo, rm -rf — a deny always wins over
 * any allow, including ones the human adds later). `config.local.json` is
 * Devin's not-committed project file — the paths are machine-local, so this
 * file is generated per machine and `.devin/` is kept out of git.
 *
 * Re-run `--install` after `repos:` or `resources:` change; `--check` reports
 * drift without writing.
 */

const REL = join(".devin", "config.local.json");
const DAEMON_PORT = 4747;

type LocalConfig = {
  permissions?: { allow?: string[]; deny?: string[]; [k: string]: unknown };
  [k: string]: unknown;
};

/** The allow/deny rule sets `--install` manages. `superseded` names allow
 *  rules an older version wrote — they are removed on install and reported
 *  by --check, but never re-added. */
export interface ScopeRules {
  allow: string[];
  deny: string[];
  superseded?: string[];
}

/** Directories a claim can hand an agent: the workspace root (in-root
 *  worktrees and .teNNNN-work dirs live under it) plus every repo dir a
 *  Touches name resolves to. Each dir yields its resolved path and, when a
 *  symlink is in the way, its real path — the agent may write through either. */
export function scopeGrants(ws: LoadedWorkspace, home?: string): string[] {
  const dirs = new Set<string>([resolve(ws.root)]);
  for (const dir of resolveRepoDirs(ws, home).values()) dirs.add(resolve(dir));
  const grants = new Set<string>();
  for (const dir of dirs) {
    grants.add(`Write(${dir}/**)`);
    try {
      const real = realpathSync(dir);
      if (real !== dir) grants.add(`Write(${real}/**)`);
    } catch {
      /* dir missing — keep the declared path */
    }
  }
  return [...grants].sort();
}

/**
 * The git subcommands a coder runs, as `Exec(git <sub>)` allow rules.
 *
 * Why per-subcommand and not `Exec(git)`: Exec() rules are prefix matches,
 * so `Exec(git)` allows every git command — including `git push` reached
 * through a global flag (`git -C repo push`, `git --no-pager push`), which
 * the literal `Exec(git push)` deny cannot catch. With only
 * `git <subcommand>` prefixes, no flag form matches any allow, so push is
 * unreachable in every spelling; the deny rules stay as a backstop for a
 * config where the human adds a broad `Exec(git)` by hand.
 *
 * Excluded on purpose: push, send-email, request-pull, imap-send, svn, p4
 * (the remote-write commands), credential* (reads stored credentials),
 * receive-pack / upload-pack / upload-archive / daemon / http-backend /
 * instaweb (serve or receive), gui / citool / difftool / mergetool (open a
 * UI), and `git -…` global flags in general — cd into the repo instead.
 */
export const GIT_SUBCOMMANDS = [
  "add",
  "am",
  "apply",
  "archive",
  "bisect",
  "blame",
  "branch",
  "bundle",
  "cat-file",
  "check-attr",
  "check-ignore",
  "check-mailmap",
  "check-ref-format",
  "checkout",
  "cherry",
  "cherry-pick",
  "clean",
  "clone",
  "commit",
  "commit-tree",
  "config",
  "count-objects",
  "describe",
  "diff",
  "diff-files",
  "diff-index",
  "diff-tree",
  "fetch",
  "format-patch",
  "fsck",
  "gc",
  "grep",
  "hash-object",
  "help",
  "index-pack",
  "init",
  "interpret-trailers",
  "log",
  "ls-files",
  "ls-remote",
  "ls-tree",
  "mailinfo",
  "mailsplit",
  "maintenance",
  "merge",
  "merge-base",
  "merge-file",
  "merge-index",
  "merge-one-file",
  "merge-ours",
  "merge-recursive",
  "merge-subtree",
  "merge-tree",
  "mktag",
  "mktree",
  "mv",
  "name-rev",
  "notes",
  "pack-refs",
  "patch-id",
  "prune",
  "prune-packed",
  "pull",
  "range-diff",
  "read-tree",
  "rebase",
  "reflog",
  "remote",
  "repack",
  "replace",
  "reset",
  "restore",
  "rev-list",
  "rev-parse",
  "revert",
  "rm",
  "shortlog",
  "show",
  "show-branch",
  "show-index",
  "show-ref",
  "sparse-checkout",
  "stash",
  "status",
  "stripspace",
  "submodule",
  "switch",
  "symbolic-ref",
  "tag",
  "unpack-file",
  "unpack-objects",
  "update-index",
  "update-ref",
  "var",
  "verify-commit",
  "verify-pack",
  "verify-tag",
  "version",
  "whatchanged",
  "worktree",
  "write-tree",
];

/**
 * Rules an older `--install` wrote that must come out: the broad `Exec(git)`
 * grant re-allows `git push` through global-flag forms, so a config that
 * still carries it keeps the hole the per-subcommand rules closed.
 */
export const SHELL_SUPERSEDED_ALLOW_RULES = ["Exec(git)"];

/**
 * The shell commands a coder cannot work without, as Devin `Exec(prefix)`
 * rules — the prefix must match the command's start, so the curl rule names
 * the daemon address URL-first (`curl -s …` still refuses; D-0046 keeps the
 * narrow grant on purpose) and git is granted per subcommand, never bare.
 * The port comes from ~/.teamengage/daemon.json, falling back to the
 * default 4747.
 */
export function shellAllowRules(home?: string): string[] {
  let port = DAEMON_PORT;
  try {
    const info = JSON.parse(readFileSync(join(teHome(home), "daemon.json"), "utf8")) as {
      port?: number;
    };
    if (typeof info.port === "number" && info.port > 0) port = info.port;
  } catch {
    /* no daemon.json yet — the default port */
  }
  return [
    "Exec(npm)",
    "Exec(npx)",
    "Exec(node)",
    "Exec(te)",
    ...GIT_SUBCOMMANDS.map((sub) => `Exec(git ${sub})`),
    `Exec(curl http://127.0.0.1:${port})`,
  ];
}

/**
 * What the allows must never permit. `Exec(git)` would otherwise let
 * `git push` through, and a deny rule always wins — over our allows and over
 * any allow the human adds at another level. `rm -rf`/`rm -fr` are the two
 * spellings of the recursive force delete; plain `rm` stays ungranted, so it
 * still prompts (and refuses in print mode) rather than being denied.
 */
export const SHELL_DENY_RULES = [
  "Exec(git push)",
  "Exec(sudo)",
  "Exec(rm -rf)",
  "Exec(rm -fr)",
];

/** Every rule set `--install` manages: Write() scopes plus the shell rules. */
export function scopeRules(ws: LoadedWorkspace, home?: string): ScopeRules {
  return {
    allow: [...scopeGrants(ws, home), ...shellAllowRules(home)],
    deny: [...SHELL_DENY_RULES],
    superseded: [...SHELL_SUPERSEDED_ALLOW_RULES],
  };
}

const configPath = (root: string) => join(root, REL);

/** Merge our rules into (or, `remove: true`, out of) an existing config.local.json. */
export function mergeScope(current: LocalConfig, rules: ScopeRules, remove = false): LocalConfig {
  const managed = new Set([...rules.allow, ...(rules.superseded ?? [])]);
  const allow = (current.permissions?.allow ?? []).filter(
    (e) => !(typeof e === "string" && managed.has(e)),
  );
  const deny = (current.permissions?.deny ?? []).filter(
    (e) => !(typeof e === "string" && rules.deny.includes(e)),
  );
  const permissions: NonNullable<LocalConfig["permissions"]> = {
    ...(current.permissions ?? {}),
  };
  const nextAllow = [...allow, ...(remove ? [] : rules.allow)];
  const nextDeny = [...deny, ...(remove ? [] : rules.deny)];
  if (nextAllow.length) permissions.allow = nextAllow;
  else delete permissions.allow;
  if (nextDeny.length) permissions.deny = nextDeny;
  else delete permissions.deny;
  const next: LocalConfig = { ...current, permissions };
  if (!Object.keys(permissions).length) delete next.permissions;
  return next;
}

/** Keep `.devin/` out of the plans repo — the file is machine-local. */
function ensureGitignored(root: string): string | null {
  if (!existsSync(join(root, ".git"))) return null;
  const gi = join(root, ".gitignore");
  let lines: string[] = [];
  if (existsSync(gi)) {
    lines = readFileSync(gi, "utf8").split("\n");
    if (lines.some((l) => l.trim() === ".devin" || l.trim() === ".devin/" || l.trim() === "/.devin/"))
      return null;
  }
  lines.push(".devin/");
  writeFileSync(gi, lines.join("\n"));
  return "added .devin/ to .gitignore";
}

function workspaces(args: string[], home?: string): LoadedWorkspace[] {
  const i = args.indexOf("--ws");
  if (i !== -1) return [resolveWorkspaceByName(args[i + 1], { home })];
  const out: LoadedWorkspace[] = [];
  for (const entry of Object.values(loadRegistry(home).workspaces)) {
    try {
      out.push(resolveWorkspace(expandTilde(entry.root, home), { home }));
    } catch {
      /* a broken workspace gets no config */
    }
  }
  return out;
}

export async function devinScopeCmd(args: string[], home?: string): Promise<number> {
  const install = args.includes("--install");
  const uninstall = args.includes("--uninstall");
  const check = args.includes("--check");
  if (install && uninstall) {
    process.stderr.write("pick one of --install / --uninstall\n");
    return 1;
  }
  const wss = workspaces(args, home);
  if (!wss.length) {
    process.stderr.write("no workspaces registered — run `te init` first\n");
    return 1;
  }
  let rc = 0;
  for (const ws of wss) {
    const file = configPath(ws.root);
    const rules = scopeRules(ws, home);
    const writeCount = rules.allow.filter((r) => r.startsWith("Write(")).length;
    let current: LocalConfig = {};
    if (existsSync(file)) {
      try {
        current = JSON.parse(readFileSync(file, "utf8")) as LocalConfig;
      } catch (e) {
        process.stderr.write(`${ws.name}: refusing to touch ${file}: not valid JSON (${(e as Error).message})\n`);
        rc = 1;
        continue;
      }
    }
    const haveAllow = (current.permissions?.allow ?? []).filter((e) =>
      typeof e === "string" && /^(Write|Exec)\(/.test(e),
    );
    const haveDeny = (current.permissions?.deny ?? []).filter(
      (e): e is string => typeof e === "string" && e.startsWith("Exec("),
    );
    if (check) {
      const missingAllow = rules.allow.filter((r) => !haveAllow.includes(r));
      const missingDeny = rules.deny.filter((r) => !haveDeny.includes(r));
      const superseded = (rules.superseded ?? []).filter((r) => haveAllow.includes(r));
      const extra = [
        ...haveAllow.filter((e) => !rules.allow.includes(e) && !superseded.includes(e)),
        ...haveDeny.filter((e) => !rules.deny.includes(e)).map((e) => `deny ${e}`),
      ];
      process.stdout.write(
        `${ws.name}: ${file}\n` +
          (missingAllow.length ? `  missing allow: ${missingAllow.join(", ")}\n` : "") +
          (missingDeny.length ? `  missing deny: ${missingDeny.join(", ")}\n` : "") +
          (superseded.length ? `  stale allow (re-run --install): ${superseded.join(", ")}\n` : "") +
          (extra.length ? `  also present (kept): ${extra.join(", ")}\n` : "") +
          (missingAllow.length || missingDeny.length || superseded.length ? "" : "  in sync\n"),
      );
      if (missingAllow.length || missingDeny.length || superseded.length) rc = 1;
      continue;
    }
    if (!install && !uninstall) {
      process.stdout.write(
        JSON.stringify(mergeScope({}, rules), null, 2) +
          `\n\n# te devin-scope --install writes this to ${file}` +
          `\n# grants (${ws.name}):\n` +
          rules.allow.map((g) => `#   ${g}`).join("\n") +
          `\n# denies:\n` +
          rules.deny.map((g) => `#   ${g}`).join("\n") +
          "\n",
      );
      continue;
    }
    const next = mergeScope(current, rules, uninstall);
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.te-tmp`;
    writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n");
    renameSync(tmp, file);
    const gi = uninstall ? null : ensureGitignored(ws.root);
    const execAllows = rules.allow.filter((r) => r.startsWith("Exec("));
    const gitRules = execAllows.filter((r) => r.startsWith("Exec(git "));
    const otherExec = execAllows.filter((r) => !r.startsWith("Exec(git "));
    process.stdout.write(
      uninstall
        ? `${ws.name}: removed the TeamEngage rules from ${file}\n`
        : `${ws.name}: ${rules.allow.length} allow + ${rules.deny.length} deny rules installed in ${file}` +
            ` (${writeCount} Write() scopes)${gi ? ` (${gi})` : ""}\n` +
            `  covers ${rules.allow.filter((r) => r.startsWith("Write(")).length} dirs, ` +
            `${[...otherExec, `Exec(git <sub>) ×${gitRules.length}`].join(", ")}\n` +
            `  denies ${rules.deny.join(", ")}\n` +
            `  takes effect in new Devin sessions — a running session keeps its old scope\n`,
    );
  }
  return rc;
}

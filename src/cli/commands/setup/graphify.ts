/**
 * src/cli/commands/setup/graphify.ts — the graphify step of `te setup`
 * (TE-0752).
 *
 * graphify (PyPI `graphifyy`, CLI `graphify`) is a normal part of the
 * TeamEngage install: `te setup --agent <name>` plans it beside the MCP
 * entry, `--check` reports it on its own line, `--uninstall` names the
 * removal as the human's step, and `--no-graphify` skips it whole.
 *
 * The step never blocks the client setup and never uses sudo or a
 * system pip:
 *
 *   - graphify on PATH            → `graphify install --platform <p>`
 *   - graphify missing, uv on PATH → `uv tool install graphifyy`, then the
 *     same install command
 *   - pipx instead of uv          → `pipx install graphifyy`, then install
 *   - neither installer           → the install command is printed for the
 *     human and the rest of setup continues — an informational line, not
 *     a pending change, so it cannot hold the result hostage
 *
 * Scope maps the way the te skills do: workspace scope adds `--project`
 * and runs inside the workspace root; user scope does not. A client
 * with no graphify platform (windsurf, cline, roo-code, unknown names)
 * gets an honest `unsupported` line. Removal is different on purpose:
 * `graphify uninstall` drops every platform at once, so te names it as
 * the human's own step — the same way the guard hooks are handled —
 * and never runs it.
 *
 * The platform and skill-path tables mirror graphify 0.9.130's
 * install.py (`_PLATFORM_CONFIG`, `_platform_skill_destination`): when
 * graphify adds a platform, add the client mapping here and the check
 * path follows.
 */

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { manualStep, runCommand } from "../../setup/changes.js";
import { commandOnPath } from "../../setup/generic.js";
import type { ClientId, ClientScope, SetupChange, SetupEnv } from "../../setup/types.js";

/** shell-quote one token so the command survives the system shell */
const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** one te client → the graphify platform its skill installs under */
export interface GraphifyPlatform {
  /** the `graphify install --platform` value */
  platform: string;
  /** graphify installs this platform per project only — no user scope */
  projectOnly?: boolean;
}

/**
 * The te client → graphify platform map. Only clients with a real
 * graphify platform appear; the rest report `unsupported`.
 */
export const GRAPHIFY_PLATFORMS: Record<string, GraphifyPlatform> = {
  "claude-code": { platform: "claude" },
  devin: { platform: "devin" },
  "gemini-cli": { platform: "gemini" },
  codex: { platform: "codex" },
  opencode: { platform: "opencode" },
  antigravity: { platform: "antigravity" },
  "vscode-copilot": { platform: "copilot" },
  // graphify's cursor install writes .cursor/rules/graphify.mdc in the
  // project it runs in — there is no user scope
  cursor: { platform: "cursor", projectOnly: true },
};

/** the skill/rule file each platform's install leaves, per scope */
const SKILL_FILES: Record<string, { user?: string; project?: string }> = {
  claude: {
    user: ".claude/skills/graphify/SKILL.md",
    project: ".claude/skills/graphify/SKILL.md",
  },
  devin: {
    user: ".config/devin/skills/graphify/SKILL.md",
    project: ".devin/skills/graphify/SKILL.md",
  },
  gemini: {
    user: ".gemini/skills/graphify/SKILL.md",
    project: ".gemini/skills/graphify/SKILL.md",
  },
  codex: {
    user: ".codex/skills/graphify/SKILL.md",
    project: ".codex/skills/graphify/SKILL.md",
  },
  opencode: {
    user: ".config/opencode/skills/graphify/SKILL.md",
    project: ".opencode/skills/graphify/SKILL.md",
  },
  antigravity: {
    user: ".gemini/config/skills/graphify/SKILL.md",
    project: ".agents/skills/graphify/SKILL.md",
  },
  copilot: {
    user: ".copilot/skills/graphify/SKILL.md",
    project: ".copilot/skills/graphify/SKILL.md",
  },
  cursor: { project: ".cursor/rules/graphify.mdc" },
};

export function graphifyPlatformFor(client: ClientId): GraphifyPlatform | undefined {
  return GRAPHIFY_PLATFORMS[client];
}

/** what the step adds to a plan — command changes plus informational lines */
export interface GraphifyStep {
  changes: SetupChange[];
  lines: string[];
}

/**
 * The graphify part of a setup plan. `mode` "apply" plans the install
 * (and the package install when graphify is missing); "remove" plans
 * only the named human step — `graphify uninstall` is global, so it is
 * never a command change te runs.
 */
export function graphifyStep(
  env: SetupEnv,
  client: ClientId,
  scope: ClientScope,
  opts: { pathDirs?: string[]; mode: "apply" | "remove" },
): GraphifyStep {
  const gp = graphifyPlatformFor(client);
  if (gp === undefined) {
    return {
      changes: [],
      lines: [`graphify: unsupported for '${client}' — graphify has no platform for it`],
    };
  }
  if (gp.projectOnly === true && scope === "user") {
    return {
      changes: [],
      lines: [
        opts.mode === "remove"
          ? `graphify: '${gp.platform}' installs per project only — nothing user-scoped to undo`
          : `graphify: '${gp.platform}' installs per project only — run 'graphify install --platform ${gp.platform}' inside the project`,
      ],
    };
  }
  if (opts.mode === "remove") {
    // nothing to undo when graphify itself is absent — the named step
    // appears only when there is something the human could remove
    if (commandOnPath("graphify", opts.pathDirs) === undefined) {
      return { changes: [], lines: ["graphify: not on PATH — nothing to undo"] };
    }
    return {
      changes: [
        manualStep(
          scope === "workspace"
            ? `run 'graphify uninstall --project' inside ${env.workspaceRoot} — it removes every project-scoped graphify install there`
            : "run 'graphify uninstall' — it removes graphify from every platform at once",
          "graphify uninstall is global — the human decides when to run it, te never does",
        ),
      ],
      lines: [],
    };
  }

  const changes: SetupChange[] = [];
  const lines: string[] = [];
  const graphifyBin = commandOnPath("graphify", opts.pathDirs);

  if (graphifyBin === undefined) {
    // never sudo, never a system pip — uv first, then pipx, else the human
    const uv = commandOnPath("uv", opts.pathDirs);
    const pipx = uv === undefined ? commandOnPath("pipx", opts.pathDirs) : undefined;
    if (uv !== undefined) {
      changes.push(runCommand(`${uv} tool install graphifyy`, "install graphify (PyPI graphifyy)"));
    } else if (pipx !== undefined) {
      changes.push(runCommand(`${pipx} install graphifyy`, "install graphify (PyPI graphifyy)"));
    } else {
      lines.push(
        `graphify: not on PATH — install it yourself: 'uv tool install graphifyy' or 'pipx install graphifyy' (never sudo or a system pip), then re-run this setup`,
      );
      return { changes, lines };
    }
  }

  // after an installer ran, `graphify` must resolve on the user's PATH —
  // the bare name is the honest command; a found binary uses its path
  const bin = graphifyBin ?? "graphify";
  const installArgs = `install --platform ${gp.platform}${scope === "workspace" ? " --project" : ""}`;
  changes.push(
    runCommand(
      scope === "workspace"
        ? `cd ${shq(env.workspaceRoot!)} && ${bin} ${installArgs}`
        : `${bin} ${installArgs}`,
      `install the graphify skill for '${gp.platform}'`,
    ),
  );

  // graphify's claude install also writes a '# graphify' block into the
  // client's instruction file — expected, and the preview names it
  if (gp.platform === "claude") {
    const file =
      scope === "workspace"
        ? `${env.workspaceRoot}/AGENTS.md (or .claude/CLAUDE.md)`
        : join(env.home, ".claude", "CLAUDE.md");
    lines.push(
      `graphify: 'graphify install --platform claude' also writes a '# graphify' block into ${file} — expected`,
    );
  }
  return { changes, lines };
}

/**
 * The one `--check` line: the graphify version and whether the skill
 * file for this client and scope exists — reported separately from the
 * MCP connection, skills and hooks lines.
 */
export function graphifyCheckLine(
  env: SetupEnv,
  client: ClientId,
  scope: ClientScope,
  opts: { pathDirs?: string[] } = {},
): string {
  const gp = graphifyPlatformFor(client);
  if (gp === undefined) return `graphify: unsupported for '${client}' — no graphify platform`;

  const bin = commandOnPath("graphify", opts.pathDirs);
  let version = "not on PATH";
  if (bin !== undefined) {
    try {
      const res = spawnSync(bin, ["--version"], {
        encoding: "utf8",
        timeout: 10_000,
      });
      const first = `${res.stdout ?? ""}\n${res.stderr ?? ""}`
        .split("\n")
        .map((l) => l.trim())
        .find(Boolean);
      version = first === undefined ? "version unknown" : first.replace(/^graphify\s+/i, "");
    } catch {
      version = "version unknown";
    }
  }

  const rel = SKILL_FILES[gp.platform];
  const root = scope === "workspace" ? env.workspaceRoot : env.home;
  const relPath = scope === "workspace" ? rel?.project : rel?.user;
  let skill: string;
  if (relPath !== undefined && root !== undefined) {
    const file = join(root, relPath);
    skill = existsSync(file) ? `skill: installed (${file})` : `skill: not installed (${file})`;
  } else {
    skill = "skill: project-scoped only";
  }
  return `graphify: ${version} — ${skill}`;
}

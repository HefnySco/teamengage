/**
 * src/cli/setup/clients/antigravity.ts — the Google Antigravity adapter
 * for `te setup` (TE-0738).
 *
 * Antigravity is three surfaces that share the ~/.gemini/ tree, and the
 * registry probes keep them apart: the IDE ('antigravity' command,
 * ~/.gemini/antigravity-ide, the app-data dir), the App
 * (~/.gemini/antigravity) and the Antigravity CLI ('agy',
 * ~/.gemini/antigravity-cli). ~/.gemini/config/mcp_config.json belongs
 * to all of them plus Gemini CLI — a shared global file the setup only
 * touches on an explicit --scope user; the default scope is the
 * workspace's own .agents/mcp_config.json.
 *
 * What this adapter adds over the generic path:
 *   - the workspace scope is the default — a project-local connection
 *     that travels with the repo and touches no shared file;
 *   - the te-* skills link into the client's documented skills dirs
 *     (workspace .agents/skills, global ~/.gemini/config/skills), so
 *     removal undoes them like any other change;
 *   - verify() reports the MCP entry and the skill links as separate
 *     claims and stays honest: a file on disk means the server is
 *     runnable — proof inside the client is still the manual
 *     'overview' call.
 *
 * The client keeps its own approval step (the MCP Store refresh / a new
 * agent session) and its own registration command ('agy mcp add …') as
 * the documented manual alternative — setup never runs it.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { configEdit, linkTo, manualStep, SETUP_SERVER_NAME } from "../changes.js";
import { repoSkills, repoSkillsDir, skillState } from "../../commands/skills.js";
import { detectClient } from "../detect.js";
import { defaultServersPointer, editorForFormat, formatForFile } from "../formats/index.js";
import { DEFAULT_SETUP_PROFILE, genericServer } from "../generic.js";
import { registryEntry } from "../registry.js";
import {
  CLIENT_SUPPORT,
  type ClientAdapter,
  type ClientDetection,
  type ClientRecord,
  type ClientScope,
  type SetupChange,
  type SetupEnv,
  type SetupOutcome,
  type SetupPlan,
} from "../types.js";

/** the matrix row — from CLIENT_SUPPORT so module init never touches the registry (import cycle) */
const RECORD: ClientRecord = CLIENT_SUPPORT.find((r) => r.id === "antigravity")!;

/** the config file each scope lands in, relative to its root */
const MCP_FILE: Record<ClientScope, string> = {
  workspace: join(".agents", "mcp_config.json"),
  user: join(".gemini", "config", "mcp_config.json"),
};

/** the skills dir each scope links into, relative to its root */
const SKILLS_DIR: Record<ClientScope, string> = {
  workspace: join(".agents", "skills"),
  user: join(".gemini", "config", "skills"),
};

const AGY_ADD = `agy mcp add ${SETUP_SERVER_NAME} -- te mcp --profile ${DEFAULT_SETUP_PROFILE}`;

function scopeRoot(env: SetupEnv, scope: ClientScope): string | undefined {
  return scope === "workspace" ? env.workspaceRoot : env.home;
}

/** the te-* skill links for a scope — a manual step when the repo's skills/ cannot be resolved */
function skillChanges(root: string, scope: ClientScope): SetupChange[] {
  let skillsDir: string;
  let names: string[];
  try {
    skillsDir = repoSkillsDir(import.meta.url);
    names = repoSkills(skillsDir);
  } catch {
    return [
      manualStep(
        `link the te-* skills into ${join(root, SKILLS_DIR[scope])}`,
        "the repo's skills dir could not be resolved — run 'te skills --install --dir <dir>'",
      ),
    ];
  }
  return names.map((skill) =>
    linkTo(
      join(root, SKILLS_DIR[scope], skill),
      join(skillsDir, skill),
      `link the ${skill} skill`,
    ),
  );
}

/**
 * The plan for one scope. Workspace scope writes only project files;
 * user scope writes the shared ~/.gemini/config/mcp_config.json —
 * reached only through an explicit --scope user, and the plan says the
 * file is shared. The client's own 'agy mcp add' stays the manual
 * alternative; the MCP Store refresh is the user's reload step.
 */
function plan(env: SetupEnv, scope: ClientScope, pathDirs?: string[]): SetupPlan {
  const { spec } = genericServer(env, DEFAULT_SETUP_PROFILE, pathDirs);
  const root = scopeRoot(env, scope);
  if (scope === "workspace" && root === undefined) {
    return {
      client: RECORD.id,
      scope,
      server: spec,
      changes: [
        manualStep(
          "run 'te setup --agent antigravity' from the workspace root",
          "a workspace setup needs the project root — no workspace folder is selected",
        ),
      ],
      userActions: [],
    };
  }
  const mcpFile = join(root!, MCP_FILE[scope]);
  const changes: SetupChange[] = [
    configEdit(
      mcpFile,
      defaultServersPointer(formatForFile(mcpFile)),
      scope === "user"
        ? `register '${SETUP_SERVER_NAME}' — a shared file: the Antigravity CLI, the App and Gemini CLI read it too`
        : `register '${SETUP_SERVER_NAME}' (stdio te mcp)`,
    ),
    ...skillChanges(root!, scope),
  ];
  const userActions = [RECORD.reload];
  if (scope === "user") {
    userActions.push(
      `the entry lands in ~/.gemini/config/mcp_config.json — shared with the Antigravity CLI, the App and Gemini CLI; other servers stay`,
      `alternative: use the client's own '${AGY_ADD}' instead of the file edit`,
    );
  }
  userActions.push(
    `the entry pins '--profile ${DEFAULT_SETUP_PROFILE}' — for another agent profile edit the entry or run 'agy mcp add' with it`,
  );
  return { client: RECORD.id, scope, server: spec, changes, userActions };
}

/** whether a file holds the 'teamengage' entry under its servers pointer */
function entryPresent(file: string): boolean {
  const editor = editorForFormat(formatForFile(file));
  if (editor === undefined || !existsSync(file)) return false;
  try {
    return editor.readEntry(
      readFileSync(file, "utf8"),
      defaultServersPointer(formatForFile(file)),
      SETUP_SERVER_NAME,
    ).found;
  } catch {
    return false;
  }
}

/** how many repo skills are linked under one skills dir — "n/m linked" */
function skillsState(root: string, scope: ClientScope): { linked: number; total: number } {
  let names: string[] = [];
  let skillsDir: string | undefined;
  try {
    skillsDir = repoSkillsDir(import.meta.url);
    names = repoSkills(skillsDir);
  } catch {
    return { linked: 0, total: 0 };
  }
  const linked = names.filter(
    (skill) => skillState(join(root, SKILLS_DIR[scope], skill), join(skillsDir!, skill)) === "linked",
  ).length;
  return { linked, total: names.length };
}

/**
 * The honest check: the 'teamengage' entry is present in a documented
 * file (the server is runnable) and the skills links are counted —
 * reported as two separate claims. What happens inside the client is
 * never inferred: the MCP Store refresh and a manual 'overview' call
 * stay the user's proof, and automation is reported as not installed.
 */
function verify(env: SetupEnv): SetupOutcome {
  const files: { file: string; scope: ClientScope }[] = [
    { file: join(env.home, MCP_FILE.user), scope: "user" },
  ];
  if (env.workspaceRoot !== undefined) {
    files.unshift({ file: join(env.workspaceRoot, MCP_FILE.workspace), scope: "workspace" });
  }
  const present = files.filter(({ file }) => entryPresent(file));
  const skills = files.map(({ scope }) => {
    const root = scope === "workspace" ? env.workspaceRoot! : env.home;
    return { scope, ...skillsState(root, scope) };
  });
  // report skills per configured or linked scope — an untouched scope is not a finding
  const skillLine = skills
    .filter(
      (s) => s.total > 0 && (s.linked > 0 || present.some((p) => p.scope === s.scope)),
    )
    .map((s) => `${s.scope} skills ${s.linked}/${s.total} linked`)
    .join("; ");

  if (present.length === 0) {
    return {
      result: "user_action_required",
      note: `no '${SETUP_SERVER_NAME}' entry found — run 'te setup --agent antigravity --apply'`,
      userActions: [`te setup --agent antigravity --apply`],
    };
  }
  return {
    result: "configured",
    note: `the '${SETUP_SERVER_NAME}' entry is in ${present.map((p) => p.file).join(" and ")} — the server is runnable once the client reloads${skillLine ? `; ${skillLine}` : ""}; proof inside ${RECORD.display} is still manual`,
    userActions: [
      RECORD.reload,
      `ask the client to call 'overview' — the answer names the workspace; on the same host 'agy mcp list' shows the server`,
      `automation: not installed by setup — te run and dispatch stay in ~/.teamengage/machine.yaml for the human`,
    ],
  };
}

/**
 * The Antigravity adapter — attached to the registry entry in
 * registry.ts. `opts.pathDirs` is a test seam: it controls what "on
 * PATH" means for the `te` lookup, the same way detect's own pathDirs
 * do for client commands.
 */
export function antigravityAdapter(opts?: { pathDirs?: string[] }): ClientAdapter {
  return {
    record: RECORD,
    detect(env: SetupEnv): ClientDetection {
      const entry = registryEntry(RECORD.id);
      if (entry === undefined) {
        return { client: RECORD.id, host: "absent", hits: [] };
      }
      return detectClient(env, entry, opts !== undefined ? { pathDirs: opts.pathDirs } : undefined);
    },
    plan: (env: SetupEnv, scope: ClientScope) => plan(env, scope, opts?.pathDirs),
    verify,
  };
}

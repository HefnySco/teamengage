import { existsSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  loadRegistry,
  projectEntries,
  resolveWorkspace,
  expandTilde,
  superglobalEntries,
  teHome,
} from "../../core/config/config.js";
import {
  guardToolUse,
  hookMailBlock,
  hookSessionToken,
  promptRouteFocus,
  sessionRouteContext,
  type GuardWorkspace,
  type PromptRouteMemory,
} from "../../core/guard/guard.js";
import type { RouteWorkspace } from "../../core/route/route.js";
import { AUTHORING_RULES } from "../../core/files/template.js";

/**
 * `te guard` — Claude Code hook handler (PreToolUse + SessionStart +
 * PostToolUse + UserPromptSubmit). Reads the hook JSON on stdin; on a
 * violation prints a PreToolUse "deny" with the reason, on SessionStart
 * prints the rules as additionalContext, and on PostToolUse /
 * UserPromptSubmit prints the session's queued human mail as
 * additionalContext (TE-0287 / T3). Fails open: any error, or TE_GUARD=off,
 * allows silently.
 *
 * `te hooks [--install|--uninstall] [--settings <file>]` — print or merge the
 * hook config (default ~/.claude/settings.json).
 */

export function guardWorkspaces(home?: string): GuardWorkspace[] {
  const out: GuardWorkspace[] = [];
  const registry = loadRegistry(home);
  for (const [name, entry] of [...projectEntries(registry), ...superglobalEntries(registry)]) {
    try {
      const ws = resolveWorkspace(expandTilde(entry.root, home), { home });
      out.push({
        name,
        root: resolve(ws.root),
        plansDir: resolve(ws.plansDir),
        overlay: ws.config.mode === "overlay",
        ignore: ws.config.ignore,
      });
    } catch {
      /* a broken workspace is not guarded — never block on it */
    }
  }
  return out;
}

/** Every registered workspace as a route target (TE-0792). */
function routeTargets(home?: string): RouteWorkspace[] {
  const out: RouteWorkspace[] = [];
  const registry = loadRegistry(home);
  for (const [name, entry] of Object.entries(registry.workspaces)) {
    try {
      out.push({
        name,
        ws: resolveWorkspace(expandTilde(entry.root, home), { home }),
      });
    } catch {
      /* a broken workspace does not route — never block on it */
    }
  }
  return out;
}

// ---- per-session prompt routing marker (TE-0792) ---------------------------

const ROUTE_MARKER = "guard-route.json";

function routeMarkerPath(home?: string): string {
  return join(teHome(home), ROUTE_MARKER);
}

function readRouteMarker(home?: string): Record<string, PromptRouteMemory> {
  try {
    return JSON.parse(readFileSync(routeMarkerPath(home), "utf8")) as Record<
      string,
      PromptRouteMemory
    >;
  } catch {
    return {};
  }
}

/**
 * The UserPromptSubmit focus line, once per session per App. The marker
 * key is the TE session token when one exists (the dispatcher and
 * `te run` set it), else the hook's own session_id. Any failure → null.
 */
function promptFocus(
  home: string | undefined,
  input: { cwd?: string; prompt?: string; session_id?: string },
): string | null {
  try {
    const key =
      hookSessionToken() ??
      (typeof input.session_id === "string" && input.session_id ? input.session_id : undefined);
    const text = typeof input.prompt === "string" ? input.prompt : "";
    if (!key || !text.trim()) return null;
    const targets = routeTargets(home);
    if (!targets.length) return null;
    const marker = readRouteMarker(home);
    const memory = marker[key] ?? { prompts: 0, announced: [] };
    const line = promptRouteFocus({
      text,
      cwd: input.cwd ?? process.cwd(),
      targets,
      home,
      memory,
    });
    marker[key] = memory;
    try {
      writeFileSync(routeMarkerPath(home), JSON.stringify(marker));
    } catch {
      /* the marker is an optimisation — losing it only re-prints a line */
    }
    return line;
  } catch {
    return null;
  }
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

export async function guardCmd(_args: string[], home?: string): Promise<number> {
  if ((process.env.TE_GUARD ?? "").toLowerCase() === "off") return 0;
  try {
    const input = JSON.parse((await readStdin()) || "{}") as {
      hook_event_name?: string;
      tool_name?: string;
      tool_input?: Record<string, unknown>;
      cwd?: string;
      prompt?: string;
      session_id?: string;
    };
    // TE-0287 (T3): after each tool call, and on each interactive prompt,
    // hand the session its queued mail — no session, no daemon or any error
    // prints nothing. Runs before the workspace check: mail follows the
    // session, not the cwd. TE-0792: a prompt can also earn the routed
    // `focus:` line — the two blocks share one additionalContext.
    if (input.hook_event_name === "PostToolUse" || input.hook_event_name === "UserPromptSubmit") {
      const blocks: string[] = [];
      const mail = await hookMailBlock({ home });
      if (mail) blocks.push(mail);
      if (input.hook_event_name === "UserPromptSubmit") {
        const focus = promptFocus(home, input);
        if (focus) blocks.push(focus);
      }
      if (blocks.length) {
        process.stdout.write(
          JSON.stringify({
            hookSpecificOutput: {
              hookEventName: input.hook_event_name,
              additionalContext: blocks.join("\n"),
            },
          }),
        );
      }
      return 0;
    }
    if (input.hook_event_name === "SessionStart") {
      // TE-0792: route the cwd — a confident answer gets one focus line and
      // that workspace's protocol text; anything less lists the candidates.
      const ctx = sessionRouteContext({
        cwd: input.cwd ?? process.cwd(),
        targets: routeTargets(home),
        rules: AUTHORING_RULES,
        home,
      });
      if (ctx) {
        process.stdout.write(
          JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: ctx } }),
        );
      }
      return 0;
    }
    const wss = guardWorkspaces(home);
    if (!wss.length) return 0;
    if (!input.tool_name) return 0;
    const reason = guardToolUse(
      { tool_name: input.tool_name, tool_input: input.tool_input ?? {}, cwd: input.cwd },
      wss,
      (p) => {
        try {
          return existsSync(p) ? readFileSync(p, "utf8") : null;
        } catch {
          return null;
        }
      },
    );
    if (reason) {
      process.stdout.write(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: `TeamEngage guard: ${reason}`,
          },
        }),
      );
    }
    return 0;
  } catch {
    return 0; // fail open
  }
}

// ---- te hooks ----------------------------------------------------------------

const MATCHER = "Write|Edit|MultiEdit|NotebookEdit|Bash";

/** The hook command: this CLI by absolute path, so it works without `te` on PATH. */
export function guardCommand(): string {
  const main = join(dirname(fileURLToPath(import.meta.url)), "..", "main.js");
  return `node ${JSON.stringify(resolve(main))} guard`;
}

type HookEntry = { matcher?: string; hooks: Array<{ type: string; command?: string; [k: string]: unknown }> };
type Settings = { hooks?: Record<string, HookEntry[]>; [k: string]: unknown };

/** Our entries: `te guard`, or `node "<…>/main.js" guard` from any install path. */
const isOurs = (e: HookEntry) => e.hooks.some((h) => /(^te|main\.js"?)\s+guard$/.test((h.command ?? "").trim()));

/** Settings with our two hooks merged in (or removed); everything else untouched. */
export function mergeHooks(settings: Settings, command: string | null): Settings {
  const out: Settings = { ...settings, hooks: { ...(settings.hooks ?? {}) } };
  const put = (event: string, entry: HookEntry) => {
    const kept = (out.hooks![event] ?? []).filter((e) => !isOurs(e));
    out.hooks![event] = command ? [...kept, entry] : kept;
    if (!out.hooks![event].length) delete out.hooks![event];
  };
  put("PreToolUse", {
    matcher: MATCHER,
    hooks: [{ type: "command", command: command ?? "", timeout: 10, statusMessage: "TeamEngage guard" }],
  });
  put("SessionStart", { hooks: [{ type: "command", command: command ?? "", timeout: 10 }] });
  // TE-0287 (T3): mail delivery — after each tool call and on each prompt
  put("PostToolUse", {
    matcher: "*",
    hooks: [{ type: "command", command: command ?? "", timeout: 10 }],
  });
  put("UserPromptSubmit", {
    hooks: [{ type: "command", command: command ?? "", timeout: 10 }],
  });
  if (!Object.keys(out.hooks!).length) delete out.hooks;
  return out;
}

export async function hooksCmd(args: string[]): Promise<number> {
  const i = args.indexOf("--settings");
  const file = resolve(expandTilde(i === -1 ? join(homedir(), ".claude", "settings.json") : args[i + 1]));
  const install = args.includes("--install");
  const uninstall = args.includes("--uninstall");
  const command = guardCommand();
  if (!install && !uninstall) {
    process.stdout.write(JSON.stringify(mergeHooks({}, command), null, 2) + "\n");
    process.stdout.write(`\n# te hooks --install merges this into ${file}\n`);
    return 0;
  }
  let current: Settings = {};
  if (existsSync(file)) {
    try {
      current = JSON.parse(readFileSync(file, "utf8")) as Settings;
    } catch (e) {
      process.stderr.write(`refusing to touch ${file}: not valid JSON (${(e as Error).message})\n`);
      return 1;
    }
  }
  const next = mergeHooks(current, uninstall ? null : command);
  const tmp = `${file}.te-tmp`;
  writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n");
  renameSync(tmp, file);
  process.stdout.write(
    uninstall
      ? `removed the TeamEngage guard hooks from ${file}\n`
      : `TeamEngage guard hooks installed in ${file} ` +
          `(PreToolUse ${MATCHER}, SessionStart, PostToolUse *, UserPromptSubmit)\n` +
          `takes effect in new Claude Code sessions; TE_GUARD=off disables it for one session\n`,
  );
  return 0;
}

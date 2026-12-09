import type { LoadedWorkspace } from "../../core/config/config.js";
import { NotFoundError } from "../../core/model/errors.js";
import type { PlansStore } from "../store/store.js";
import type { PlansWatcher } from "../watch/watch.js";
import type { OverlayTracker } from "../overlay/tracker.js";
import type { SessionRegistry } from "../sessions/sessions.js";
import type { Dispatcher } from "../dispatch/dispatch.js";
import type { EventBus } from "../api/events.js";
import type { Links } from "../api/ops.js";
import type { Finding } from "../../core/validate/validate.js";

/** A workspace the daemon has loaded. */
export interface WorkspaceRuntime {
  ws: LoadedWorkspace;
  store: PlansStore;
  watcher?: PlansWatcher;
  /** overlay mode: task-folder tracker */
  overlay?: OverlayTracker;
  links?: Links;
}

/** Shared daemon state passed to route registrars. */
export interface DaemonCtx {
  home: string;
  machine: string;
  workspaces: Map<string, WorkspaceRuntime>;
  /** GL-0367: workspaces that failed to load (name → error) — surfaced on
   * /health and /api/inbox so a bad config is visible, not silently absent */
  loadErrors?: Map<string, string>;
  /** Machine-level findings computed once when the workspaces load. */
  machineFindings?: Finding[];
  sessions: SessionRegistry;
  bus: EventBus;
  /** per-workspace agent launcher (GL-0328) — absent in tests that build ctx by hand */
  dispatchers?: Map<string, Dispatcher>;
  /** TE-0669 / G1: the machine's one superglobal workspace — never in
   *  `workspaces`, so picker/count/dispatch loops cannot leak it. */
  superGlobal?: WorkspaceRuntime;
  /** its registry key — routes and messages name it without a map lookup */
  superGlobalName?: string;
}

/**
 * The error a workspace-scoped route throws when the caller's `ws` does not
 * resolve. With several registered workspaces a bare "no workspace" line
 * misleads — the names exist, the caller must pick one with --ws.
 */
export function workspaceSelectError(ctx: DaemonCtx, ws?: string): NotFoundError {
  // TE-0669: the superglobal workspace resolves for `te superglobal` and
  // `te validate --ws`, never for a project route.
  if (ws && ctx.superGlobalName && ws.toLowerCase() === ctx.superGlobalName.toLowerCase()) {
    return new NotFoundError("the superglobal workspace is not a project — use te superglobal commands for it");
  }
  if (ws) return new NotFoundError(`workspace '${ws}' not registered`);
  if (ctx.workspaces.size === 0) return new NotFoundError("no workspace registered on this machine");
  const names = [...ctx.workspaces.keys()].sort().join(", ");
  return new NotFoundError(
    `${ctx.workspaces.size} workspaces registered (${names}) — add --ws <name> to pick one`,
  );
}

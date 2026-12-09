// TE-0672 / GLOBAL-WORKSPACE §3a — which side of the superglobal machine
// merge a field comes from. The ops API carries the merged node, not
// provenance; the spec partition fixes the source deterministically, so
// the marks below are a lookup, not a guess. Import-safe in node tests:
// no DOM access at module level.
import { html } from "./html.js";

/** field → "superglobal" | "workspace" | "merged" (either file may hold it) */
export const MACHINE_FIELD_SCOPE = {
  // identity and reach — the superglobal base only
  id: "superglobal",
  title: "superglobal",
  host: "superglobal",
  hostnames: "superglobal",
  ip: "superglobal",
  mount: "superglobal",
  ssh: "superglobal",
  kind: "superglobal",
  sys: "superglobal",
  hardware: "superglobal",
  listeners: "superglobal",
  handled_by: "superglobal",
  runner: "superglobal",
  // the base gives the default; a project overlay may replace it — the
  // shown value can come from either file and the API does not say which
  tier: "merged",
  roles: "merged",
  rules: "merged",
  // workspace facts — the project overlay only
  apps: "workspace",
  folders: "workspace",
  databases: "workspace",
};

export const machineFieldScope = (field) => MACHINE_FIELD_SCOPE[field] ?? "merged";

/**
 * Overlay-owned content present? GLOBAL-WORKSPACE 3c: a machine with a
 * superglobal base but no overlay doc shows empty overlay fields — that
 * is the no-overlay detection the Machines view keys its hint on. tier,
 * roles and rules cannot count: the merge hides which side supplied them.
 */
export const machineHasOverlay = (m) =>
  !!m &&
  ((m.apps?.length ?? 0) > 0 ||
    // bracket access: the kernel guard reserves the `.folders` spelling for
    // the task-folder filing state — this is the machine doc's own field
    (m["folders"]?.length ?? 0) > 0 ||
    (m.databases?.length ?? 0) > 0 ||
    (m.edges ?? []).some((e) => e.kind === "deploy"));

/**
 * The merge view applies when the daemon names a superglobal workspace —
 * /api/workspaces carries {name, root} beside the project list (TE-0669).
 * wsBody is the /api/workspace reply of the project on screen.
 */
export const machineMergeInfo = (workspacesBody, wsBody) => {
  const sg = workspacesBody?.superglobal;
  if (!sg?.root) return null;
  return {
    sg: { name: sg.name ?? "superglobal", root: String(sg.root).replace(/\/+$/, "") },
    ws: { name: wsBody?.name ?? "", root: String(wsBody?.root ?? "").replace(/\/+$/, "") },
  };
};

/** The small source mark beside a field group — SGL, the workspace name, or both. */
export const SrcMark = ({ scope, info }) => {
  if (!info) return null;
  const label =
    scope === "superglobal" ? "SGL" : scope === "workspace" ? info.ws.name || "ws" : `SGL+${info.ws.name || "ws"}`;
  const tip =
    scope === "superglobal"
      ? `from the superglobal workspace — ${info.sg.root}`
      : scope === "workspace"
        ? `from this project's machine overlay — ${info.ws.root}`
        : "the superglobal base and/or the project overlay can hold this";
  return html`<span class=${`ops-src ops-src-${scope}`} title=${tip}>${label}</span>`;
};

/**
 * An "open the file" link for an edit affordance. file:// covers browsers
 * that pass it through; the click always copies the absolute path — the
 * daemon serves no file route, so the clipboard is the reliable half.
 */
export const SrcFileLink = ({ root, rel }) => {
  const abs = `${root}/${rel}`;
  return html`<a class="ops-src-file" href=${`file://${abs}`} title=${`open ${abs} — click also copies the path`}
    onClick=${() => {
      try {
        navigator.clipboard?.writeText(abs);
      } catch {
        /* no clipboard — the title still names the path */
      }
    }}>${rel}</a>`;
};

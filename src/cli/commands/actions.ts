import { resolve } from "node:path";
import { daemonApi } from "../client.js";
import { HOLD_ACTION, DRAFT_STATUS, UNBLOCK_REVIEW, UNBLOCK_DONE } from "../pack.js";
import { parseDuration } from "../../core/model/workspace.js";

/**
 * Human action commands (CL-0002): approve, answer, accept, reject, drop,
 * claim, release, renumber — 1:1 with the DM-0005 endpoints.
 */

const opt = (args: string[], n: string) => {
  const i = args.indexOf(n);
  return i === -1 ? undefined : args[i + 1];
};
const positional = (args: string[]) => {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith("--")) i++;
    else out.push(args[i]);
  }
  return out;
};
const wsQ = (args: string[]) => {
  const w = opt(args, "--ws");
  return w ? `?ws=${encodeURIComponent(w)}` : "";
};

/** TE-0593: `--mandate M-NNNN` rides the body of a powered human action —
 *  the daemon's mandateCheck decides whether it may. */
const mandateBody = (args: string[]) => {
  const m = opt(args, "--mandate");
  return m?.trim() ? { mandate: m.trim().toUpperCase() } : {};
};
/** args minus the `--mandate <id>` pair — positional() eats the word after
 *  every --flag, so a boolean flag before --mandate would leak the id into
 *  the positionals; the pair leaves before it runs. */
const withoutMandate = (args: string[]) => {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--mandate") i++;
    else out.push(args[i]);
  }
  return out;
};
/** args minus the `--app <ids>` / `--cross-cutting <reason>` pairs — same
 *  shape as withoutMandate; the values ride the body, not the positionals. */
const withoutApproveFix = (args: string[]) => {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--app" || args[i] === "--cross-cutting") i++;
    else out.push(args[i]);
  }
  return out;
};

async function act(
  action: string,
  args: string[],
  body?: Record<string, unknown>,
  home?: string,
): Promise<number> {
  const [id] = positional(args);
  if (!id) {
    process.stderr.write(`usage: te ${action} <ID> [options] [--ws <name>]\n`);
    return 2;
  }
  const r = (await daemonApi(
    "POST",
    `/api/items/${encodeURIComponent(id.toUpperCase())}/${action}${wsQ(args)}`,
    body ?? {},
    home,
  )) as { meta?: { status?: string } };
  process.stdout.write(`${id.toUpperCase()} → ${r.meta?.status ?? action}\n`);
  return 0;
}

/** `te approve A B C` — one call per id; stops at the first refusal. */
async function each(
  action: string,
  args: string[],
  home?: string,
  body: Record<string, unknown> = {},
): Promise<number> {
  const ids = positional(args);
  if (ids.length < 2) return act(action, args, body, home);
  const flags = args.filter((a, i) => a.startsWith("--") || args[i - 1]?.startsWith("--"));
  for (const id of ids) {
    const code = await act(action, [id, ...flags], body, home);
    if (code) return code;
  }
  return 0;
}

/** `te approve A B C [--as <person>] [--app <id>[,<id>]] [--cross-cutting <reason>]`
 *  — one call per id; stops at the first refusal. `--as` names the approving
 *  person on a unit_approver row. TE-0765: --app writes '<key>: **' Touches
 *  entries and --cross-cutting writes the mark — the human's one-step fix
 *  for an approval the App link refuses (quote a multi-word reason). */
export const approveCmd = (args: string[], home?: string) => {
  const as = opt(args, "--as");
  const app = opt(args, "--app");
  const crossCutting = opt(args, "--cross-cutting");
  return each("approve", withoutApproveFix(withoutMandate(args)), home, {
    ...(as ? { as } : {}),
    ...(app ? { app: app.split(",").map((s) => s.trim()).filter(Boolean) } : {}),
    ...(crossCutting ? { cross_cutting: crossCutting } : {}),
    ...mandateBody(args),
  });
};
/** `te accept <ID> [--force] [--mandate M-NNNN]` — --force accepts while dependencies are still open (TE-0194). */
export const acceptCmd = (args: string[], home?: string) =>
  each("accept", withoutMandate(args), home, {
    ...(args.includes("--force") ? { force: true } : {}),
    ...mandateBody(args),
  });
export const humanClaimCmd = (args: string[], home?: string) => act("claim", args, {}, home);

export async function answerCmd(args: string[], home?: string): Promise<number> {
  const pos = positional(withoutMandate(args));
  const [id, ...rest] = pos;
  const text = opt(args, "--option") ?? rest.join(" ");
  if (!id || !text) {
    process.stderr.write("usage: te answer <ID> <text> [--ws <name>]\n");
    return 2;
  }
  return act("answer", withoutMandate(args), { text, ...mandateBody(args) }, home);
}

export async function rejectCmd(args: string[], home?: string): Promise<number> {
  const pos = positional(withoutMandate(args));
  const [id, ...rest] = pos;
  if (!id) {
    process.stderr.write("usage: te reject <ID> [reason] [--release] [--ws <name>]\n");
    return 2;
  }
  return act(
    "reject",
    withoutMandate(args),
    {
      reason: rest.join(" "),
      ...(args.includes("--release") ? { release: true } : {}),
      ...mandateBody(args),
    },
    home,
  );
}

export async function dropCmd(args: string[], home?: string): Promise<number> {
  const pos = positional(args);
  const [id, ...rest] = pos;
  if (!id) {
    process.stderr.write("usage: te drop <ID> [reason] [--ws <name>]\n");
    return 2;
  }
  return act("drop", args, { reason: rest.join(" ") }, home);
}

export const undropCmd = (args: string[], home?: string) => act("undrop", args, {}, home);

/** `te unflag <ID>` — dismiss an agent's drop flag; the item stays. */
export const unflagCmd = (args: string[], home?: string) => act("unflag", args, {}, home);

/**
 * `te deps <ID> [refs…]` — replace an item's depends_on; `--off` clears it.
 * Refs may carry a `<workspace>:` prefix like reparent's.
 */
export async function depsCmd(args: string[], home?: string): Promise<number> {
  const off = args.includes("--off");
  const [id, ...refs] = positional(args.filter((a) => a !== "--off"));
  if (!id || (!refs.length && !off)) {
    process.stderr.write("usage: te deps <ID> [REF…|--off] [--ws <name>]\n");
    return 2;
  }
  // uppercase the id part only — a `ws:` workspace prefix stays as written
  const ref = (r: string) => {
    const i = r.indexOf(":");
    return i === -1 ? r.toUpperCase() : `${r.slice(0, i)}:${r.slice(i + 1).toUpperCase()}`;
  };
  const r = (await daemonApi(
    "POST",
    `/api/items/${encodeURIComponent(id.toUpperCase())}/deps${wsQ(args)}`,
    { depends_on: off ? [] : refs.map(ref) },
    home,
  )) as { depends_on?: string[] };
  process.stdout.write(`${id.toUpperCase()} → depends on ${r.depends_on?.join(", ") || "nothing"}\n`);
  return 0;
}

/**
 * TE-0704: `te mirror <ws:ID>` — the human's cross-workspace bridge: a
 * local draft stands in for the source item so a dependency may name it
 * (deps must be local). Idempotent — a rerun names the existing mirror.
 */
export async function mirrorCmd(args: string[], home?: string): Promise<number> {
  const [ref] = positional(args);
  if (!ref) {
    process.stderr.write("usage: te mirror <ws:ID> [--ws <name>]\n");
    return 2;
  }
  const r = (await daemonApi("POST", `/api/mirror${wsQ(args)}`, { ref }, home)) as {
    id?: string;
    project?: string;
    created?: boolean;
  };
  process.stdout.write(
    r.created ? `${r.id} mirrors ${ref} (project ${r.project})\n` : `${ref} already mirrored as ${r.id}\n`,
  );
  return 0;
}

/**
 * `te relate <ID> [refs…]` — replace an item's relates (loose references,
 * e.g. the idea a plan was generated from); `--off` clears it.
 */
export async function relateCmd(args: string[], home?: string): Promise<number> {
  const off = args.includes("--off");
  const [id, ...refs] = positional(args.filter((a) => a !== "--off"));
  if (!id || (!refs.length && !off)) {
    process.stderr.write("usage: te relate <ID> [REF…|--off] [--ws <name>]\n");
    return 2;
  }
  // uppercase the id part only — a `ws:` workspace prefix stays as written
  const ref = (r: string) => {
    const i = r.indexOf(":");
    return i === -1 ? r.toUpperCase() : `${r.slice(0, i)}:${r.slice(i + 1).toUpperCase()}`;
  };
  const r = (await daemonApi(
    "POST",
    `/api/items/${encodeURIComponent(id.toUpperCase())}/relate${wsQ(args)}`,
    { relates: off ? [] : refs.map(ref) },
    home,
  )) as { relates?: string[] };
  process.stdout.write(`${id.toUpperCase()} → relates to ${r.relates?.join(", ") || "nothing"}\n`);
  return 0;
}

/**
 * `te found-by <ID> [refs…]` — set an item's found_by (loose references,
 * the items where the problem was found); `--off` clears it.
 */
export async function foundByCmd(args: string[], home?: string): Promise<number> {
  const off = args.includes("--off");
  const [id, ...refs] = positional(args.filter((a) => a !== "--off"));
  if (!id || (!refs.length && !off)) {
    process.stderr.write("usage: te found-by <ID> [REF…|--off] [--ws <name>]\n");
    return 2;
  }
  // uppercase the id part only — a `ws:` workspace prefix stays as written
  const ref = (r: string) => {
    const i = r.indexOf(":");
    return i === -1 ? r.toUpperCase() : `${r.slice(0, i)}:${r.slice(i + 1).toUpperCase()}`;
  };
  const r = (await daemonApi(
    "POST",
    `/api/items/${encodeURIComponent(id.toUpperCase())}/found-by${wsQ(args)}`,
    { found_by: off ? [] : refs.map(ref) },
    home,
  )) as { found_by?: string[] };
  process.stdout.write(`${id.toUpperCase()} → found by ${r.found_by?.join(", ") || "nothing"}\n`);
  return 0;
}

/** `te hold <ID> [reason]` — park a draft/ready item; agents can't see or claim it. */
export async function holdCmd(args: string[], home?: string): Promise<number> {
  const [id, ...rest] = positional(withoutMandate(args));
  if (!id) {
    process.stderr.write("usage: te hold <ID> [reason] [--ws <name>]\n");
    return 2;
  }
  return act(HOLD_ACTION, withoutMandate(args), {
    reason: rest.join(" "),
    ...mandateBody(args),
  }, home);
}

/**
 * `te delay <ID> <when>|--clear` — hold until an ISO datetime or a relative
 * period (+2h, +1d); --clear removes the date and resumes the item.
 */
export async function delayCmd(args: string[], home?: string): Promise<number> {
  const clear = args.includes("--clear");
  const [id, when] = positional(args.filter((a) => a !== "--clear"));
  if (!id || (!clear && !when)) {
    process.stderr.write("usage: te delay <ID> <ISO-datetime|+period> [--ws <name>] | te delay <ID> --clear [--ws <name>]\n");
    return 2;
  }
  let body: Record<string, unknown> = { clear: true };
  if (!clear) {
    try {
      const isoInput = /^\d{4}-\d{2}-\d{2}([T ].*)?$/.test(when!);
      const ms = when!.startsWith("+")
        ? Date.now() + parseDuration(when!.slice(1))
        : isoInput
          ? Date.parse(when!)
          : Number.NaN;
      if (!Number.isFinite(ms)) throw new Error("bad date");
      body = { ready_at: new Date(ms).toISOString() };
    } catch {
      process.stderr.write(`te delay: bad time '${when}' — use an ISO datetime or +<period> like +2h or +1d\n`);
      return 2;
    }
  }
  const r = (await daemonApi(
    "POST",
    `/api/items/${encodeURIComponent(id.toUpperCase())}/delay${wsQ(args)}`,
    body,
    home,
  )) as { meta?: { status?: string; ready_at?: string } };
  process.stdout.write(
    clear
      ? `${id.toUpperCase()} → ${r.meta?.status ?? "?"} (delay cleared)\n`
      : `${id.toUpperCase()} → ${r.meta?.status ?? "?"} until ${body.ready_at}\n`,
  );
  return 0;
}

/** ISO date/datetime or a relative +period — the input shape te delay uses. */
const validWhenInput = (when: string): boolean => {
  if (when.startsWith("+")) {
    try {
      return parseDuration(when.slice(1)) > 0;
    } catch {
      return false;
    }
  }
  return /^\d{4}-\d{2}-\d{2}([T ].*)?$/.test(when) && !Number.isNaN(Date.parse(when));
};

/**
 * `te remind <ID> [<ID>...] <when> [--note <text>]` — one reminder write per
 * named item; the final positional word is the date or +period.
 */
export async function remindCmd(args: string[], home?: string): Promise<number> {
  const note = opt(args, "--note");
  const pos = positional(args);
  const when = pos.at(-1);
  const ids = pos.slice(0, -1);
  if (!ids.length || !when) {
    process.stderr.write("usage: te remind <ID> [<ID>...] <ISO-datetime|+period> [--note <text>] [--ws <name>]\n");
    return 2;
  }
  if (!validWhenInput(when)) {
    process.stderr.write(`te remind: bad time '${when}' — use an ISO datetime or +<period> like +2h or +1d\n`);
    return 2;
  }
  for (const id of ids) {
    const r = (await daemonApi(
      "POST",
      `/api/items/${encodeURIComponent(id.toUpperCase())}/remind${wsQ(args)}`,
      { when, ...(note !== undefined ? { note } : {}) },
      home,
    )) as { meta?: Record<string, unknown> };
    process.stdout.write(`${id.toUpperCase()} → reminder ${String(r.meta?.remind_at ?? when)}\n`);
  }
  return 0;
}

/** `te snooze <ID> <period>` — move the item's reminder forward from now. */
export async function snoozeCmd(args: string[], home?: string): Promise<number> {
  const [id, period] = positional(args);
  if (!id || !period || !/^\+?\d+(?:\.\d+)?(ms|s|m|h|d)$/.test(period)) {
    process.stderr.write("usage: te snooze <ID> <period> [--ws <name>]  (for example 2h, +1d)\n");
    return 2;
  }
  const r = (await daemonApi(
    "POST",
    `/api/items/${encodeURIComponent(id.toUpperCase())}/snooze${wsQ(args)}`,
    { period },
    home,
  )) as { meta?: Record<string, unknown> };
  process.stdout.write(`${id.toUpperCase()} → reminder snoozed until ${String(r.meta?.remind_at ?? "?")}\n`);
  return 0;
}

/** `te dismiss <ID>` — clear the item's reminder date and note. */
export async function dismissCmd(args: string[], home?: string): Promise<number> {
  const [id] = positional(args);
  if (!id) {
    process.stderr.write("usage: te dismiss <ID> [--ws <name>]\n");
    return 2;
  }
  await daemonApi("POST", `/api/items/${encodeURIComponent(id.toUpperCase())}/dismiss${wsQ(args)}`, {}, home);
  process.stdout.write(`${id.toUpperCase()} → reminder dismissed\n`);
  return 0;
}

/** `te archive <ID> [reason]` — hide an item (status kept); `te unarchive <ID>`. */
export async function archiveCmd(args: string[], home?: string): Promise<number> {
  const [id, ...rest] = positional(args);
  if (!id) {
    process.stderr.write("usage: te archive <ID> [reason] [--ws <name>]\n");
    return 2;
  }
  return act("archive", args, { reason: rest.join(" ") }, home);
}
export const unarchiveCmd = (args: string[], home?: string) => act("unarchive", args, {}, home);

/** `te star <ID> [yellow|red|green|blue]` / `te unstar <ID>` — the human's board bookmark. */
export async function starCmd(args: string[], home?: string): Promise<number> {
  const [id, color] = positional(args);
  if (!id) {
    process.stderr.write("usage: te star <ID> [yellow|red|green|blue] [--ws <name>]\n");
    return 2;
  }
  return act("star", args, { color }, home);
}
export const unstarCmd = (args: string[], home?: string) => act("unstar", args, {}, home);

/** `te delete <ID> [reason] --yes` — remove from tracking; the task file stays, untagged. */
export async function deleteCmd(args: string[], home?: string): Promise<number> {
  const [id, ...rest] = positional(args);
  if (!id || !args.includes("--yes")) {
    process.stderr.write(
      "usage: te delete <ID> [reason] --yes [--ws <name>]\n" +
        "removes the item from TeamEngage; its task file stays as plain Markdown (te: line removed, path ignored)\n",
    );
    return 2;
  }
  return act("delete", args, { reason: rest.join(" ") }, home);
}

/**
 * `te key <ID>` — dependents wait for this task's acceptance;
 * `te key <ID> --review` — they may start once it is in review;
 * `te key <ID> --off` — back to the workspace default.
 */
export async function keyCmd(args: string[], home?: string): Promise<number> {
  const [id] = positional(args.filter((a) => a !== "--off" && a !== "--review"));
  if (!id) {
    process.stderr.write("usage: te key <ID> [--review|--off] [--ws <name>]\n");
    return 2;
  }
  const on = args.includes("--off") ? "default" : args.includes("--review") ? UNBLOCK_REVIEW : UNBLOCK_DONE;
  const r = (await daemonApi(
    "POST",
    `/api/items/${encodeURIComponent(id.toUpperCase())}/unblocks${wsQ(args)}`,
    { on },
    home,
  )) as { unblocks_on?: string };
  process.stdout.write(
    `${id.toUpperCase()}: ${r.unblocks_on === UNBLOCK_DONE ? "key task — dependents wait for acceptance" : r.unblocks_on === UNBLOCK_REVIEW ? "dependents may start at review" : "workspace default"}\n`,
  );
  return 0;
}

/**
 * `te tier <ID> light|standard|heavy|any [--reset]` — the least capable model
 * tier that may claim it; `--reset` zeroes its failed attempts.
 */
export async function tierCmd(args: string[], home?: string): Promise<number> {
  const [id, tier] = positional(args.filter((a) => a !== "--reset"));
  if (!id || !tier || !["light", "standard", "heavy", "any"].includes(tier)) {
    process.stderr.write("usage: te tier <ID> light|standard|heavy|any [--reset] [--ws <name>]\n");
    return 2;
  }
  return act("tier", args, { tier, reset: args.includes("--reset") }, home);
}

/** `te unhold <ID>` — release a hold → ready. */
export const unholdCmd = (args: string[], home?: string) => act("unhold", args, {}, home);

/** `te draft <ID> [reason]` — send a ready, held or done item back to draft. */
export async function draftCmd(args: string[], home?: string): Promise<number> {
  const [id, ...rest] = positional(args);
  if (!id) {
    process.stderr.write("usage: te draft <ID> [reason] [--ws <name>]\n");
    return 2;
  }
  return act(DRAFT_STATUS, args, { reason: rest.join(" ") }, home);
}

/** `te done <ID> [note]` — mark done from any status (no review, no merge). */
export async function doneCmd(args: string[], home?: string): Promise<number> {
  const pos = positional(args);
  const [id, ...rest] = pos;
  if (!id) {
    process.stderr.write("usage: te done <ID> [note] [--ws <name>]\n");
    return 2;
  }
  return act("complete", args, { note: rest.join(" ") }, home);
}

export async function releaseCmd(args: string[], home?: string): Promise<number> {
  const pos = positional(args);
  const [id, ...rest] = pos;
  if (!id) {
    process.stderr.write("usage: te release <ID> [note] [--ws <name>]\n");
    return 2;
  }
  return act("release", args, { note: rest.join(" ") }, home);
}

export async function rollbackCmd(args: string[], home?: string): Promise<number> {
  const [id] = positional(args);
  if (!id) {
    process.stderr.write("usage: te rollback <ID> [--yes] [--ws <name>]\n");
    return 2;
  }
  if (!args.includes("--yes") && process.stdin.isTTY) {
    const { createInterface } = await import("node:readline/promises");
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    const a = await rl.question(`restore snapshots over live targets for ${id.toUpperCase()}? [y/N] `);
    rl.close();
    if (!/^y/i.test(a.trim())) return 1;
  }
  const r = (await act("rollback", args, { force: args.includes("--force") }, home)) as number;
  return r;
}

/**
 * `te attach <ID> <file> --caption "…" [--domain x]… [--sensitive]` — copy a
 * file (inside the task folder) to `.artifacts/<project>/<id>-<name>` and add
 * the line to the item's `## Artifacts`. `te detach <ID> <path>` removes the
 * line; the file stays.
 */
export async function attachCmd(args: string[], home?: string): Promise<number> {
  const sensitive = args.includes("--sensitive");
  const filtered = args.filter((a) => a !== "--sensitive");
  const [id, file] = positional(filtered);
  const caption = opt(args, "--caption") ?? "";
  const domains: string[] = [];
  for (let i = 0; i < args.length; i++) if (args[i] === "--domain" && args[i + 1]) domains.push(args[++i]);
  if (!id || !file || !caption) {
    process.stderr.write(
      'usage: te attach <ID> <file> --caption "…" [--domain x]... [--sensitive] [--ws <name>]\n' +
        "the file must live inside the task folder — it is copied to .artifacts/<project>/<id>-<name>\n",
    );
    return 2;
  }
  const r = (await daemonApi(
    "POST",
    `/api/items/${encodeURIComponent(id.toUpperCase())}/attach${wsQ(args)}`,
    { path: resolve(file), caption, domains, sensitive },
    home,
  )) as { path?: string; already?: boolean; warning?: string };
  process.stdout.write(`${id.toUpperCase()} → .artifacts/${r.path}${r.already ? " (already attached)" : ""}\n`);
  if (r.warning) process.stderr.write(`warning: ${r.warning}\n`);
  return 0;
}

export async function detachCmd(args: string[], home?: string): Promise<number> {
  const [id, p] = positional(args);
  if (!id || !p) {
    process.stderr.write("usage: te detach <ID> <path-under-.artifacts> [--ws <name>]\n");
    return 2;
  }
  await daemonApi(
    "POST",
    `/api/items/${encodeURIComponent(id.toUpperCase())}/detach${wsQ(args)}`,
    { path: p },
    home,
  );
  process.stdout.write(`${id.toUpperCase()} → detached ${p} (file kept)\n`);
  return 0;
}

export async function renumberCmd(args: string[], home?: string): Promise<number> {
  const [oldId, newId] = positional(args);
  if (!oldId || !newId) {
    process.stderr.write("usage: te renumber <OLD> <NEW> [--ws <name>]\n");
    return 2;
  }
  await daemonApi("POST", `/api/renumber${wsQ(args)}`, { old: oldId, new: newId }, home);
  process.stdout.write(`${oldId} → ${newId}\n`);
  return 0;
}

/**
 * `te feature <EPIC> <FEATURE>` — an existing epic names the feature it
 * delivers (the plan→feature edge); `te feature <EPIC> --off` clears it.
 */
export async function featureCmd(args: string[], home?: string): Promise<number> {
  const off = args.includes("--off");
  const [id, feature] = positional(args.filter((a) => a !== "--off"));
  if (!id || (!feature && !off)) {
    process.stderr.write("usage: te feature <EPIC> <FEATURE|--off> [--ws <name>]\n");
    return 2;
  }
  // uppercase the id part only — a `ws:` workspace prefix stays as written
  const ref = (r: string) => {
    const i = r.indexOf(":");
    return i === -1 ? r.toUpperCase() : `${r.slice(0, i)}:${r.slice(i + 1).toUpperCase()}`;
  };
  const r = (await daemonApi(
    "POST",
    `/api/items/${encodeURIComponent(id.toUpperCase())}/feature${wsQ(args)}`,
    { feature: off ? null : ref(feature!) },
    home,
  )) as { feature?: string };
  process.stdout.write(`${id.toUpperCase()} → feature ${r.feature ?? "cleared"}\n`);
  return 0;
}

/**
 * `te reparent <ID> <PARENT>` — make <ID> a part of the plan <PARENT>
 * (usually an epic); `te reparent <ID> --off` clears the parent.
 */
export async function reparentCmd(args: string[], home?: string): Promise<number> {
  const off = args.includes("--off");
  const [id, parent] = positional(args.filter((a) => a !== "--off"));
  if (!id || (!parent && !off)) {
    process.stderr.write("usage: te reparent <ID> <PARENT|--off> [--ws <name>]\n");
    return 2;
  }
  // uppercase the id part only — a `ws:` workspace prefix stays as written
  const ref = (r: string) => {
    const i = r.indexOf(":");
    return i === -1 ? r.toUpperCase() : `${r.slice(0, i)}:${r.slice(i + 1).toUpperCase()}`;
  };
  const r = (await daemonApi(
    "POST",
    `/api/items/${encodeURIComponent(id.toUpperCase())}/reparent${wsQ(args)}`,
    { parent: off ? null : ref(parent!) },
    home,
  )) as { parent?: string };
  process.stdout.write(`${id.toUpperCase()} → parent ${r.parent ?? "cleared"}\n`);
  return 0;
}

/**
 * `te tell <ID> [--urgent|--normal] <text>` — send a message to the item's
 * holder (TE-0285/T1). 'stop', 'pause' or 'halt' in the text makes it urgent
 * by default; --normal overrides. An item with no holder keeps it queued for
 * the next claimer.
 */
export async function tellCmd(args: string[], home?: string): Promise<number> {
  // --urgent/--normal are boolean flags — positional() would eat the next word
  const [id, ...rest] = positional(args.filter((a) => a !== "--urgent" && a !== "--normal"));
  const text = rest.join(" ").trim();
  const priority = args.includes("--urgent")
    ? "urgent"
    : args.includes("--normal")
      ? "normal"
      : opt(args, "--priority");
  if (!id || !text) {
    process.stderr.write("usage: te tell <ID> [--urgent|--normal] <text> [--ws <name>]\n");
    return 2;
  }
  const r = (await daemonApi(
    "POST",
    `/api/items/${encodeURIComponent(id.toUpperCase())}/tell${wsQ(args)}`,
    { text, ...(priority ? { priority } : {}) },
    home,
  )) as { id?: string; priority?: string; session?: string };
  process.stdout.write(
    `${r.id ?? "?"} [${r.priority ?? "normal"}] → ${r.session ?? "queued for the next claimer"}\n`,
  );
  return 0;
}

/**
 * `te supersede <id> --line "old" --correct "new" [--stream s] [--reason r]`
 * (TE-0388 / K4) — append a correction to a record stream; the record id is
 * the item for a section stream, D-NNNN for decision, #domain for lesson.
 */
export async function supersedeCmd(args: string[], home?: string): Promise<number> {
  const [id] = positional(args);
  const line = opt(args, "--line");
  const correct = opt(args, "--correct");
  if (!id || !line || !correct) {
    process.stderr.write(
      'usage: te supersede <id> --line "old" --correct "new" [--stream s] [--reason r] [--ws <name>]\n',
    );
    return 2;
  }
  await daemonApi(
    "POST",
    `/api/supersede${wsQ(args)}`,
    { id, stream: opt(args, "--stream"), line, correct, reason: opt(args, "--reason") },
    home,
  );
  process.stdout.write(`${id} superseded\n`);
  return 0;
}

/**
 * `te set <ID> field=value [field=value ...] [--clear field] [--ws w]`
 * (TE-0658) — set the pack-declared editable fields in one write. Values
 * travel as strings; the daemon checks each against the field's kind
 * (a `[ ... ]`/`{ ... }` value is parsed as JSON first). --clear sends
 * null, which empties an optional field.
 */
export async function setCmd(args: string[], home?: string): Promise<number> {
  const clears: string[] = [];
  const pairs: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--clear") {
      if (args[i + 1] !== undefined) clears.push(args[i + 1]);
      i++;
    } else if (!args[i].startsWith("--")) {
      pairs.push(args[i]);
    } else {
      i++; // every other --flag eats its value (positional()'s rule)
    }
  }
  const [id, ...assigns] = pairs;
  if (!id || (!assigns.length && !clears.length)) {
    process.stderr.write("usage: te set <ID> field=value [field=value ...] [--clear field] [--ws w]\n");
    return 2;
  }
  const body: Record<string, unknown> = {};
  for (const a of assigns) {
    const eq = a.indexOf("=");
    if (eq <= 0) {
      process.stderr.write(`te set: '${a}' is not field=value\n`);
      return 2;
    }
    const name = a.slice(0, eq);
    const raw = a.slice(eq + 1);
    if (raw.startsWith("[") || raw.startsWith("{")) {
      try {
        body[name] = JSON.parse(raw);
        continue;
      } catch {
        /* not JSON — send the string and let the daemon judge it */
      }
    }
    body[name] = raw;
  }
  for (const f of clears) body[f] = null;
  await daemonApi(
    "POST",
    `/api/items/${encodeURIComponent(id.toUpperCase())}/fields${wsQ(args)}`,
    body,
    home,
  );
  const names = [...Object.keys(body)];
  process.stdout.write(`${id.toUpperCase()} → set ${names.join(", ")}\n`);
  return 0;
}

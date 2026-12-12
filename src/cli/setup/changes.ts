/**
 * src/cli/setup/changes.ts — shared preview, consent, backup, apply and
 * removal over a SetupPlan (TE-0736).
 *
 * An adapter's plan() returns pure data; this module turns it into file
 * system changes — or doesn't, when the user cancels or a step is
 * unsafe. The rules the acceptance items pin down:
 *
 *   - Preview and cancellation write nothing. previewPlan() is pure;
 *     applyPlan()/removePlan() only write after confirm() passes.
 *   - Config entries merge, never rewrite: each format editor touches
 *     only the teamengage entry, so comments, other servers,
 *     permissions and user instructions survive. A file that cannot be
 *     edited safely becomes a manual step.
 *   - A second identical setup has no diff: entries that already match,
 *     files that already match their source and links that already
 *     point at their source come back "unchanged".
 *   - Conflicting entries require a choice: a different entry under the
 *     same key, a file with different content, or a link pointing
 *     elsewhere surfaces as a ChangeConflict — onConflict decides, and
 *     the default answer is "manual" (a step for the user), never a
 *     silent overwrite.
 *   - An interrupted write leaves the original available: every write
 *     is a temp file plus rename, and the original is copied to the
 *     backup root first. Backups live under ~/.teamengage/setup-backups
 *     — private, and outside the project even for workspace setups.
 *   - Removal preserves later user edits and other clients: only what
 *     the plan still describes is undone. A link another selected
 *     integration still needs (listed in `keep` plans) survives, and a
 *     source rooted inside the workspace may only link inside the
 *     workspace — pack skills stay in their own workspace.
 *
 * SetupChange.target is one string, so each kind encodes its payload —
 * adapters build changes with the helpers below, never by hand:
 *
 *   config-edit  "<file>" or "<file>#/<pointer>"   servers map pointer
 *   file-write   "<dest> <- <source>"              copy source to dest
 *   symlink      "<link> -> <source>"              link points at source
 *   command      "<command line>"                  run through the shell
 *   manual       "<what the user must do>"         never written
 */

import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { basename, dirname, join, resolve, sep } from "node:path";
import { skillState } from "../commands/skills.js";
import {
  defaultServersPointer,
  editorForFormat,
  formatForFile,
  type FormatEditor,
} from "./formats/index.js";
import type { ServerSpec, SetupChange, SetupEnv, SetupPlan, SetupResult } from "./types.js";

/** the key every setup writes under the client's servers map */
export const SETUP_SERVER_NAME = "teamengage";

/** the client-shaped value a ServerSpec lands as in a config file */
export function serverEntryFor(spec: ServerSpec): Record<string, unknown> {
  if (spec.transport === "http") return { url: spec.url };
  const entry: Record<string, unknown> = { command: spec.command };
  if (spec.args !== undefined && spec.args.length > 0) entry.args = spec.args;
  if (spec.env !== undefined) entry.env = spec.env;
  return entry;
}

// --- change builders: the target encodings adapters use ---------------

/** a config-edit change — `pointer` is the servers-map path, default per format */
export function configEdit(file: string, pointer: string[] | undefined, note: string): SetupChange {
  const suffix = pointer === undefined ? "" : `#/${pointer.join("/")}`;
  return { kind: "config-edit", target: `${file}${suffix}`, note };
}

/** a file-write change — copy `source` to `dest` */
export function fileCopy(dest: string, source: string, note: string): SetupChange {
  if (dest.includes(" <- ") || source.includes(" <- ")) {
    throw new Error("file-write paths must not contain ' <- '");
  }
  return { kind: "file-write", target: `${dest} <- ${source}`, note };
}

/** a symlink change — `link` points at `source` */
export function linkTo(link: string, source: string, note: string): SetupChange {
  if (link.includes(" -> ") || source.includes(" -> ")) {
    throw new Error("symlink paths must not contain ' -> '");
  }
  return { kind: "symlink", target: `${link} -> ${source}`, note };
}

/** a command change — the client-supported registration command */
export function runCommand(command: string, note: string): SetupChange {
  return { kind: "command", target: command, note };
}

/** a manual change — the step only the user can do */
export function manualStep(what: string, note: string): SetupChange {
  return { kind: "manual", target: what, note };
}

// --- resolved targets ---------------------------------------------------

interface ResolvedChange {
  change: SetupChange;
  /** decoding failed — the change lands as a manual step */
  malformed?: string;
  file?: string;
  pointer?: string[];
  link?: string;
  source?: string;
  command?: string;
  what?: string;
}

function parsePointer(raw: string): string[] | undefined {
  const segments = raw.split("/").filter((s) => s !== "");
  return segments.length === 0 ? undefined : segments;
}

function resolveChange(env: SetupEnv, change: SetupChange): ResolvedChange {
  const out: ResolvedChange = { change };
  switch (change.kind) {
    case "config-edit": {
      const hash = change.target.lastIndexOf("#");
      const file = hash === -1 ? change.target : change.target.slice(0, hash);
      if (file === "") {
        out.malformed = `config-edit target '${change.target}' has no file`;
        break;
      }
      out.file = file;
      out.pointer =
        hash === -1
          ? defaultServersPointer(formatForFile(file))
          : parsePointer(change.target.slice(hash + 1));
      if (out.pointer === undefined) {
        out.malformed = `config-edit target '${change.target}' has an empty pointer`;
      }
      break;
    }
    case "file-write": {
      const i = change.target.indexOf(" <- ");
      if (i === -1) {
        out.malformed = `file-write target '${change.target}' lacks '<dest> <- <source>'`;
        break;
      }
      out.file = change.target.slice(0, i);
      out.source = change.target.slice(i + 4);
      break;
    }
    case "symlink": {
      const i = change.target.indexOf(" -> ");
      if (i === -1) {
        out.malformed = `symlink target '${change.target}' lacks '<link> -> <source>'`;
        break;
      }
      out.link = change.target.slice(0, i);
      out.source = change.target.slice(i + 4);
      break;
    }
    case "command":
      out.command = change.target;
      if (out.command.trim() === "") out.malformed = "empty command change";
      break;
    case "manual":
      out.what = change.target;
      break;
  }
  // every path a change touches is resolved under the env's roots only
  for (const key of ["file", "link", "source"] as const) {
    if (out[key] !== undefined) out[key] = resolve(env.home, out[key] as string);
  }
  return out;
}

/** a link sourced inside the workspace may only land inside it (pack boundary) */
function crossesPackBoundary(env: SetupEnv, link: string, source: string): boolean {
  if (env.workspaceRoot === undefined) return false;
  const root = resolve(env.workspaceRoot);
  const under = (p: string) => p === root || p.startsWith(root + sep);
  return under(source) && !under(link);
}

// --- preview --------------------------------------------------------------

/** what a change would do — computed without writing anything */
export type ChangeEffect =
  | "create" // the target does not exist — it will be created
  | "modify" // the target exists — one entry/link/file will change
  | "unchanged" // already in the desired state — no diff
  | "retained" // removal: left in place — another integration needs it
  | "conflict" // something different sits there — needs a choice
  | "manual" // cannot be applied safely — a step for the user
  | "command"; // a client command to run

/** a change whose target holds something other than what the plan wants */
export interface ChangeConflict {
  change: SetupChange;
  /** the file or link in dispute */
  target: string;
  /** what is there now (the entry value, or a short description) */
  existing: unknown;
  /** what the plan wants there */
  proposed: unknown;
  /** one line for the preview */
  note: string;
}

/** one resolved change in a preview */
export interface ChangePreview {
  change: SetupChange;
  effect: ChangeEffect;
  /** the one-line human description */
  line: string;
  conflict?: ChangeConflict;
}

/** the full preview — pure data, shared by apply, remove and the prompt */
export interface PlanPreview {
  plan: SetupPlan;
  mode: "apply" | "remove";
  changes: ChangePreview[];
  /** every line, in order, for the consent prompt */
  lines: string[];
  /** steps only the user can do (manual changes + plan.userActions) */
  userActions: string[];
}

export type ConflictChoice = "keep" | "replace" | "manual";

interface PreviewOpts {
  mode: "apply" | "remove";
  /** plans still installed — their links survive removal */
  keep?: SetupPlan[];
}

function previewConfigEdit(
  plan: SetupPlan,
  r: ResolvedChange,
  mode: "apply" | "remove",
): ChangePreview {
  const { change, file } = r;
  const editor = editorForFormat(formatForFile(file!));
  if (editor === undefined) {
    return manualPreview(change, `${file}: no safe edit method for this format — do it by hand`);
  }
  const exists = existsSync(file!);
  const text = exists ? readFileSync(file!, "utf8") : "";
  const read = editor.readEntry(text, r.pointer!, SETUP_SERVER_NAME);
  if (!read.ok) return manualPreview(change, `${file}: ${read.reason}`);
  const desired = editor.canonicalEntry(r.pointer!, SETUP_SERVER_NAME, serverEntryFor(plan.server));

  if (mode === "apply") {
    if (!exists || !read.found) {
      return {
        change,
        effect: exists ? "modify" : "create",
        line: `${exists ? "add" : "create"} the '${SETUP_SERVER_NAME}' entry in ${file}`,
      };
    }
    if (editor.entriesEqual(read.value, desired)) {
      return { change, effect: "unchanged", line: `${file}: '${SETUP_SERVER_NAME}' already set` };
    }
    return {
      change,
      effect: "conflict",
      line: `${file}: a different '${SETUP_SERVER_NAME}' entry exists`,
      conflict: {
        change,
        target: file!,
        existing: read.value,
        proposed: serverEntryFor(plan.server),
        note: `${file} already has a different '${SETUP_SERVER_NAME}' entry`,
      },
    };
  }

  // removal: take out only the entry the plan describes
  if (!exists || !read.found) {
    return { change, effect: "unchanged", line: `${file}: no '${SETUP_SERVER_NAME}' entry` };
  }
  if (!editor.entriesEqual(read.value, desired)) {
    return {
      change,
      effect: "conflict",
      line: `${file}: the '${SETUP_SERVER_NAME}' entry was edited after setup`,
      conflict: {
        change,
        target: file!,
        existing: read.value,
        proposed: "remove the entry",
        note: `${file}: the '${SETUP_SERVER_NAME}' entry was edited after setup — remove it by hand or confirm`,
      },
    };
  }
  return { change, effect: "modify", line: `remove the '${SETUP_SERVER_NAME}' entry from ${file}` };
}

function previewFileWrite(r: ResolvedChange, mode: "apply" | "remove"): ChangePreview {
  const { change, file, source } = r;
  const dest = file!;
  const src = source!;
  if (mode === "apply") {
    if (!existsSync(src)) {
      return manualPreview(change, `${dest}: source ${src} is missing — write the file by hand`);
    }
    if (!existsSync(dest)) {
      return { change, effect: "create", line: `write ${dest} from ${src}` };
    }
    if (readFileSync(dest).equals(readFileSync(src))) {
      return { change, effect: "unchanged", line: `${dest}: identical` };
    }
    return {
      change,
      effect: "conflict",
      line: `${dest}: existing file differs`,
      conflict: {
        change,
        target: dest,
        existing: "a different file",
        proposed: `the contents of ${src}`,
        note: `${dest} exists with different content`,
      },
    };
  }
  if (!existsSync(dest)) return { change, effect: "unchanged", line: `${dest}: already absent` };
  if (!existsSync(src)) {
    return manualPreview(
      change,
      `${dest}: the source ${src} is gone — whether it was edited after setup cannot be verified, remove it by hand`,
    );
  }
  if (!readFileSync(dest).equals(readFileSync(src))) {
    return {
      change,
      effect: "conflict",
      line: `${dest}: edited after setup`,
      conflict: {
        change,
        target: dest,
        existing: "an edited file",
        proposed: "remove the file",
        note: `${dest} was edited after setup — remove it by hand or confirm`,
      },
    };
  }
  return { change, effect: "modify", line: `remove ${dest}` };
}

function previewSymlink(
  env: SetupEnv,
  r: ResolvedChange,
  mode: "apply" | "remove",
  keepLinks: Map<string, string>,
): ChangePreview {
  const { change, link, source } = r;
  if (crossesPackBoundary(env, link!, source!)) {
    return manualPreview(
      change,
      `${link}: pack skills stay in their own workspace — the source is inside ${env.workspaceRoot}`,
    );
  }
  if (mode === "apply") {
    const state = skillState(link!, source!);
    if (state === "linked") return { change, effect: "unchanged", line: `${link}: already linked` };
    if (state === "missing") return { change, effect: "create", line: `link ${link} -> ${source}` };
    return {
      change,
      effect: "conflict",
      line: `${link}: a ${state} entry sits there`,
      conflict: {
        change,
        target: link!,
        existing: `a ${state} entry`,
        proposed: `a link to ${source}`,
        note: `${link} exists (${state}) — keep it, or move it aside and link`,
      },
    };
  }
  const st = lstatSync(link!, { throwIfNoEntry: false });
  if (st === undefined) return { change, effect: "unchanged", line: `${link}: already absent` };
  if (!st.isSymbolicLink() || !linkResolvesTo(link!, source!)) {
    return {
      change,
      effect: "conflict",
      line: `${link}: replaced after setup`,
      conflict: {
        change,
        target: link!,
        existing: "a link elsewhere or a real path",
        proposed: "remove the link",
        note: `${link} was replaced after setup — remove it by hand or confirm`,
      },
    };
  }
  const neededBy = keepLinks.get(link!);
  if (neededBy !== undefined) {
    return { change, effect: "retained", line: `${link}: kept — still needed by ${neededBy}` };
  }
  return { change, effect: "modify", line: `unlink ${link}` };
}

function manualPreview(change: SetupChange, line: string): ChangePreview {
  return { change, effect: "manual", line: `manual: ${line}` };
}

/** the link path → client names that still need each link, from keep plans */
function keepLinkSet(env: SetupEnv, keep: SetupPlan[] | undefined): Map<string, string> {
  const map = new Map<string, string>();
  for (const plan of keep ?? []) {
    for (const change of plan.changes) {
      if (change.kind !== "symlink") continue;
      const r = resolveChange(env, change);
      if (r.link !== undefined) map.set(r.link, String(plan.client));
    }
  }
  return map;
}

/**
 * What a plan would do — pure: reads files, writes nothing. `mode` is
 * "apply" for setup and "remove" for removal; `keep` lists the
 * integrations that stay selected, so removal leaves shared links.
 */
export function previewPlan(
  env: SetupEnv,
  plan: SetupPlan,
  opts?: Partial<PreviewOpts>,
): PlanPreview {
  const mode = opts?.mode ?? "apply";
  const keepLinks = keepLinkSet(env, opts?.keep);
  const changes: ChangePreview[] = [];
  for (const change of plan.changes) {
    const r = resolveChange(env, change);
    if (r.malformed !== undefined) {
      changes.push(manualPreview(change, r.malformed));
      continue;
    }
    switch (change.kind) {
      case "config-edit":
        changes.push(previewConfigEdit(plan, r, mode));
        break;
      case "file-write":
        changes.push(previewFileWrite(r, mode));
        break;
      case "symlink":
        changes.push(previewSymlink(env, r, mode, keepLinks));
        break;
      case "command":
        changes.push(
          mode === "apply"
            ? { change, effect: "command", line: `run: ${r.command}` }
            : manualPreview(change, `undo '${r.command}' with the client's own removal step`),
        );
        break;
      case "manual":
        changes.push(manualPreview(change, `${r.what}: ${change.note}`));
        break;
    }
  }
  const userActions = [
    ...(mode === "apply" ? plan.userActions : []),
    ...changes.filter((c) => c.effect === "manual").map((c) => c.line.slice("manual: ".length)),
  ];
  return {
    plan,
    mode,
    changes,
    lines: changes.map((c) => c.line),
    userActions,
  };
}

// --- backups and atomic writes -------------------------------------------

const BACKUP_DIR = join(".teamengage", "setup-backups");
let tmpCounter = 0;

function stamp(): string {
  return new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
}

/** a unique backup dir name — a second apply in the same second gets .2, .3… */
function freeBackupRoot(parent: string, name: string): string {
  const base = join(parent, name);
  let p = base;
  for (let i = 2; existsSync(p); ++i) p = `${base}.${i}`;
  return p;
}

/**
 * One backup directory per apply/remove call: <home>/.teamengage/
 * setup-backups/<client>-<scope>-<stamp>. Private to the user's home,
 * never inside the project — even for workspace-scope setups.
 */
class BackupSet {
  readonly root: string;
  used = false;
  private n = 0;
  private readonly home: string;

  constructor(env: SetupEnv, plan: SetupPlan, override?: string) {
    this.home = env.home;
    this.root =
      override ??
      freeBackupRoot(join(env.home, BACKUP_DIR), `${plan.client}-${plan.scope}-${stamp()}`);
  }

  /** copy a file into the backup dir before it is replaced or removed */
  saveFile(path: string): string | undefined {
    if (!existsSync(path)) return undefined;
    const dest = this.next(basename(path));
    copyFileSync(path, dest);
    // a copied config can carry tokens — keep it owner-only even when
    // the source file had a wider mode
    chmodSync(dest, 0o600);
    return dest;
  }

  /** move a path aside into the backup dir (real dirs, foreign links) */
  moveAside(path: string): string | undefined {
    if (lstatSync(path, { throwIfNoEntry: false }) === undefined) return undefined;
    const dest = this.next(basename(path));
    renameSync(path, dest);
    return dest;
  }

  private next(name: string): string {
    if (!this.used) {
      mkdirSync(this.root, { recursive: true, mode: 0o700 });
      // mkdir's mode only reaches directories it creates — pin the
      // whole chain under the home so an earlier run's wider modes
      // cannot expose the backups
      for (let dir = this.root; dir.startsWith(this.home + sep); dir = dirname(dir)) {
        chmodSync(dir, 0o700);
      }
      chmodSync(this.root, 0o700); // a backupRoot outside home (test seam)
      this.used = true;
    }
    return join(this.root, `${++this.n}-${name}`);
  }
}

/** temp-file + rename: the original stays in place until the swap */
function atomicWrite(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  // keep the target's own permissions — a 0600 config must not come
  // back 0644 after a temp-file swap
  const mode = statSync(file, { throwIfNoEntry: false })?.mode;
  const tmp = join(dirname(file), `.${basename(file)}.te-tmp-${process.pid}-${tmpCounter++}`);
  try {
    writeFileSync(tmp, text);
    if (mode !== undefined) chmodSync(tmp, mode & 0o777);
    renameSync(tmp, file);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      /* the temp file may not exist — the original is untouched either way */
    }
    throw err;
  }
}

function linkResolvesTo(link: string, source: string): boolean {
  try {
    return resolve(dirname(link), readlinkSync(link)) === resolve(source);
  } catch {
    return false;
  }
}

// --- apply / remove --------------------------------------------------------

/** outcome of one change */
export interface ChangeOutcome {
  change: SetupChange;
  state: "applied" | "unchanged" | "retained" | "manual" | "error";
  note: string;
  /** where the previous content went, when a backup was taken */
  backup?: string;
}

/** the result of applyPlan / removePlan */
export interface ChangeReport {
  result: SetupResult;
  cancelled: boolean;
  preview: PlanPreview;
  outcomes: ChangeOutcome[];
  /** the backup directory, when any backup was taken */
  backupDir?: string;
  /** pending human steps — manual changes, conflicts kept, plan.userActions */
  userActions: string[];
}

export interface ApplyOptions {
  /** called once with the preview before anything is written; false cancels */
  confirm?: (preview: PlanPreview) => boolean;
  /** resolves a conflict — default "manual": the step goes to the user */
  onConflict?: (conflict: ChangeConflict) => ConflictChoice;
  /** runs a command change — default: the system shell */
  runCommand?: (command: string) => { ok: boolean; note: string };
  /** test seam — pin the backup directory */
  backupRoot?: string;
}

export interface RemoveOptions {
  confirm?: (preview: PlanPreview) => boolean;
  onConflict?: (conflict: ChangeConflict) => ConflictChoice;
  /** the integrations that stay selected — their links survive */
  keep?: SetupPlan[];
  backupRoot?: string;
}

function defaultRunCommand(command: string): { ok: boolean; note: string } {
  const res = spawnSync(command, { shell: true, encoding: "utf8" });
  if (res.error) return { ok: false, note: `${command}: ${res.error.message}` };
  return res.status === 0
    ? { ok: true, note: `${command}: done` }
    : { ok: false, note: `${command}: exited ${res.status} — ${String(res.stderr).slice(0, 200)}` };
}

function writeConfigEntry(plan: SetupPlan, r: ResolvedChange, backups: BackupSet): ChangeOutcome {
  const { change, file } = r;
  const editor = editorForFormat(formatForFile(file!)) as FormatEditor;
  const text = existsSync(file!) ? readFileSync(file!, "utf8") : "";
  const edit = editor.setEntry(text, r.pointer!, SETUP_SERVER_NAME, serverEntryFor(plan.server));
  if (!edit.ok) {
    return { change, state: "manual", note: `${file}: ${edit.reason}` };
  }
  const backup = backups.saveFile(file!);
  atomicWrite(file!, edit.text);
  return { change, state: "applied", note: `wrote '${SETUP_SERVER_NAME}' in ${file}`, backup };
}

function removeConfigEntry(r: ResolvedChange, backups: BackupSet): ChangeOutcome {
  const { change, file } = r;
  const editor = editorForFormat(formatForFile(file!)) as FormatEditor;
  const text = readFileSync(file!, "utf8");
  const edit = editor.removeEntry(text, r.pointer!, SETUP_SERVER_NAME);
  if (!edit.ok) return { change, state: "manual", note: `${file}: ${edit.reason}` };
  const backup = backups.saveFile(file!);
  atomicWrite(file!, edit.text);
  return { change, state: "applied", note: `removed '${SETUP_SERVER_NAME}' from ${file}`, backup };
}

function applyFileCopy(r: ResolvedChange, backups: BackupSet): ChangeOutcome {
  const { change, file, source } = r;
  const backup = backups.saveFile(file!);
  mkdirSync(dirname(file!), { recursive: true });
  atomicWrite(file!, readFileSync(source!, "utf8"));
  return { change, state: "applied", note: `wrote ${file}`, backup };
}

function applySymlink(r: ResolvedChange, backups: BackupSet): ChangeOutcome {
  const { change, link, source } = r;
  const backup = backups.moveAside(link!);
  mkdirSync(dirname(link!), { recursive: true });
  const kind = lstatSync(source!, { throwIfNoEntry: false })?.isDirectory() ? "dir" : "file";
  symlinkSync(source!, link!, kind);
  return { change, state: "applied", note: `linked ${link} -> ${source}`, backup };
}

function removeSymlink(r: ResolvedChange): ChangeOutcome {
  const { change, link } = r;
  // a symlink — unlink drops the link and leaves the target alone
  unlinkSync(link!);
  return { change, state: "applied", note: `unlinked ${link}` };
}

function removeFileCopy(r: ResolvedChange, backups: BackupSet): ChangeOutcome {
  const { change, file } = r;
  // moved aside, not deleted — a mistaken removal is recoverable
  const backup = backups.moveAside(file!);
  return { change, state: "applied", note: `removed ${file}`, backup };
}

function run(
  env: SetupEnv,
  plan: SetupPlan,
  mode: "apply" | "remove",
  opts: ApplyOptions & { keep?: SetupPlan[] },
): ChangeReport {
  const preview = previewPlan(env, plan, { mode, keep: opts.keep });
  if (opts.confirm !== undefined && !opts.confirm(preview)) {
    return {
      result: "user_action_required",
      cancelled: true,
      preview,
      outcomes: [],
      userActions: ["nothing was written — setup was cancelled"],
    };
  }
  const backups = new BackupSet(env, plan, opts.backupRoot);
  const outcomes: ChangeOutcome[] = [];

  for (const cp of preview.changes) {
    const r = resolveChange(env, cp.change);
    // effects that write nothing are settled by the preview alone
    if (cp.effect === "unchanged" || cp.effect === "retained") {
      outcomes.push({ change: cp.change, state: cp.effect, note: cp.line });
      continue;
    }
    if (cp.effect === "manual") {
      outcomes.push({ change: cp.change, state: "manual", note: cp.line.slice("manual: ".length) });
      continue;
    }
    if (cp.effect === "conflict") {
      const choice = opts.onConflict?.(cp.conflict!) ?? "manual";
      if (choice !== "replace") {
        outcomes.push({
          change: cp.change,
          state: choice === "keep" ? "retained" : "manual",
          note: cp.conflict!.note,
        });
        continue;
      }
      // "replace" falls through and writes
    }
    try {
      switch (cp.change.kind) {
        case "config-edit":
          outcomes.push(
            mode === "apply" ? writeConfigEntry(plan, r, backups) : removeConfigEntry(r, backups),
          );
          break;
        case "file-write":
          outcomes.push(mode === "apply" ? applyFileCopy(r, backups) : removeFileCopy(r, backups));
          break;
        case "symlink":
          outcomes.push(mode === "apply" ? applySymlink(r, backups) : removeSymlink(r));
          break;
        case "command":
          if (mode === "apply") {
            const res = (opts.runCommand ?? defaultRunCommand)(r.command!);
            outcomes.push({
              change: cp.change,
              state: res.ok ? "applied" : "error",
              note: res.note,
            });
          } else {
            outcomes.push({ change: cp.change, state: "manual", note: cp.line });
          }
          break;
        case "manual":
          outcomes.push({ change: cp.change, state: "manual", note: cp.line });
          break;
      }
    } catch (err) {
      outcomes.push({
        change: cp.change,
        state: "error",
        note: `${cp.line}: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  // an outcome that wrote nothing stays honest in the report
  const leftovers = outcomes.filter(
    (o) => o.state === "manual" || o.state === "error" || o.state === "retained",
  );
  const userActions = [
    ...(mode === "apply" ? plan.userActions : []),
    ...leftovers.map((o) => o.note),
  ];
  const done = leftovers.length === 0 && userActions.length === 0;
  return {
    result: done ? "configured" : "user_action_required",
    cancelled: false,
    preview,
    outcomes,
    backupDir: backups.used ? backups.root : undefined,
    userActions,
  };
}

/**
 * Apply a plan: preview → consent → backup → atomic writes. Without a
 * `confirm` callback the apply proceeds (the caller already asked);
 * a `confirm` returning false writes nothing.
 */
export function applyPlan(env: SetupEnv, plan: SetupPlan, opts: ApplyOptions = {}): ChangeReport {
  return run(env, plan, "apply", opts);
}

/**
 * Undo a plan: only what the plan still describes is removed. Entries
 * or files the user edited after setup surface as conflicts, and links
 * in the `keep` plans survive — removal undoes only this integration.
 */
export function removePlan(env: SetupEnv, plan: SetupPlan, opts: RemoveOptions = {}): ChangeReport {
  return run(env, plan, "remove", opts);
}

import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { mkdir, open, rename } from "node:fs/promises";
import YAML from "yaml";
import {
  expandTilde,
  loadRegistry,
  projectEntries,
  resolveWorkspace,
  superglobalEntries,
  teHome,
} from "../config/config.js";
import { scanDocumentFiles } from "../files/documents.js";
import { initialStatusOf, loadWorkspacePacks, taskFolderOf, type Pack } from "../pack/load.js";
import { loadMachines } from "../ops/machine.js";
import { agentHomeSkillDirs, installable, skillState, type SkillSource } from "./links.js";
import { effectiveOpenerText, loadOpenerAuthor, type OpenerEffectiveText } from "./author.js";

/**
 * TE-0824: the generated workspace opener skill. Each registered workspace
 * gets one real SKILL.md under `<teHome>/generated/skills/te-<workspace>/`,
 * rendered from a fixed template plus the workspace's live facts (Apps and
 * machines). The daemon renders it at start and after document changes;
 * `te init` renders it at registration; `te skills` installs, checks,
 * holds and removes the links. The file is never in git and never a
 * virtual file — a real file keeps working while the daemon is stopped.
 *
 * The human can hold one generated skill (`te skills --hold`); the links
 * then go away and no render brings them back until `--activate`. The
 * hold state lives in `<teHome>/generated/state.json`, outside every
 * workspace — an agent has no call that writes it.
 */

/** Whole-file budget — above it the render drops details but keeps every App id. */
export const OPENER_SKILL_LIMIT = 12_000;

export interface OpenerAppFact {
  id: string;
  title?: string;
  aliases: string[];
  domains: string[];
  /** task-folder-relative document path, e.g. apps/de_comm.app.md */
  file: string;
}

export interface OpenerMachineFact {
  id: string;
  title?: string;
  host?: string;
  tier?: string;
}

export interface OpenerFacts {
  /** registry name — the value `workspace` answers with */
  workspace: string;
  /** the assigned skill folder/name (te-<ws>, or te-ws-<ws> on a collision) */
  skill: string;
  /** true when the plain te-<ws> name collided with a shipped skill */
  fallback: boolean;
  taskFolder: string;
  /** undefined = the workspace resolves no apps document type at all */
  apps?: OpenerAppFact[];
  machines: OpenerMachineFact[];
  /** TE-0825: the authored language slots — a human pin wins over the agent's text */
  text?: OpenerEffectiveText;
}

export interface OpenerSyncResult {
  workspace: string;
  skill: string;
  path: string;
  changed: boolean;
  held: boolean;
  notes: string[];
}

// ---- naming ---------------------------------------------------------------

/** The kernel te-* skill names this tool ships, when its skills/ dir is visible. */
function shippedTeSkillNames(): Set<string> {
  const here = dirname(fileURLToPath(import.meta.url));
  for (let d = here; ; d = dirname(d)) {
    const cand = join(d, "skills");
    if (existsSync(join(cand, "te-work", "SKILL.md"))) {
      return new Set(
        readdirSync(cand, { withFileTypes: true })
          .filter((e) => e.isDirectory() && e.name.startsWith("te-"))
          .map((e) => e.name),
      );
    }
    if (dirname(d) === d) return new Set();
  }
}

/**
 * The skill name a workspace gets: `te-<workspace>`, or `te-ws-<workspace>`
 * when the plain name collides with a shipped te-* skill (a workspace
 * named `plan` must not shadow `te-plan`). `reserved` also carries the
 * generated names already assigned to other workspaces.
 */
export function openerSkillName(
  workspace: string,
  reserved: ReadonlySet<string> = shippedTeSkillNames(),
): { name: string; fallback: boolean } {
  const plain = `te-${workspace}`;
  if (!reserved.has(plain)) return { name: plain, fallback: false };
  const prefixed = `te-ws-${workspace}`;
  if (!reserved.has(prefixed)) return { name: prefixed, fallback: true };
  for (let n = 2; ; n++) {
    const candidate = `${prefixed}-${n}`;
    if (!reserved.has(candidate)) return { name: candidate, fallback: true };
  }
}

// ---- facts -----------------------------------------------------------------

function workspacePacks(plansDir: string): Map<string, Pack> | undefined {
  try {
    return loadWorkspacePacks(plansDir).packs;
  } catch {
    return undefined;
  }
}

/** The document type a file suffix belongs to, found through the pack data — never a literal. */
function docTypeBySuffix(
  packs: Map<string, Pack> | undefined,
  suffix: string,
): { pack: Pack; type: Pack["types"][number] } | undefined {
  if (packs === undefined) return undefined;
  for (const pack of packs.values()) {
    for (const type of pack.types) {
      if (type.files !== undefined && type.files.endsWith(suffix)) return { pack, type };
    }
  }
  return undefined;
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const strList = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim() !== "").map((x) => x.trim()) : [];

/** Every active App document, one fact per file, in id order. */
function collectApps(plansDir: string): OpenerAppFact[] | undefined {
  const hit = docTypeBySuffix(workspacePacks(plansDir), ".app.md");
  if (hit === undefined) return undefined;
  const taskFolder = taskFolderOf(plansDir);
  const activeStatus = initialStatusOf(hit.pack, hit.type.id);
  const out: OpenerAppFact[] = [];
  for (const scanned of scanDocumentFiles(taskFolder, hit.pack, hit.type)) {
    if (scanned.node === undefined) continue; // an unparsable file is no App
    const meta = scanned.node.meta;
    if (meta.status !== activeStatus) continue;
    out.push({
      id: String(meta.id ?? scanned.fileId),
      title: str(meta.title),
      aliases: strList(meta.aliases),
      domains: strList(meta.domains),
      file: scanned.file,
    });
  }
  out.sort((a, b) => a.id.localeCompare(b.id));
  return out;
}

/** The active App facts of a plans dir — the skill-author run and its endpoint validate against this list. */
export function openerAppFacts(plansDir: string): OpenerAppFact[] | undefined {
  return collectApps(plansDir);
}

/** The machine facts, through the ops loader (it owns the .local merge and the superglobal merge). */
function collectMachines(taskFolder: string, plansDir: string, home?: string): OpenerMachineFact[] {
  if (docTypeBySuffix(workspacePacks(plansDir), ".machine.md") === undefined) return [];
  try {
    return loadMachines(taskFolder, { home })
      .filter((m) => m.machine !== undefined)
      .map((m) => ({
        id: m.machine!.id,
        title: m.machine!.title,
        host: m.machine!.host,
        tier: m.machine!.tier,
      }))
      .sort((a, b) => a.id.localeCompare(b.id));
  } catch {
    return [];
  }
}

// ---- render ----------------------------------------------------------------

const purposeFor = (f: OpenerFacts) => f.text?.purpose ?? `Work in the ${f.workspace} workspace.`;

const triggersFor = (f: OpenerFacts) =>
  f.text?.triggers ??
  `Use for /${f.skill}, and when the user names ${f.workspace} or asks for work in it.`;

const descriptionFor = (f: OpenerFacts) =>
  `${purposeFor(f)} Opens the TeamEngage workspace ${f.workspace}: finds the App the user means, ` +
  `states the reading, and sets the focus. ${triggersFor(f)}`;

function appLine(app: OpenerAppFact, compact: boolean): string {
  if (compact) return `- \`${app.id}\``;
  const aliases = app.aliases.length ? app.aliases.join(", ") : "-";
  const domains = app.domains.length ? app.domains.join(", ") : "-";
  return `- \`${app.id}\` — ${app.title ?? app.id} — aliases: ${aliases} — domains: ${domains}`;
}

function machineLine(m: OpenerMachineFact): string {
  const parts = [m.title ?? m.id];
  if (m.host) parts.push(m.host);
  if (m.tier) parts.push(m.tier);
  return `- \`${m.id}\` — ${parts.join(" — ")}`;
}

/** The fixed trial instructions (TE-0824 facts), workspace data substituted. */
function instructionText(f: OpenerFacts): string {
  const ws = f.workspace;
  const skill = f.skill;
  const taskFolder = f.taskFolder;
  return `The words after the command are the request. They can hold a short App
name, a machine name and spelling errors. Example: \`/${skill} <app name> fix the map\`.

## 1. Connect and get the live App list

Run each command as a separate call, exactly in this plain form. Do not
chain them and do not use shell variables: the permission check refuses that.

\`\`\`bash
curl -s -X POST http://127.0.0.1:4747/agent/hello -d '{"agent":"<your-name>","workspace":"${ws}","tier":"<light|standard|heavy>"}'
\`\`\`

The first line of the reply is \`token <token>\`. Keep it for the whole chat.

\`\`\`bash
curl -s "http://127.0.0.1:4747/agent/query?type=app" -H "X-TE-Session: <token>"
\`\`\`

- If the last line says \`page=2 for more\`, also get \`query?type=app&page=2\`.
- If the request names a machine, get \`query?type=machine\`.
- If there is no answer, tell the user that the daemon does not run. Do not
  use a list from memory.

## 2. Find the App

Compare the request with the live list. You do the interpretation: correct
the spelling, and read a space, \`-\` and \`_\` as the same character. Do not
use the \`route\` call for this. It needs exact names.

- **One App fits:** continue.
- **Two or more Apps fit:** show them and ask the user. Do not select one
  silently.
- **No App fits:** say so and show the nearest names. Do not invent an App.
- **No request after the command:** show the Apps in a short list and stop.

## 3. State the reading, then set the focus

Write one line to the user before any other work:

> Workspace \`${ws}\`, App \`<exact id>\`. Request: <the request in a few words>.

Then set the focus. Use the exact id from the list, because the call also
accepts an id that does not exist.

\`\`\`bash
curl -s -X POST http://127.0.0.1:4747/agent/focus -H "X-TE-Session: <token>" -d '{"workspace":"${ws}","apps":["<exact id>"]}'
\`\`\`

\`\`\`bash
curl -s "http://127.0.0.1:4747/agent/brief/<exact id>" -H "X-TE-Session: <token>"
\`\`\`

The brief gives the rules and lessons of the App. If it names a skill, load
that skill. The repository, paths, build and run commands are in
\`${taskFolder}/apps/<exact id>.app.md\` (read only).

## 4. Do the request

- The task protocol is in \`${taskFolder}/AGENTS.md\`. Read it before task work.
- A question gets an answer. It does not get a task or a code change.
- This command selects a workspace. It does not approve a task, a deploy or
  a restart.
- To execute a task use \`te-work\`. To write tasks use \`te-plan\`.
- If the user changes to a different App, do steps 2 and 3 again.

## 5. A wrong opening

If the user says the App you chose is wrong, record it once, then do step 2
again with the correction:

\`\`\`bash
curl -s -X POST http://127.0.0.1:4747/agent/opener-miss -H "X-TE-Session: <token>" -d '{"words":"<the words that opened it>","opened":"<the App you chose>","correct":"<the App the user meant>"}'
\`\`\`
`;
}

function appsSection(f: OpenerFacts, compact: boolean): string {
  if (f.apps === undefined) {
    return "No Apps — this workspace does not load an apps pack.";
  }
  if (!f.apps.length) return "No active Apps.";
  const sorted = [...f.apps].sort((a, b) => a.id.localeCompare(b.id));
  return sorted.map((a) => appLine(a, compact)).join("\n");
}

/** Authored hint lines, resolved to the App ids this render lists — a hint for a gone App drops out. */
function hintLines(f: OpenerFacts): string[] {
  const hints = f.text?.hints;
  if (hints === undefined || f.apps === undefined) return [];
  const lines: string[] = [];
  for (const app of f.apps) {
    const folded = new Map<string, string>();
    folded.set(app.id.toLowerCase().replace(/[-_\s]+/g, ""), app.id);
    for (const alias of app.aliases) folded.set(alias.toLowerCase().replace(/[-_\s]+/g, ""), app.id);
    for (const [key, hint] of Object.entries(hints)) {
      const id = folded.get(key.toLowerCase().replace(/[-_\s]+/g, ""));
      if (id === app.id) lines.push(`- \`${app.id}\` — ${hint}`);
    }
  }
  return lines;
}

function renderBody(f: OpenerFacts, compact: boolean): string {
  const machines =
    f.machines.length === 0
      ? "- none recorded"
      : f.machines.map(machineLine).join("\n");
  const sizeNote = compact
    ? "\n_App details and the machine list are omitted: this generated skill reached its size limit._\n"
    : "";
  const example = f.text?.example?.trim();
  const hints = hintLines(f);
  const extras =
    (example ? `## Example\n\n${example}\n\n` : "") +
    (hints.length ? `## Similar Apps\n\n${hints.join("\n")}\n\n` : "");
  return `# ${f.skill}: open the workspace \`${f.workspace}\`

**Purpose:** ${purposeFor(f)}
**Task folder:** \`${f.taskFolder}\`

## Apps

${appsSection(f, compact)}
${sizeNote}
${extras}${compact ? "" : `## Machines

${machines}

`}${instructionText(f)}`;
}

function frontmatter(f: OpenerFacts): string {
  return `---\n${YAML.stringify({ name: f.skill, description: descriptionFor(f) })}---\n\n`;
}

/**
 * The SKILL.md text. Above OPENER_SKILL_LIMIT the render drops the App
 * details and the machine list — every App id stays — and says it did.
 */
export function renderOpenerSkill(f: OpenerFacts): string {
  const full = frontmatter(f) + renderBody(f, false);
  if (full.length <= OPENER_SKILL_LIMIT) return full;
  return frontmatter(f) + renderBody(f, true);
}

// ---- hold state ------------------------------------------------------------

interface OpenerStateEntry {
  workspace: string;
  held?: boolean;
}

interface OpenerState {
  entries: Record<string, OpenerStateEntry>;
}

function statePath(home?: string): string {
  return join(teHome(home), "generated", "state.json");
}

export function generatedSkillsRoot(home?: string): string {
  return join(teHome(home), "generated", "skills");
}

function readOpenerState(home?: string): OpenerState {
  try {
    const raw = JSON.parse(readFileSync(statePath(home), "utf8")) as OpenerState;
    return { entries: raw?.entries && typeof raw.entries === "object" ? raw.entries : {} };
  } catch {
    return { entries: {} };
  }
}

async function writeFileAtomicLocal(path: string, content: string): Promise<void> {
  const dir = dirname(path);
  await mkdir(dir, { recursive: true });
  const tmp = join(dir, `.${randomBytes(6).toString("hex")}.tmp`);
  const fh = await open(tmp, "w");
  try {
    await fh.write(content);
    await fh.sync();
  } finally {
    await fh.close();
  }
  await rename(tmp, path);
  const dh = await open(dir, "r");
  try {
    await dh.sync();
  } finally {
    await dh.close();
  }
}

async function writeOpenerState(home: string | undefined, state: OpenerState): Promise<void> {
  const path = statePath(home);
  const text = `${JSON.stringify(state, null, 2)}\n`;
  const before = existsSync(path) ? readFileSync(path, "utf8") : undefined;
  if (before === text) return;
  await writeFileAtomicLocal(path, text);
}

/** The generated skill dirs on disk, sorted. */
function generatedDirs(home?: string): string[] {
  const root = generatedSkillsRoot(home);
  if (!existsSync(root)) return [];
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory() || e.isSymbolicLink())
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}

/** Names that must stay clear: shipped te-* skills plus generated names of other workspaces. */
function reservedNamesFor(workspace: string, home?: string): Set<string> {
  const reserved = shippedTeSkillNames();
  const state = readOpenerState(home);
  for (const [skill, entry] of Object.entries(state.entries)) {
    if (entry.workspace !== workspace) reserved.add(skill);
  }
  for (const dir of generatedDirs(home)) {
    const owner = state.entries[dir]?.workspace;
    if (owner === undefined || owner !== workspace) reserved.add(dir);
  }
  return reserved;
}

/** The opener skill a workspace answers to — the assigned name, and whether the human holds it. */
export function openerSkillFor(
  workspace: string,
  home?: string,
): { name: string; held: boolean } | undefined {
  const state = readOpenerState(home);
  for (const [skill, entry] of Object.entries(state.entries)) {
    if (entry.workspace === workspace) return { name: skill, held: entry.held === true };
  }
  const dir = generatedDirs(home).find((d) => d === `te-${workspace}` || d === `te-ws-${workspace}`);
  if (dir !== undefined) return { name: dir, held: false };
  return undefined;
}

// ---- links -----------------------------------------------------------------

/** Link one generated skill into an agent dir — never moves a real dir or a foreign link aside. */
export function linkOpenerInto(agentDir: string, name: string, sourceDir: string): string[] {
  const notes: string[] = [];
  const path = join(agentDir, name);
  try {
    if (!installable(agentDir)) return notes;
    mkdirSync(agentDir, { recursive: true });
    const state = skillState(path, sourceDir);
    if (state === "linked") return notes;
    if (state === "missing") {
      symlinkSync(sourceDir, path, "dir");
      notes.push(`linked ${path} -> ${sourceDir}`);
    } else {
      notes.push(`kept ${path} — not a link to ${sourceDir}`);
    }
  } catch (e) {
    notes.push(`error ${path}: ${(e as Error).message}`);
  }
  return notes;
}

/** Remove only the link named `name` that resolves to `sourceDir` — tolerant of an already-gone target. */
export function removeOpenerLinks(home: string, name: string, sourceDir: string): string[] {
  const notes: string[] = [];
  const want = resolve(sourceDir);
  for (const agentDir of agentHomeSkillDirs(home)) {
    const path = join(agentDir, name);
    try {
      if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() !== true) continue;
      const raw = resolve(agentDir, readlinkSync(path));
      let same = raw === want;
      if (!same) {
        try {
          same = realpathSync(raw) === realpathSync(want);
        } catch {
          /* a gone target still matches on the literal path */
        }
      }
      if (!same) {
        notes.push(`kept ${path} — not a link to ${sourceDir}`);
        continue;
      }
      unlinkSync(path);
      notes.push(`removed ${path}`);
    } catch (e) {
      notes.push(`error ${path}: ${(e as Error).message}`);
    }
  }
  return notes;
}

function syncOpenerLinks(home: string | undefined, name: string, sourceDir: string, held: boolean): string[] {
  const hm = home ?? homedir();
  if (held) return removeOpenerLinks(hm, name, sourceDir);
  const notes: string[] = [];
  for (const agentDir of agentHomeSkillDirs(hm)) notes.push(...linkOpenerInto(agentDir, name, sourceDir));
  return notes;
}

// ---- sync ------------------------------------------------------------------

export interface OpenerSyncOptions {
  home?: string;
  /** registry name — the value `workspace` answers with */
  name: string;
  root: string;
  plansDir: string;
  /** preassigned skill name (syncAll assigns once for the whole registry) */
  skill?: string;
  /** link into the agent home dirs — default true; false still renders the file */
  link?: boolean;
}

/**
 * Render one workspace's opener skill and sync its agent-home links.
 * The write is atomic and skipped when the content is equal; a held
 * skill keeps its file current but never regains its links.
 */
export async function syncGeneratedOpener(opts: OpenerSyncOptions): Promise<OpenerSyncResult> {
  const home = opts.home;
  const state = readOpenerState(home);
  const reserved = reservedNamesFor(opts.name, home);
  const assigned = opts.skill !== undefined ? { name: opts.skill, fallback: opts.skill !== `te-${opts.name}` } : openerSkillName(opts.name, reserved);
  const byWorkspace = Object.entries(state.entries).find(([, e]) => e.workspace === opts.name);
  const held = byWorkspace?.[1].held === true;

  const taskFolder = taskFolderOf(opts.plansDir);
  const facts: OpenerFacts = {
    workspace: opts.name,
    skill: assigned.name,
    fallback: assigned.fallback,
    taskFolder,
    apps: collectApps(opts.plansDir),
    machines: collectMachines(taskFolder, opts.plansDir, home),
    text: effectiveOpenerText(loadOpenerAuthor(opts.plansDir)),
  };
  const text = renderOpenerSkill(facts);

  const dir = join(generatedSkillsRoot(home), assigned.name);
  const file = join(dir, "SKILL.md");
  const before = existsSync(file) ? readFileSync(file, "utf8") : undefined;
  const changed = before !== text;
  if (changed) await writeFileAtomicLocal(file, text);

  const notes: string[] = [];
  if (assigned.fallback) {
    notes.push(`generated skill '${assigned.name}' — '${`te-${opts.name}`}' collides with a shipped skill`);
  }
  // state: the workspace's entry moves to the assigned name; a stale entry under an old name goes
  let stateDirty = false;
  for (const [skill, entry] of Object.entries(state.entries)) {
    if (entry.workspace === opts.name && skill !== assigned.name) {
      delete state.entries[skill];
      stateDirty = true;
    }
  }
  const prev = state.entries[assigned.name];
  state.entries[assigned.name] = { workspace: opts.name, ...(held ? { held: true } : {}) };
  if (stateDirty || JSON.stringify(prev) !== JSON.stringify(state.entries[assigned.name])) {
    await writeOpenerState(home, state);
  }

  if (opts.link !== false) {
    notes.push(...syncOpenerLinks(home, assigned.name, dir, held));
  } else if (held) {
    notes.push(...removeOpenerLinks(home ?? homedir(), assigned.name, dir));
  }
  return { workspace: opts.name, skill: assigned.name, path: file, changed, held, notes };
}

export interface OpenerWorkspaceTarget {
  name: string;
  root?: string;
  plansDir?: string;
}

/**
 * Render every registered workspace's opener skill, then drop the folders
 * and links of workspaces that are no longer registered — only their own.
 */
export async function syncAllGeneratedOpeners(opts: {
  home?: string;
  workspaces: OpenerWorkspaceTarget[];
  /** every registered workspace name — the GC keep set (defaults to the targets' names) */
  registeredNames?: string[];
}): Promise<{ results: OpenerSyncResult[]; notes: string[] }> {
  const home = opts.home;
  const registered = opts.registeredNames ?? opts.workspaces.map((w) => w.name);
  // assign every registered name once, in sorted order, so two workspaces
  // can never claim the same generated name in one pass
  const reserved = shippedTeSkillNames();
  const assigned = new Map<string, string>();
  for (const name of [...registered].sort()) {
    const pick = openerSkillName(name, reserved);
    reserved.add(pick.name);
    assigned.set(name, pick.name);
  }

  const results: OpenerSyncResult[] = [];
  const notes: string[] = [];
  for (const ws of opts.workspaces) {
    if (ws.root === undefined || ws.plansDir === undefined) continue;
    const res = await syncGeneratedOpener({
      home,
      name: ws.name,
      root: ws.root,
      plansDir: ws.plansDir,
      skill: assigned.get(ws.name),
    });
    results.push(res);
    notes.push(...res.notes);
  }

  // GC: a generated folder whose workspace left the registry loses its
  // folder and its links — nothing else is touched
  const valid = new Set(assigned.values());
  const state = readOpenerState(home);
  const stale = new Set<string>();
  for (const skill of Object.keys(state.entries)) {
    if (!valid.has(skill)) stale.add(skill);
  }
  for (const dir of generatedDirs(home)) {
    if (!valid.has(dir) && state.entries[dir] === undefined) {
      const implied = dir.startsWith("te-ws-") ? dir.slice("te-ws-".length) : dir.slice("te-".length);
      if (!registered.includes(implied)) stale.add(dir);
    }
  }
  for (const skill of stale) {
    const dir = join(generatedSkillsRoot(home), skill);
    notes.push(...removeOpenerLinks(home ?? homedir(), skill, dir));
    rmSync(dir, { recursive: true, force: true });
    if (state.entries[skill] !== undefined) {
      delete state.entries[skill];
      notes.push(`removed generated skill '${skill}' — its workspace is no longer registered`);
    }
  }
  if (stale.size) await writeOpenerState(home, state);
  return { results, notes };
}

// ---- te skills surface -----------------------------------------------------

/** The generated skills as install sources — held ones carry active:false like an inactive workspace skill. */
export function generatedOpenerSources(home?: string): SkillSource[] {
  const state = readOpenerState(home);
  const out: SkillSource[] = [];
  for (const dir of generatedDirs(home)) {
    const sourceDir = join(generatedSkillsRoot(home), dir);
    if (!existsSync(join(sourceDir, "SKILL.md"))) continue;
    const entry = state.entries[dir];
    out.push({
      skill: dir,
      sourceDir,
      kind: "generated",
      ...(entry?.workspace !== undefined ? { workspace: entry.workspace } : {}),
      active: entry?.held !== true,
    });
  }
  return out;
}

/**
 * The human's hold switch (`te skills --hold/--activate <name>`). Only a
 * generated skill answers; the state file is the record an agent cannot
 * reach through the agent API.
 */
export async function setOpenerHeld(
  home: string | undefined,
  skill: string,
  held: boolean,
): Promise<{ ok: boolean; notes: string[] }> {
  const state = readOpenerState(home);
  const entry = state.entries[skill];
  const dir = join(generatedSkillsRoot(home), skill);
  if (entry === undefined && !existsSync(join(dir, "SKILL.md"))) {
    return { ok: false, notes: [`'${skill}' is not a generated workspace skill`] };
  }
  const workspace = entry?.workspace ?? skill.replace(/^te-ws-/, "").replace(/^te-/, "");
  state.entries[skill] = { workspace, ...(held ? { held: true } : {}) };
  await writeOpenerState(home, state);
  const notes = syncOpenerLinks(home, skill, dir, held);
  notes.unshift(held ? `held '${skill}' — its agent links are removed` : `activated '${skill}' — its agent links are restored`);
  return { ok: true, notes };
}

/**
 * Every registered workspace as a render target: resolvable ones carry
 * root/plansDir; `registeredNames` is the full registry key set — the GC
 * keep list — so a workspace that fails to resolve keeps its generated
 * folder instead of losing it.
 */
export function registeredOpenerTargets(home?: string): {
  workspaces: OpenerWorkspaceTarget[];
  registeredNames: string[];
} {
  const registry = loadRegistry(home);
  const entries = [...projectEntries(registry), ...superglobalEntries(registry)];
  const workspaces: OpenerWorkspaceTarget[] = [];
  for (const [name, entry] of entries) {
    try {
      const ws = resolveWorkspace(expandTilde(entry.root, home), { home });
      workspaces.push({ name, root: ws.root, plansDir: ws.plansDir });
    } catch {
      /* a broken workspace keeps its generated folder until it loads again */
    }
  }
  return { workspaces, registeredNames: entries.map(([name]) => name) };
}

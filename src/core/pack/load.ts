import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import {
  CONDITIONS,
  DERIVED_STATUS_CONDITIONS,
  KERNEL_NODE_SECTIONS,
  KERNEL_PHASES,
  KERNEL_SYNCED_RECORDS,
  LAYOUT_BLOCKS,
  LAYOUT_DATE_KEYS,
  LAYOUT_KERNEL_SECTIONS,
  LAYOUT_SECTION_BLOCKS,
  LAYOUT_TABS,
  PackSpec,
  VIEW_CELL_TYPES,
  type FieldConditionSpec,
  type LayoutEntrySpec,
  type PackFrom,
  type ProfileSectionSpec,
  type PackRelation,
  type PackTransition,
  type TypeClass,
} from "./schema.js";
import { screenPathProblem, WEB_KIT_MAJOR } from "./screens.js";
import {
  CORE_FIELDS,
  CORE_FIELD_NAMES,
  NON_EDITABLE_FIELDS,
  markdownItemType,
  typeFieldAdmits,
} from "./core-fields.js";

/** model/refs.js ITEM_REF_RE inlined — refs.ts already imports this module, so importing it back would close a cycle. */
const VIEW_ROOT_REF_RE = /^([a-z][a-z0-9_-]*:)?[A-Z][A-Z0-9]*-[0-9]+$/;

/** The pack is missing, malformed or inconsistent — the daemon refuses to start. */
export class PackError extends Error {}

/** One skill folder a pack ships beside its pack.yaml. */
export interface PackSkill {
  name: string;
  dir: string;
}

/**
 * The skill folders a pack ships under `<pack-dir>/skills` (TE-0520).
 * Every direct directory is a declared skill folder; validatePack owns the
 * name and SKILL.md checks. A non-pack.yaml fixture path has no sibling
 * skills dir by definition.
 */
export function packSkills(packPath: string): PackSkill[] {
  if (basename(packPath) !== "pack.yaml") return [];
  const root = join(dirname(packPath), "skills");
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => ({ name: e.name, dir: join(root, e.name) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** The kernel skill names this tool ships, when its skills/ dir is visible. */
function kernelSkillNames(): Set<string> {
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

/** The declared skill name in a SKILL.md frontmatter block, when present. */
function skillDeclaredName(skillFile: string): string | undefined {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(readFileSync(skillFile, "utf8"));
  if (!match) return undefined;
  const raw = YAML.parse(match[1]) as unknown;
  if (typeof raw !== "object" || raw === null) return undefined;
  const name = (raw as Record<string, unknown>).name;
  return typeof name === "string" ? name : undefined;
}

/**
 * Pack skill folders are pack data, not loose files: their names stay inside
 * the pack's namespace, never collide with a kernel skill, and each carries
 * the SKILL.md an agent loads.
 */
function validatePackSkills(pack: PackSpec, path: string): void {
  const kernel = kernelSkillNames();
  for (const skill of packSkills(path)) {
    if (kernel.has(skill.name)) {
      fail(path, `skill '${skill.name}' collides with a kernel skill`);
    }
    if (!skill.name.startsWith(`${pack.name}-`)) {
      fail(path, `skill '${skill.name}' must start with '${pack.name}-'`);
    }
    const skillFile = join(skill.dir, "SKILL.md");
    if (!existsSync(skillFile)) {
      fail(path, `skill '${skill.name}' has no SKILL.md`);
    }
    const declared = skillDeclaredName(skillFile);
    if (declared !== undefined && declared !== skill.name) {
      fail(path, `skill folder '${skill.name}' declares name '${declared}' in SKILL.md — folder and skill name must match`);
    }
  }
}

export interface Pack extends PackSpec {
  /** every declared status id, in pack order */
  statusIds: string[];
  /** statuses marked terminal */
  terminal: Set<string>;
  /** the folder the pack.yaml lives in — a view's `screen:` module
   *  resolves inside it (TE-0578 / PS4); /api/pack strips it before
   *  serving the spec to the web */
  dir?: string;
}

/** The status spec for an id — undefined for an undeclared id. */
export function statusSpec(pack: Pack, id: string) {
  return pack.statuses.find((s) => s.id === id);
}

/** The kernel phase a status id sits on. */
export function phaseOf(pack: Pack, id: string) {
  return statusSpec(pack, id)?.phase;
}

/** The flag a status id carries (pauses|awaiting) — flags on a phase, never phases. */
export function flagOf(pack: Pack, id: string) {
  return statusSpec(pack, id)?.flag;
}

/** The type spec for an id — undefined for an undeclared id. */
export function typeSpec(pack: Pack, id: string) {
  return pack.types.find((t) => t.id === id);
}

/**
 * TE-0817: the node's type declares `standing` — its lifecycle states are
 * standing states (in use, out of use), never completed work. Lifecycle
 * sweeps never auto-archive it and finished-work rollups skip its nodes.
 */
export function standingNode(
  pack: Pack | undefined,
  it: { meta: { type: string } },
): boolean {
  return pack !== undefined && typeSpec(pack, it.meta.type)?.standing === true;
}

/**
 * TE-0537 / SV1: the class a type runs as when the pack declares none —
 * read off the flags every pack already carries: a container rolls its
 * state up from its parts, a claimable type runs the work machine, a
 * reusable node is shared reference data (entity), a source is a captured
 * document (record), and anything else is standing reference data.
 */
function deriveTypeClass(t: Pack["types"][number]): TypeClass {
  if (t.container) return "container";
  if (t.claimable) return "work";
  if (t.reusable) return "entity";
  if (t.source) return "record";
  return "entity";
}

/**
 * The resolved class of a type (TE-0537 / SV1) — the declared `class`
 * wins; a type loaded before the class existed carries the derived one
 * validatePack wrote back, and this falls back to the flags for a spec
 * that never saw validation. Undefined for an undeclared type.
 */
export function typeClass(pack: Pack, id: string): TypeClass | undefined {
  const t = typeSpec(pack, id);
  if (!t) return undefined;
  return t.class ?? deriveTypeClass(t);
}

/**
 * The display label a pack declares for a transition action id (TE-0421).
 * The action id stays the wire contract; without a label the agent
 * surface keeps the kernel verb.
 */
export function actionLabel(pack: Pack | undefined, action: string): string {
  return pack?.ui?.actions?.[action] ?? action;
}

/**
 * Whether a declared record stream is machine-local (TE-0305 / K1, SC-13)
 * — the one lookup later phases use instead of reading pack.yaml. An
 * undeclared or unmarked id answers false (synced side).
 */
export function isLocalRecord(pack: Pack, id: string): boolean {
  return pack.records?.find((r) => r.id === id)?.local === true;
}

/**
 * The declared spec of a record stream (TE-0387 / K4) — its storage
 * (a body section or a file path), its declared extra fields and the
 * SC-13 local mark. An undeclared id answers undefined.
 */
export function recordStream(pack: Pack, id: string) {
  return pack.records?.find((r) => r.id === id);
}

/**
 * The section-stream spec a body heading belongs to (TE-0387 / K4) —
 * `headingToSection` maps `## Log`/`## Review`/… back to their declared
 * record stream. A heading no stream declares answers undefined.
 */
export function recordStreamOfSection(pack: Pack, heading: string) {
  const h = heading.trim().toLowerCase();
  return pack.records?.find(
    (r) => r.storage?.kind === "section" && r.storage.section?.toLowerCase() === h,
  );
}

/**
 * Whether a declared field is marked machine-local (SC-13) — declaration
 * only today: the store does not split field storage on the mark yet.
 */
export function isLocalField(pack: Pack, field: string): boolean {
  return pack.fields[field]?.local === true;
}

/**
 * The declaration of an observed value (TE-0311 / K3) — its max_age and
 * the SC-13 local mark. An undeclared name answers undefined.
 */
export function observedSpec(pack: Pack, name: string) {
  return pack.observed?.[name];
}

/** Whether a declared observed value is machine-local (SC-13). */
export function isLocalObserved(pack: Pack, name: string): boolean {
  return observedSpec(pack, name)?.local === true;
}

/**
 * The observed spec an instance field on a relation declares (TE-0326 /
 * K-a) — its max_age and the SC-13 local mark. A field without
 * `observed` answers undefined.
 */
export function edgeObservedSpec(pack: Pack, relation: string, field: string) {
  return pack.relations?.find((r) => r.id === relation)?.instance_fields?.[field]?.observed;
}

/** Whether an observed edge field is machine-local (SC-13/SC-16). */
export function isLocalEdgeObserved(pack: Pack, relation: string, field: string): boolean {
  return edgeObservedSpec(pack, relation, field)?.local === true;
}

/**
 * Resolve a declared condition's field path on the node — a dotted path
 * walks an object field (`question.to`); a non-object mid-path resolves
 * to undefined and the clause's operator decides what that means.
 */
function fieldValue(node: Record<string, unknown>, path: string): unknown {
  let v: unknown = node;
  for (const seg of path.split(".")) {
    if (v === null || typeof v !== "object") return undefined;
    v = (v as Record<string, unknown>)[seg];
  }
  return v;
}

/** Extra inputs an extended condition gate may read (TE-0475 / K9-2). */
export interface ConditionEvalCtx {
  /** the acting Actor as a plain record — actor clauses read its fields */
  actor?: Record<string, unknown>;
  /** the local machine when no actor carries one */
  machine?: string;
  /** resolve a node id across a relation — the executor supplies the node map */
  node?: (id: string) => object | undefined;
  /** the pack whose relations the across clauses resolve through */
  pack?: Pack;
}

const writerMachineDefault = Object.keys({ machine: 0 } as const)[0];

function operatorHolds(c: { present?: true; absent?: true; equals?: unknown; in?: unknown[] }, v: unknown): boolean {
  if (c.present === true) return !!v;
  if (c.absent === true) return !v;
  if ("equals" in c) return v === c.equals;
  if ("in" in c) return (c.in ?? []).some((x) => x === v);
  return false; // validatePack refuses a clause with no operator
}

/** bare refs and edge objects both resolve their `to` — local to avoid a model import cycle */
function conditionRef(v: unknown): string | undefined {
  if (typeof v === "string") return v;
  if (v !== null && typeof v === "object" && typeof (v as { to?: unknown }).to === "string") {
    return (v as { to: string }).to;
  }
  return undefined;
}

/**
 * Evaluate a declared condition (TE-0309 / K2, extended TE-0475 / K9-2).
 * A plain `field` clause keeps the Markov rule: the node's own stored
 * fields only. The extension adds three pack-declared subjects — actor
 * data, the writer machine, and a field across a declared relation —
 * all supplied by the caller in ctx. `{any: [...]}` ORs its clauses.
 */
export function conditionHolds(
  spec: FieldConditionSpec,
  node: object,
  ctx: ConditionEvalCtx = {},
): boolean {
  const clauses = "any" in spec ? spec.any : [spec];
  const data = node as Record<string, unknown>;
  return clauses.some((c) => {
    if (c.actor !== undefined) {
      if (ctx.actor === undefined) return false;
      return operatorHolds(c.actor, fieldValue(ctx.actor, c.actor.field));
    }
    if (c.writer_machine !== undefined) {
      const field = c.writer_machine === true ? writerMachineDefault : c.writer_machine;
      const machine = ctx.actor?.machine ?? ctx.machine;
      return typeof machine === "string" && data[field] === machine;
    }
    if (c.across !== undefined) {
      const rel = ctx.pack?.relations?.find((r) => r.id === c.across!.relation);
      if (!rel || ctx.node === undefined) return false;
      const raw = data[rel.field];
      const entries = (Array.isArray(raw) ? raw : [raw]).filter((x) => x !== undefined && x !== null);
      const targets = entries
        .map(conditionRef)
        .filter((x): x is string => x !== undefined)
        .map((id) => ctx.node!(id))
        .filter((x): x is object => x !== undefined);
      const wanted = c.across.select?.first_status_in;
      const target = wanted
        ? targets.find((n) => wanted.includes(String((n as Record<string, unknown>).status)))
        : targets[0];
      if (target === undefined) return false;
      return operatorHolds(c.across, fieldValue(target as Record<string, unknown>, c.across.field));
    }
    if (c.field === undefined) return false;
    return operatorHolds(c, fieldValue(data, c.field));
  });
}

/**
 * The field set a type declares (TE-0308 / K2): the pack `fields:` names
 * the type may hold — `fields` is undefined when the type declares no
 * set (it keeps all pack fields), `required` the subset a node of the
 * type must carry. A markdown item type's set always admits the kernel
 * core fields even when its list omits them (TE-0646 / F1).
 */
export function typeFieldSpec(
  pack: Pack,
  typeId: string,
): { fields?: Set<string>; required: Set<string> } {
  const t = typeSpec(pack, typeId);
  return {
    fields:
      t?.fields === undefined
        ? undefined
        : new Set(markdownItemType(t) ? [...t.fields, ...CORE_FIELD_NAMES] : t.fields),
    required: new Set(t?.required ?? []),
  };
}

/**
 * TE-0849: the roots and lookup a file_ref resolution needs. `taskRoot`
 * is the task-folder root (the `workspace` root); `repoDir` maps a repo
 * name to its local checkout — absent or undefined means the repo is not
 * on this machine, which reads as `unavailable`, never `missing`.
 */
export interface FileReferenceEnv {
  taskRoot: string;
  repoDir?: (name: string) => string | undefined;
}

/** What one stored reference value resolved to. */
export type FileReferenceState =
  | "ok"         // the file exists under the resolved root
  | "missing"    // the root resolved, the file is absent
  | "unavailable"// the named repo has no local checkout here
  | "undecided"  // the value does not name a resolvable root
  | "outside";   // the path escapes its declared root — content is never exposed

export interface FileReferenceHit {
  /** the pack field holding the value */
  field: string;
  /** the stored value, qualifier included */
  value: string;
  /** the path part, `@<root>` qualifier stripped */
  path: string;
  /** the root kind the path resolved against */
  root?: "workspace" | "repo";
  /** the repo name the root resolved through, when root is repo */
  repo?: string;
  /** the absolute directory the path joins under */
  dir?: string;
  /** the resolved absolute file path */
  file?: string;
  state: FileReferenceState;
}

/**
 * `<path>@<root>` — the root qualifier is the text after the last `@`,
 * and only when it carries no `/` (repo names may, path segments always
 * do — `design/@2x/logo.png` stays a literal path). `workspace`, `repo`
 * and any other name are qualifiers; anything else is part of the path.
 */
function splitFileRefValue(value: string): { path: string; qualifier?: string } {
  const at = value.lastIndexOf("@");
  if (at <= 0 || at === value.length - 1) return { path: value };
  const qualifier = value.slice(at + 1);
  if (qualifier.includes("/")) return { path: value };
  return { path: value.slice(0, at), qualifier };
}

/** The directory a root qualifier names, or the state that stops resolution. */
function fileRefRootDir(
  qualifier: string | undefined,
  spec: NonNullable<Pack["fields"][string]["file_ref"]>,
  fields: Record<string, unknown>,
  env: FileReferenceEnv,
): { dir?: string; root?: "workspace" | "repo"; repo?: string; state?: FileReferenceState } {
  const repoRoot = (): { dir?: string; root?: "workspace" | "repo"; repo?: string; state?: FileReferenceState } => {
    const name = fields[spec.repo_field ?? "repo"];
    if (typeof name !== "string" || !name.trim()) return { state: "undecided" };
    const dir = env.repoDir?.(name.trim());
    if (!dir || !existsSync(dir)) return { state: "unavailable", repo: name.trim() };
    return { dir, root: "repo", repo: name.trim() };
  };
  if (qualifier === undefined) {
    if (spec.root === "workspace") return { dir: env.taskRoot, root: "workspace" };
    if (spec.root === "repo") return repoRoot();
    return { state: "undecided" };
  }
  if (qualifier === "workspace") return { dir: env.taskRoot, root: "workspace" };
  if (qualifier === "repo") return repoRoot();
  const dir = env.repoDir?.(qualifier);
  if (!dir || !existsSync(dir)) return { state: "unavailable", repo: qualifier };
  return { dir, root: "repo", repo: qualifier };
}

/**
 * Resolve every stored value of the pack's `file_ref` fields against their
 * declared roots (TE-0849). The result is a locator plus a state — the
 * file's content is never read here, and a path that escapes its root is
 * reported `outside` so no surface can expose it.
 */
export function fileReferencesOf(
  pack: Pack,
  fields: Record<string, unknown>,
  env: FileReferenceEnv,
): FileReferenceHit[] {
  const out: FileReferenceHit[] = [];
  for (const [fname, spec] of Object.entries(pack.fields)) {
    const fr = spec.file_ref;
    if (fr === undefined) continue;
    const raw = fields[fname];
    const values = Array.isArray(raw) ? raw : [raw];
    for (const v of values) {
      if (typeof v !== "string" || !v.trim()) continue;
      const value = v.trim();
      const { path, qualifier } = splitFileRefValue(value);
      const hit: FileReferenceHit = { field: fname, value, path, state: "undecided" };
      if (!path) {
        out.push(hit);
        continue;
      }
      const root = fileRefRootDir(qualifier, fr, fields, env);
      hit.root = root.root;
      hit.repo = root.repo;
      if (root.state !== undefined) {
        hit.state = root.state;
        out.push(hit);
        continue;
      }
      const dir = root.dir!;
      hit.dir = dir;
      const file = resolve(dir, path);
      hit.file = file;
      if (file !== dir && !file.startsWith(dir + sep)) {
        hit.state = "outside";
      } else if (existsSync(file) && statSync(file).isFile()) {
        hit.state = "ok";
      } else {
        hit.state = "missing";
      }
      out.push(hit);
    }
  }
  return out;
}

/**
 * The status a new node of this type lands on (TE-0299): the type's
 * declared `initial` when it carries one, else the `status` field's pack
 * default — the same start every undeclared type keeps.
 */
export function initialStatusOf(pack: Pack, typeId: string): string {
  const t = typeSpec(pack, typeId);
  if (t?.initial !== undefined) return t.initial;
  const d = pack.fields.status?.default;
  if (typeof d === "string") return d;
  return pack.statusIds[0];
}

/**
 * The single unflagged status id on a phase — the way kernel code names a
 * lifecycle state without a status literal ("the state on the done
 * phase"). A declared phase holding zero or several unflagged statuses is
 * a pack error — the state name would be ambiguous. A phase the pack
 * leaves out of `phases:` answers "" instead (TE-0650): a non-Forge
 * primary may not carry in_review, and the name degrades to no-match.
 */
export function phaseStatus(pack: Pack, phase: string): string {
  const hits = pack.statuses.filter((s) => s.phase === phase && !s.flag);
  if (hits.length !== 1) {
    if (!pack.phases.includes(phase)) return "";
    throw new PackError(
      `phase '${phase}' holds ${hits.length} unflagged statuses — exactly one expected`,
    );
  }
  return hits[0].id;
}

/** Expand a `from` spec to the concrete status set it names. */
export function expandFrom(
  from: PackFrom,
  statusIds: string[],
  terminal: Set<string>,
): Set<string> {
  if (from === "any") return new Set(statusIds);
  if (from === "non_terminal") return new Set(statusIds.filter((s) => !terminal.has(s)));
  if (from === "terminal") return new Set(terminal);
  if (Array.isArray(from)) return new Set(from);
  return new Set(statusIds.filter((s) => !from.not.includes(s)));
}

/** Expand a `to` spec: absent means the status is untouched. */
export function expandTo(t: PackTransition): Set<string> | null {
  if (t.to === undefined) return null;
  return new Set(Array.isArray(t.to) ? t.to : [t.to]);
}

/**
 * A relation `to` entry names a target type (TE-0298 / C11): a bare type
 * resolves in the pack's own type list; `pack:type` resolves against
 * another pack loaded in the same workspace — registry validation owns
 * that check.
 */
export function parseToType(entry: string): { pack?: string; type: string } {
  const i = entry.indexOf(":");
  if (i < 0) return { type: entry };
  return { pack: entry.slice(0, i), type: entry.slice(i + 1) };
}

/**
 * The type the pack's delivery relation targets (TE-0390) — the node a
 * plan delivers; a delivery record, never a work order. "" when the pack
 * declares no delivery relation.
 */
export function deliveryType(pack: Pack): string {
  const rel = (pack.relations ?? []).find((r) => r.derives === "feature_plans");
  return parseToType(rel?.to?.[0] ?? "").type;
}

/** The App layer's pack name (TE-0763) — the one pack other packs' link
 *  relations resolve to (`to: [apps:app]`). Pack data names it; kernel
 *  code may too, like ops/apps.ts does. */
export const APPS_PACK = "apps";

/**
 * TE-0763: the apps-pack type names an App-link relation admits — a
 * relation declaring `resolve` (K-b) and `context` (K-c) whose `to`
 * names a type of the apps pack. `owner` is the pack the relation lives
 * in — a bare `to` type resolves there. Undefined when the relation is
 * not an App link: `touches`/`grounded_in` answer {app}, a `to` of
 * persons or references answers nothing.
 */
export function appLinkTypes(rel: PackRelation, owner: string): Set<string> | undefined {
  if (rel.resolve === undefined || rel.context === undefined) return undefined;
  const types = new Set<string>();
  for (const entry of rel.to ?? []) {
    const q = parseToType(entry);
    if ((q.pack ?? owner) === APPS_PACK) types.add(q.type);
  }
  return types.size ? types : undefined;
}

function fail(path: string, msg: string): never {
  throw new PackError(`pack ${path}: ${msg}`);
}

/** TE-0662: does a layout widget draw a field of this kind? `range` is
 *  not listed — it reads a two-field date pair and is checked apart. */
function layoutWidgetFits(widget: string, kind: string, items: string | undefined): boolean {
  switch (widget) {
    case "chip":
      return kind === "enum" || kind === "boolean" || kind === "string";
    case "date":
      return kind === "date";
    case "text":
      return kind === "string" || kind === "int" || kind === "number";
    case "markdown":
    case "link":
      return kind === "string";
    case "tags":
      return kind === "array" && items === "string";
    case "check":
      return kind === "boolean";
    case "ref":
      return kind === "ref" || (kind === "array" && items === "ref");
    default:
      return false;
  }
}

/** TE-0662: the widget a layout entry gets when it names none — the
 *  field kind's canonical renderer; undefined when no widget fits.
 *  Exported for ops.layoutOf, which resolves the same default at serve
 *  time (the loader already refused every entry that has none). */
export function layoutDefaultWidget(kind: string, items: string | undefined): string | undefined {
  switch (kind) {
    case "enum":
      return "chip";
    case "boolean":
      return "check";
    case "string":
      return "text";
    case "int":
    case "number":
      return "text";
    case "date":
      return "date";
    case "ref":
      return "ref";
    case "array":
      return items === "string" ? "tags" : items === "ref" ? "ref" : undefined;
    default:
      return undefined;
  }
}

/** Zod parse + semantic checks. Returns the validated pack or throws PackError. */
export function validatePack(raw: unknown, path: string): Pack {
  const parsed = PackSpec.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const at = issue.path.join(".") || "<root>";
    const viewerIndex = issue.path[0] === "viewers" ? issue.path[1] : undefined;
    const viewerId =
      typeof viewerIndex === "number" &&
      typeof raw === "object" &&
      raw !== null &&
      Array.isArray((raw as { viewers?: unknown }).viewers)
        ? (((raw as { viewers: unknown[] }).viewers[viewerIndex] as { id?: unknown })?.id)
        : undefined;
    if (typeof viewerId === "string" && viewerId) {
      fail(path, `viewer '${viewerId}' invalid — ${at}: ${issue.message}`);
    }
    fail(path, `invalid — ${at}: ${issue.message}`);
  }
  const pack = parsed.data;

  // TE-0419: pack-owned node fields — a name a `fields:` entry already
  // owns collides with the kernel's field map and is refused
  for (const name of Object.keys(pack.node_fields ?? {})) {
    if (pack.fields[name] !== undefined) {
      fail(path, `node field '${name}' collides with a kernel field`);
    }
  }
  const declaredFields = { ...pack.fields, ...(pack.node_fields ?? {}) };

  // TE-0646 / F1: the kernel's core field set sits under the pack's own
  // map — a pack that never declares one still loads with it. A pack may
  // re-declare a core field to tune its spec (a status default, drives,
  // a label) but never to change its kind — the kernel's stored shape is
  // fixed. The refusal fires only when a markdown item type could carry
  // the field; yaml-form document types are exempt (D-0039) — their
  // `version`/`id` shape is the document's own. `status` undeclared
  // takes the pack's first status as its default — the start every
  // undeclared type keeps (initialStatusOf reads the same value).
  const markdownTypes = pack.types.filter(markdownItemType);
  for (const [name, spec] of Object.entries(declaredFields)) {
    const core = CORE_FIELDS[name];
    if (core === undefined || spec.kind === core.kind) continue;
    if (markdownTypes.some((t) => t.fields === undefined || t.fields.includes(name))) {
      fail(
        path,
        `field '${name}' is a kernel core field — declared kind '${spec.kind}' conflicts with the core kind '${core.kind}'`,
      );
    }
  }
  const mergedFields: typeof pack.fields = {};
  for (const [name, spec] of Object.entries(CORE_FIELDS)) mergedFields[name] = { ...spec };
  if (declaredFields.status === undefined && pack.statuses.length) {
    mergedFields.status = { ...mergedFields.status, default: pack.statuses[0].id };
  }
  for (const [name, spec] of Object.entries(declaredFields)) {
    mergedFields[name] = name in CORE_FIELDS ? { ...CORE_FIELDS[name], ...spec } : spec;
  }
  pack.fields = mergedFields;

  // TE-0477 / K9-4: max_age_field names a declared node field that carries
  // a duration string. The value is per-node data, so validation can only
  // prove the field exists and has the string shape — the duration itself
  // parses at read time.
  const checkMaxAgeField = (owner: string, field?: string) => {
    if (field === undefined) return;
    const f = pack.fields[field];
    if (!f) {
      fail(path, `${owner} reads its max age from undeclared field '${field}'`);
    } else if (f.kind !== "string") {
      fail(path, `${owner} reads its max age from field '${field}' — not a string duration field`);
    }
  };

  // the phases are the kernel's fixed lifecycle — a phase outside it is unknown
  for (const p of pack.phases) {
    if (!(KERNEL_PHASES as readonly string[]).includes(p)) {
      fail(path, `unknown phase '${p}' — the kernel lifecycle is ${KERNEL_PHASES.join(", ")}`);
    }
  }
  const declaredPhases = new Set(pack.phases);

  const statusIds = pack.statuses.map((s) => s.id);
  const statusSet = new Set(statusIds);
  if (statusSet.size !== statusIds.length) fail(path, "duplicate status ids");
  for (const s of pack.statuses) {
    if (!declaredPhases.has(s.phase)) {
      fail(path, `status '${s.id}' sits on unknown phase '${s.phase}' — declare it under phases:`);
    }
    if (s.phase === "closed" && !s.closed_as) {
      fail(
        path,
        `status '${s.id}' is on the closed phase — it needs closed_as (dropped|archived|deleted)`,
      );
    }
  }
  const terminal = new Set(pack.statuses.filter((s) => s.terminal).map((s) => s.id));

  const typeIds = pack.types.map((t) => t.id);
  const typeSet = new Set(typeIds);
  if (typeSet.size !== typeIds.length) fail(path, "duplicate type ids");

  // TE-0847: profile ids are the values a type's profile_field stores —
  // case-insensitive duplicates would make one stored value name two rules
  const profileIds = new Set<string>();
  for (const p of pack.profiles ?? []) {
    const key = p.id.toLowerCase();
    if (profileIds.has(key)) fail(path, `duplicate profile id '${p.id}'`);
    profileIds.add(key);
  }

  // TE-0851: artifact viewer declarations — ids an artifact link's
  // `viewers` metadata names. Ids dedupe case-insensitively like
  // profiles; `types` entries must name declared types; `extensions`
  // normalize to lowercase bare ext ('.PNG' → 'png') and refuse what a
  // case/dot fix cannot repair. Kind rules: external names its `tool`,
  // mcp names its `server` (tool optional), native names neither, and
  // interactive (TE-0876) covers exactly one extension: html.
  const viewerIds = new Set<string>();
  for (const v of pack.viewers ?? []) {
    const key = v.id.toLowerCase();
    if (viewerIds.has(key)) fail(path, `duplicate viewer id '${v.id}'`);
    viewerIds.add(key);
    for (const t of v.types ?? []) {
      if (!typeSet.has(t)) fail(path, `viewer '${v.id}' types names undeclared type '${t}'`);
    }
    if (v.extensions !== undefined) {
      v.extensions = v.extensions.map((e) => {
        const norm = e.trim().replace(/^\.+/, "").toLowerCase();
        if (!/^[a-z0-9]+$/.test(norm)) {
          fail(path, `viewer '${v.id}' extension '${e}' is not a plain file extension`);
        }
        return norm;
      });
    }
    if (v.kind === "external") {
      if (v.tool === undefined) fail(path, `viewer '${v.id}' is external — it needs a tool name`);
      if (v.server !== undefined) fail(path, `viewer '${v.id}' is external — a server belongs to an mcp viewer`);
    } else if (v.kind === "mcp") {
      if (v.server === undefined) fail(path, `viewer '${v.id}' is mcp — it needs a server name`);
    } else if (v.kind === "interactive") {
      if (v.extensions?.length !== 1 || v.extensions[0] !== "html") {
        fail(path, `viewer '${v.id}' is interactive — its extensions must be exactly html`);
      }
      if (v.tool !== undefined || v.server !== undefined) {
        fail(path, `viewer '${v.id}' is interactive — tool/server belong to external/mcp viewers`);
      }
    } else {
      if (v.tool !== undefined || v.server !== undefined) {
        fail(path, `viewer '${v.id}' is native — tool/server belong to external/mcp viewers`);
      }
    }
  }

  // TE-0526: folder sets — descriptive fields only, every accepted type
  // resolves in this pack or in `pack:type` form for the registry pass,
  // and one type never appears in two sets of this pack.
  const folderSetIds = new Set<string>();
  const folderTypeOwner = new Map<string, string>();
  const descriptiveFolderKinds = new Set(["text", "tag", "color", "icon", "order"]);
  for (const set of pack.folder_sets ?? []) {
    if (/[/\\]/.test(set.id) || set.id === ".." || set.id.includes(":")) {
      fail(path, `folder set '${set.id}' has a bad id — no slash, backslash or colon`);
    }
    if (folderSetIds.has(set.id)) fail(path, `duplicate folder set id '${set.id}'`);
    folderSetIds.add(set.id);
    if (new Set(set.show ?? []).size !== (set.show ?? []).length) {
      fail(path, `folder set '${set.id}' repeats a show surface`);
    }
    for (const entry of set.accepts) {
      const q = parseToType(entry);
      if (q.pack !== undefined) {
        if (q.pack === "" || q.type === "" || q.type.includes(":")) {
          fail(path, `folder set '${set.id}' accepts malformed type '${entry}' — expected 'type' or 'pack:type'`);
        }
      } else if (!typeSet.has(q.type)) {
        fail(path, `folder set '${set.id}' accepts undeclared type '${entry}'`);
      }
      const key = `${q.pack ?? pack.name}:${q.type}`;
      const prior = folderTypeOwner.get(key);
      if (prior !== undefined) {
        fail(path, `type '${entry}' appears in folder sets '${prior}' and '${set.id}' — a type may appear in one set only`);
      }
      folderTypeOwner.set(key, set.id);
    }
    for (const [fname, field] of Object.entries(set.fields ?? {})) {
      if (!descriptiveFolderKinds.has(field.kind)) {
        fail(path, `folder set '${set.id}' field '${fname}' kind '${field.kind}' is not descriptive — use text, tag, color, icon or order; date, observed, relation and required-for-state fields are refused`);
      }
    }
  }

  const capSet = new Set(pack.capabilities ?? []);
  if (capSet.size !== (pack.capabilities ?? []).length) {
    fail(path, "duplicate capability names");
  }

  const relIds = new Set<string>();
  const revIds = new Set<string>();
  for (const r of pack.relations ?? []) {
    if (relIds.has(r.id)) fail(path, `duplicate relation id '${r.id}'`);
    relIds.add(r.id);
    if (r.reverse !== undefined) {
      if (!/^[a-z][a-z0-9_-]*$/.test(r.reverse.id)) {
        fail(path, `relation '${r.id}' reverse id '${r.reverse.id}' is malformed — expected a lowercase name`);
      }
      if (revIds.has(r.reverse.id)) {
        fail(path, `duplicate reverse id '${r.reverse.id}'`);
      }
      revIds.add(r.reverse.id);
    }
    const f = pack.fields[r.field];
    if (!f) fail(path, `relation '${r.id}' stores its ref in undeclared field '${r.field}'`);
    else if (r.resolve !== undefined) {
      // TE-0327 / K-b: a resolve field stores strings, never refs — a
      // scalar, a string list, or an object list whose member holds the
      // string (`to` when the relation names no member). A ref-kind field
      // counts too: the stored ref is a string the same lookup resolves.
      const objectList = f.kind === "array" && f.items === "object";
      const stringCarrying =
        f.kind === "string" ||
        f.kind === "ref" ||
        (f.kind === "array" && (f.items === "string" || f.items === "ref" || f.items === "object"));
      if (!stringCarrying) {
        fail(
          path,
          `relation '${r.id}' declares resolve on field '${r.field}' — not string-carrying (kind: string or an array of strings/objects expected)`,
        );
      }
      const member = typeof r.resolve === "object" ? r.resolve.member : undefined;
      if (member !== undefined && !objectList) {
        fail(
          path,
          `relation '${r.id}' resolves member '${member}' but field '${r.field}' is not an object list (kind: array, items: object expected)`,
        );
      }
    } else {
      // TE-0294 / C7: a match relation stores its edge objects in a shared
      // object list — `array items: object` is ref-carrying for it (each
      // object carries `to`); without match it is not a relation field
      const refCarrying = f.kind === "ref" || (f.kind === "array" && f.items === "ref");
      const objectList = f.kind === "array" && f.items === "object";
      if (!refCarrying && !(r.match !== undefined && objectList)) {
        fail(
          path,
          r.instance_fields
            ? `relation '${r.id}' declares instance_fields on non-ref field '${r.field}' (kind: ref or items: ref expected)`
            : `relation '${r.id}' field '${r.field}' is not ref-carrying (kind: ref or items: ref)`,
        );
      }
      if (r.match !== undefined && !objectList) {
        fail(
          path,
          `relation '${r.id}' has match but field '${r.field}' is not an object list (kind: array, items: object expected)`,
        );
      }
    }
    if (r.ordered && f.kind !== "array") {
      fail(path, `relation '${r.id}' is ordered but field '${r.field}' is not a ref list`);
    }
    if (r.rollup && r.child === undefined) {
      fail(path, `relation '${r.id}' declares rollup but is not a tree (child) relation`);
    }
    for (const ty of r.to ?? []) {
      // TE-0298 / C11: `pack:type` resolves at registry validation against
      // the workspace's loaded packs — the local pass checks only the
      // form; a bare type still resolves in the pack's own type list
      const q = parseToType(ty);
      if (q.pack !== undefined) {
        if (q.pack === "" || q.type === "" || q.type.includes(":")) {
          fail(
            path,
            `relation '${r.id}' targets malformed type '${ty}' — expected 'type' or 'pack:type'`,
          );
        }
        continue;
      }
      if (!typeSet.has(ty)) fail(path, `relation '${r.id}' targets undeclared type '${ty}'`);
      // TE-0327 / K-b: a keyless target type can never match — declare
      // `keys` on it or the resolve finds nothing
      if (r.resolve !== undefined && pack.types.find((t) => t.id === ty)!.keys === undefined) {
        fail(path, `relation '${r.id}' resolves against type '${ty}' which declares no keys`);
      }
    }
    // TE-0538 / SV2: a shape key names a source type of this pack — the
    // node carrying the field; each value entry takes the `to`
    // vocabulary, a bare type checked locally and `pack:type` deferred to
    // registry validation
    for (const [stype, targets] of Object.entries(r.shape ?? {})) {
      if (!typeSet.has(stype)) {
        fail(path, `relation '${r.id}' shape names undeclared source type '${stype}'`);
      }
      for (const ty of targets) {
        const q = parseToType(ty);
        if (q.pack !== undefined) {
          if (q.pack === "" || q.type === "" || q.type.includes(":")) {
            fail(
              path,
              `relation '${r.id}' shape targets malformed type '${ty}' — expected 'type' or 'pack:type'`,
            );
          }
          continue;
        }
        if (!typeSet.has(ty)) {
          fail(path, `relation '${r.id}' shape targets undeclared type '${ty}'`);
        }
      }
    }
    // TE-0396 / K-f: every name `inherits` projects must be a declared
    // pack field; a bare `exempts` id names a relation of this pack —
    // the `pack:<id>` form resolves at registry validation like a `to`
    // entry
    for (const fname of r.inherits ?? []) {
      if (pack.fields[fname] === undefined) {
        fail(path, `relation '${r.id}' inherits undeclared field '${fname}'`);
      }
    }
    if (r.exempts !== undefined) {
      const q = parseToType(r.exempts);
      if (q.pack !== undefined) {
        if (q.pack === "" || q.type === "" || q.type.includes(":")) {
          fail(
            path,
            `relation '${r.id}' exempts malformed relation '${r.exempts}' — expected 'id' or 'pack:id'`,
          );
        }
      } else {
        const target = (pack.relations ?? []).find((x) => x.id === q.type);
        if (!target) {
          fail(path, `relation '${r.id}' exempts '${r.exempts}' — no such relation`);
        } else if (target.inherits === undefined) {
          fail(path, `relation '${r.id}' exempts '${r.exempts}' which declares no inherits`);
        }
      }
    }
    // TE-0397 / K-f: `writes.at` names a declared phase — the claim lands
    // the node on it — and `from_inherits` names an inherits relation the
    // same way `exempts` does: a bare id resolves in this pack, the
    // `pack:<id>` form at registry validation
    if (r.writes !== undefined) {
      if (!declaredPhases.has(r.writes.at)) {
        fail(path, `relation '${r.id}' writes at unknown phase '${r.writes.at}'`);
      }
      const q = parseToType(r.writes.from_inherits);
      if (q.pack !== undefined) {
        if (q.pack === "" || q.type === "" || q.type.includes(":")) {
          fail(
            path,
            `relation '${r.id}' writes from malformed relation '${r.writes.from_inherits}' — expected 'id' or 'pack:id'`,
          );
        }
      } else {
        const target = (pack.relations ?? []).find((x) => x.id === q.type);
        if (!target) {
          fail(
            path,
            `relation '${r.id}' writes from '${r.writes.from_inherits}' — no such relation`,
          );
        } else if (target.inherits === undefined) {
          fail(
            path,
            `relation '${r.id}' writes from '${r.writes.from_inherits}' which declares no inherits`,
          );
        }
      }
    }
    // TE-0539 / SV3: `inherits_down` names the tree relation the same way
    // `exempts` does — a bare id resolves in this pack, the `pack:<id>`
    // form at registry validation
    if (r.inherits_down !== undefined) {
      const q = parseToType(r.inherits_down);
      if (q.pack !== undefined) {
        if (q.pack === "" || q.type === "" || q.type.includes(":")) {
          fail(
            path,
            `relation '${r.id}' inherits_down malformed relation '${r.inherits_down}' — expected 'id' or 'pack:id'`,
          );
        }
      } else {
        const target = (pack.relations ?? []).find((x) => x.id === q.type);
        if (!target) {
          fail(path, `relation '${r.id}' inherits_down '${r.inherits_down}' — no such relation`);
        }
      }
    }
    // TE-0292 / C5: edge data — a pin names the pack field copied off the
    // target at edge write; instance_of binds the edge to one pinned field
    for (const [iname, ispec] of Object.entries(r.instance_fields ?? {})) {
      if (ispec.pin !== undefined && !pack.fields[ispec.pin]) {
        fail(
          path,
          `relation '${r.id}' instance field '${iname}' pins undeclared field '${ispec.pin}'`,
        );
      }
      // TE-0326 / K-a: a pinned value is fixed at edge write; an observed
      // one is rewritten by sightings — one field never carries both
      if (ispec.pin !== undefined && ispec.observed !== undefined) {
        fail(
          path,
          `relation '${r.id}' instance field '${iname}' declares both pin and observed — a pinned value is fixed at edge write, an observed one is rewritten by sightings`,
        );
      }
      checkMaxAgeField(
        `relation '${r.id}' instance field '${iname}'`,
        ispec.observed?.max_age_field,
      );
    }
    if (r.instance_of) {
      const pins = Object.values(r.instance_fields ?? {}).filter((s) => s.pin !== undefined);
      if (pins.length !== 1) {
        fail(
          path,
          `relation '${r.id}' is instance_of — it needs exactly one pin instance field, found ${pins.length}`,
        );
      }
    }
    // TE-0294 / C7: each match key names the instance field an edge object
    // must equal to belong to this relation — an enum instance field also
    // bounds the value a match may name
    for (const [mkey, mval] of Object.entries(r.match ?? {})) {
      const ispec = r.instance_fields?.[mkey];
      if (!ispec) {
        fail(path, `relation '${r.id}' matches on undeclared instance field '${mkey}'`);
      } else if (ispec.observed !== undefined) {
        // TE-0326 / K-a: a match reads the stored edge object — an observed
        // value lives in the observed store, never on the object
        fail(
          path,
          `relation '${r.id}' matches on observed instance field '${mkey}' — an observed value is not stored on the edge object`,
        );
      } else if (ispec.values && !ispec.values.includes(mval as string)) {
        fail(path, `relation '${r.id}' matches on '${mval}' — not a '${mkey}' value`);
      }
    }
    // TE-0295 / C8: lease — held_by names declared statuses; expires
    // names a declared holder field; paths carries the {target} placeholder
    if (r.lease) {
      for (const s of r.lease.held_by) {
        if (!statusSet.has(s)) fail(path, `relation '${r.id}' is held by undeclared status '${s}'`);
      }
      const ef = r.lease.expires?.field;
      if (ef !== undefined && !pack.fields[ef]) {
        fail(path, `relation '${r.id}' expires on undeclared field '${ef}'`);
      }
      if (!r.lease.paths.includes("{target}")) {
        fail(path, `relation '${r.id}' lease paths '${r.lease.paths}' has no {target} placeholder`);
      }
      for (const ph of r.lease.paths.matchAll(/\{([^}]+)\}/g)) {
        if (ph[1] !== "target" && ph[1] !== "holder") {
          fail(path, `relation '${r.id}' lease paths names unknown placeholder '${ph[1]}'`);
        }
      }
    }
    // TE-0296 / C9: a cardinality bound whose min sits over its max can
    // never hold — refuse it at load
    for (const [end, c] of [
      ["cardinality", r.cardinality],
      ["to_cardinality", r.to_cardinality],
    ] as const) {
      if (c?.min !== undefined && c.max !== undefined && c.min > c.max) {
        fail(path, `relation '${r.id}' ${end} min ${c.min} exceeds max ${c.max}`);
      }
    }
    for (const s of r.blocks?.satisfied_by ?? []) {
      if (!statusSet.has(s))
        fail(path, `relation '${r.id}' is satisfied by undeclared status '${s}'`);
    }
    const early = r.blocks?.early;
    if (early) {
      if (!declaredPhases.has(early.phase)) {
        fail(path, `relation '${r.id}' releases early on unknown phase '${early.phase}'`);
      }
      const ef = pack.fields[early.field];
      if (!ef) fail(path, `relation '${r.id}' releases early on undeclared field '${early.field}'`);
      else if (ef.values && !ef.values.includes(early.value)) {
        fail(
          path,
          `relation '${r.id}' releases early on '${early.value}' — not a '${early.field}' value`,
        );
      }
    }
    if (r.derives && r.effect !== "none") {
      fail(path, `relation '${r.id}' feeds derived facet '${r.derives}' but is not effect: none`);
    }
    if (r.allocates) {
      if (
        r.child ||
        r.acyclic ||
        r.ordered ||
        r.rolls_up ||
        r.pauses ||
        r.blocks ||
        r.effect ||
        r.derives ||
        r.lease ||
        r.reverse
      ) {
        fail(path, `relation '${r.id}' allocates — it takes no other edge property`);
      }
      if (!(r.to ?? []).length) {
        fail(path, `relation '${r.id}' allocates but names no target type (to:)`);
      }
      for (const ty of r.to ?? []) {
        // a pack:type target's reusability is registry validation's check
        if (parseToType(ty).pack !== undefined) continue;
        if (!pack.types.find((t) => t.id === ty)?.reusable) {
          fail(path, `relation '${r.id}' allocates non-reusable type '${ty}'`);
        }
      }
      const cf = pack.fields[r.allocates.capacity];
      if (!cf) {
        fail(
          path,
          `relation '${r.id}' reads capacity from undeclared field '${r.allocates.capacity}'`,
        );
      } else if (cf.kind !== "int" && cf.kind !== "number") {
        fail(
          path,
          `relation '${r.id}' capacity field '${r.allocates.capacity}' is not int or number`,
        );
      }
    }
  }

  // TE-0542 / SV6: views — named query shapes. Every named type, edge,
  // field and lane resolves in this pack; `pack:` entries wait for the
  // registry pass like a relation `to` does. A tree needs its edge, a
  // scorecard its columns, and a view id reads as one URL segment.
  // the kernel query keys a view filter may name — anything else must be
  // a declared pack field (parent, unit, …); filing keys (folder/sub/set)
  // stay out: a view renders items, it does not scope a folder set
  const QUERY_FILTER_KEYS = new Set([
    "status", "type", "idea_state", "project", "resource", "text",
    "claimed", "domain", "q", "archived", "starred",
  ]);
  const viewIds = new Set<string>();
  for (const view of pack.views ?? []) {
    if (/[/\\:]/.test(view.id) || view.id === "..") {
      fail(path, `view '${view.id}' has a bad id — no slash, backslash or colon`);
    }
    if (viewIds.has(view.id)) fail(path, `duplicate view id '${view.id}'`);
    viewIds.add(view.id);
    if (view.kind === "tree" && view.edge === undefined) {
      fail(path, `view '${view.id}' is a tree — it needs an edge`);
    }
    if (view.kind === "scorecard" && view.columns === undefined) {
      fail(path, `view '${view.id}' is a scorecard — it needs columns`);
    }
    // TE-0640 / G1: gantt keys — start/end/milestones/deps belong to the
    // gantt kind alone; a gantt needs a date source, every date field
    // resolves (a declared kind:date field or a kernel date), milestones
    // needs an array-of-object field whose drives.member names the entry
    // date, and deps names a relation like edge does
    const KERNEL_VIEW_DATES = new Set(["created", "updated"]);
    if (view.kind === "gantt") {
      if (view.start === undefined && view.end === undefined) {
        fail(path, `view '${view.id}' is a gantt — it needs a start or an end date field`);
      }
      const dateSpec = (value: string | string[], label: string) => {
        for (const f of Array.isArray(value) ? value : [value]) {
          if (KERNEL_VIEW_DATES.has(f)) continue;
          const spec = pack.fields[f];
          if (spec === undefined) {
            fail(path, `view '${view.id}' ${label} '${f}' is not in the pack fields map`);
          } else if (spec.kind !== "date") {
            fail(path, `view '${view.id}' ${label} '${f}' is not a date field`);
          }
        }
      };
      if (view.start !== undefined) dateSpec(view.start, "start");
      if (view.end !== undefined) dateSpec(view.end, "end");
      if (view.milestones !== undefined) {
        const spec = pack.fields[view.milestones];
        if (spec === undefined) {
          fail(path, `view '${view.id}' milestones '${view.milestones}' is not in the pack fields map`);
        } else if (spec.kind !== "array" || spec.items !== "object") {
          fail(path, `view '${view.id}' milestones '${view.milestones}' is not an array-of-object field`);
        } else if (spec.drives?.member === undefined) {
          fail(
            path,
            `view '${view.id}' milestones '${view.milestones}' declares no drives.member for the entry date`,
          );
        }
      }
      if (view.deps !== undefined) {
        const q = parseToType(view.deps);
        if (q.pack !== undefined) {
          if (q.pack === "" || q.type === "" || q.type.includes(":")) {
            fail(path, `view '${view.id}' deps '${view.deps}' is malformed — expected 'id' or 'pack:id'`);
          }
        } else if (!relIds.has(q.type)) {
          fail(path, `view '${view.id}' deps '${view.deps}' is an undeclared relation`);
        }
      }
      // TE-0642: `requires` names the side that gates scheduling — it is
      // meaningless when the view declares no date source for that side
      if (view.requires !== undefined && view[view.requires] === undefined) {
        fail(path, `view '${view.id}' requires '${view.requires}' but declares no ${view.requires} date field`);
      }
    } else {
      for (const key of ["start", "end", "milestones", "deps", "requires"] as const) {
        if (view[key] !== undefined) {
          fail(path, `view '${view.id}' — '${key}' is a gantt-only key`);
        }
      }
    }
    for (const entry of view.types ?? []) {
      const q = parseToType(entry);
      if (q.pack !== undefined) {
        if (q.pack === "" || q.type === "" || q.type.includes(":")) {
          fail(path, `view '${view.id}' type '${entry}' is malformed — expected 'type' or 'pack:type'`);
        }
        continue;
      }
      if (!typeSet.has(q.type)) fail(path, `view '${view.id}' reads undeclared type '${entry}'`);
    }
    if (view.edge !== undefined) {
      const q = parseToType(view.edge);
      if (q.pack !== undefined) {
        if (q.pack === "" || q.type === "" || q.type.includes(":")) {
          fail(path, `view '${view.id}' edge '${view.edge}' is malformed — expected 'id' or 'pack:id'`);
        }
      } else if (!relIds.has(q.type)) {
        fail(path, `view '${view.id}' walks undeclared relation '${view.edge}'`);
      }
    }
    if (view.root !== undefined) {
      const q = parseToType(view.root);
      if (q.pack !== undefined) {
        if (q.pack === "" || q.type === "" || q.type.includes(":")) {
          fail(path, `view '${view.id}' root '${view.root}' is malformed — expected 'type' or 'pack:type'`);
        }
      } else if (!typeSet.has(q.type) && !VIEW_ROOT_REF_RE.test(q.type)) {
        fail(path, `view '${view.id}' root '${view.root}' is neither a declared type nor a node id`);
      }
    }
    // derived row data a grid column may name even though it is not a
    // stored pack field — the row builder owns these keys (TE-0620 / PG3)
    const DERIVED_ROW_KEYS = new Set([
      "problems", "plan_problems", "plan_state", "plan_progress", "progress",
      "status", "phase", "title", "id", "type", "derived_status",
    ]);
    const validateColumnKey = (key: string, label: string) => {
      if (DERIVED_ROW_KEYS.has(key)) return;
      const reverseId = key.startsWith("#~")
        ? key.slice(2)
        : key.startsWith("~")
          ? key.slice(1)
          : undefined;
      if (reverseId !== undefined) {
        if (!revIds.has(reverseId)) {
          fail(path, `view '${view.id}' ${label} '${key}' names undeclared reverse '${reverseId}'`);
        }
        return;
      }
      if (pack.fields[key]) return;
      // TE-0561 / OR2: `<ref field>.<instance field>` — the column reads an
      // edge attribute off the ref field's stored edge objects
      const dot = key.indexOf(".");
      if (dot > 0) {
        const base = key.slice(0, dot);
        const attr = key.slice(dot + 1);
        const f = pack.fields[base];
        if (f === undefined) {
          fail(path, `view '${view.id}' ${label} '${key}' — '${base}' is not in the pack fields map`);
        }
        const refKind = f.kind === "ref" || (f.kind === "array" && f.items === "ref");
        if (!refKind) {
          fail(path, `view '${view.id}' ${label} '${key}' — '${base}' is not a ref field`);
        }
        const attrs = new Set(
          (pack.relations ?? [])
            .filter((r) => r.field === base)
            .flatMap((r) => Object.keys(r.instance_fields ?? {})),
        );
        if (!attrs.has(attr)) {
          fail(
            path,
            `view '${view.id}' ${label} '${key}' — no relation on '${base}' declares instance field '${attr}'`,
          );
        }
        return;
      }
      fail(path, `view '${view.id}' ${label} '${key}' is not in the pack fields map`);
    };
    for (const col of view.columns ?? []) {
      if (typeof col !== "string") {
        if (!VIEW_CELL_TYPES.includes(col.cell as (typeof VIEW_CELL_TYPES)[number])) {
          fail(path, `view '${view.id}' column '${col.key}' has bad cell type '${col.cell}'`);
        }
        if (col.width < 16) {
          fail(path, `view '${view.id}' column '${col.key}' width ${col.width} is under 16`);
        }
      }
      validateColumnKey(typeof col === "string" ? col : col.key, "column");
    }
    if (view.group_by !== undefined) validateColumnKey(view.group_by, "group_by");
    for (const extra of Array.isArray(view.extras) ? view.extras : [view.extras]) {
      if (extra !== undefined && extra !== "found_here") {
        fail(path, `view '${view.id}' extras entry '${extra}' is unknown — expected found_here`);
      }
    }
    if (view.loose !== undefined && view.loose !== "problems") {
      fail(path, `view '${view.id}' loose '${view.loose}' is unknown — expected problems`);
    }
    for (const lane of view.lanes ?? []) {
      if (!pack.fields[lane] && !relIds.has(lane)) {
        fail(path, `view '${view.id}' lane '${lane}' is neither a pack field nor a relation`);
      }
    }
    for (const key of Object.keys(view.filter ?? {})) {
      if (!QUERY_FILTER_KEYS.has(key) && !pack.fields[key]) {
        fail(path, `view '${view.id}' filter reads undeclared field '${key}'`);
      }
    }
    // TE-0578 / PS4: a view's own screen — the module must exist inside
    // the pack folder and its kit major must match the web kit's, so a
    // screen written for another kit major refuses at load, naming the view
    if (view.screen !== undefined) {
      const problem = screenPathProblem(dirname(path), view.screen);
      if (problem !== undefined) fail(path, `view '${view.id}' — ${problem}`);
    }
    if (view.kit !== undefined && view.kit !== WEB_KIT_MAJOR) {
      fail(
        path,
        `view '${view.id}' needs screen kit major ${view.kit} — this tool ships kit major ${WEB_KIT_MAJOR}`,
      );
    }
  }

  // TE-0309 / K2: declared field conditions — a `when` name the pack
  // owns. A name the kernel implements in code is refused; every clause
  // reads a declared field (a dotted path needs an object field) and
  // carries exactly one operator.
  for (const [cname, spec] of Object.entries(pack.conditions ?? {})) {
    if ((CONDITIONS as readonly string[]).includes(cname)) {
      fail(path, `condition '${cname}' is implemented in code — it cannot also be declared`);
    }
    for (const c of "any" in spec ? spec.any : [spec]) {
      const subjects = [c.field !== undefined, c.actor !== undefined, c.writer_machine !== undefined, c.across !== undefined].filter(Boolean).length;
      if (subjects !== 1) {
        fail(path, `condition '${cname}' clause needs exactly one subject — field, actor, writer_machine or across`);
      }
      const operatorSource = c.actor ?? c.across ?? c;
      const ops = ["present", "absent", "equals", "in"].filter((k) => k in operatorSource).length;
      if (c.writer_machine === undefined && ops !== 1) {
        fail(
          path,
          `condition '${cname}' clause needs exactly one of present/absent/equals/in — found ${ops}`,
        );
      }
      if (c.writer_machine !== undefined && ops !== 0) {
        fail(path, `condition '${cname}' writer_machine takes no value operator`);
      }
      if (c.field !== undefined) {
        const top = c.field.split(".")[0];
        const f = pack.fields[top];
        if (!f) {
          fail(path, `condition '${cname}' reads undeclared field '${c.field}'`);
        } else if (c.field.includes(".") && f.kind !== "object") {
          fail(path, `condition '${cname}' walks '${c.field}' — '${top}' is not an object field`);
        }
      }
      if (c.writer_machine !== undefined && c.writer_machine !== true && !pack.fields[c.writer_machine]) {
        fail(path, `condition '${cname}' writer_machine names undeclared field '${c.writer_machine}'`);
      }
      if (c.across !== undefined) {
        const rel = (pack.relations ?? []).find((r) => r.id === c.across!.relation);
        if (!rel) fail(path, `condition '${cname}' across names undeclared relation '${c.across.relation}'`);
        for (const st of c.across.select?.first_status_in ?? []) {
          if (!statusSet.has(st)) fail(path, `condition '${cname}' across selects undeclared status '${st}'`);
        }
      }
    }
  }

  // TE-0398 / G1: a date field's drives — the flags the Clock derives at
  // read time. `drives` belongs on a `date` field, or on an
  // `array items: object` field whose `member` names each entry's date;
  // a flag name that collides with a `when` condition would never reach
  // the flag (the condition resolves first), so it is refused.
  const dateFlags = new Set<string>();
  for (const [fname, spec] of Object.entries(pack.fields)) {
    const d = spec.drives;
    if (d === undefined) continue;
    if (spec.kind === "date") {
      if (d.member !== undefined) {
        fail(path, `field '${fname}' drives names member — member is for array-of-object fields`);
      }
    } else if (spec.kind === "array" && spec.items === "object") {
      if (d.member === undefined) {
        fail(
          path,
          `field '${fname}' drives needs member — the object member holding each entry's date`,
        );
      }
    } else {
      fail(
        path,
        `field '${fname}' is ${spec.kind} — drives belongs on a date field or an array of dated objects`,
      );
    }
    if (typeof d.recur === "string" && /^0+(?:\.0+)?(?:ms|s|m|h|d)$/.test(d.recur)) {
      fail(path, `field '${fname}' drives.recur must be a positive period`);
    }
    // TE-0460: the {field} form reads the period off the node — the named
    // field must exist and hold a string (the duration text)
    if (typeof d.recur === "object" && d.recur !== undefined) {
      const rf = pack.fields[d.recur.field];
      if (!rf) {
        fail(path, `field '${fname}' drives.recur names field '${d.recur.field}' — not in the pack fields map`);
      } else if (rf.kind !== "string") {
        fail(path, `field '${fname}' drives.recur field '${d.recur.field}' is ${rf.kind} — a duration text field must be a string`);
      }
    }
    for (const flag of Object.keys(d.flags)) {
      if (
        (CONDITIONS as readonly string[]).includes(flag) ||
        pack.conditions?.[flag] !== undefined
      ) {
        fail(path, `field '${fname}' drives flag '${flag}' — the name is already a when condition`);
      }
      dateFlags.add(flag);
    }
  }

  // TE-0849: a file_ref field carries design-file references — string
  // values only (a scalar or a string list), and its repo_field names a
  // declared field so a repo-rooted reference can find its checkout
  for (const [fname, spec] of Object.entries(pack.fields)) {
    const fr = spec.file_ref;
    if (fr === undefined) continue;
    const stringCarrying =
      spec.kind === "string" || (spec.kind === "array" && spec.items === "string");
    if (!stringCarrying) {
      fail(
        path,
        `field '${fname}' is ${spec.kind}${spec.items ? ` items: ${spec.items}` : ""} — file_ref needs a string field or a string list`,
      );
    }
    const repoField = fr.repo_field ?? "repo";
    if (fr.root === "repo" || repoField !== "repo") {
      if (pack.fields[repoField] === undefined) {
        fail(
          path,
          `field '${fname}' file_ref names repo_field '${repoField}' — not in the pack fields map`,
        );
      }
    }
  }

  // TE-0421: an action label names a declared transition action — a typo
  // here would silently never render
  const actionIds = new Set(pack.transitions.map((t) => t.action));
  for (const action of Object.keys(pack.ui?.actions ?? {})) {
    if (!actionIds.has(action))
      fail(path, `ui.actions names undeclared transition action '${action}'`);
  }

  for (const t of pack.transitions) {
    // TE-0456: an automatic row is the daemon's own timed move — never a
    // human/agent row, and never unconditional (it would fire every tick)
    if (t.auto === true) {
      if (t.by !== "daemon") {
        fail(path, `transition '${t.action}' declares auto but its gate is '${t.by}' — auto transitions need by: daemon`);
      }
      if (!t.when?.length) {
        fail(path, `transition '${t.action}' declares auto without a when clause — an unconditional auto transition would loop`);
      }
    }
    // TE-0541 / SV5: `unit` pairs with `by: unit_approver` and names a
    // relation of this pack — the node's effective value on it resolves
    // the org units whose `approvers` may fire the transition
    if (t.by === "unit_approver" && t.unit === undefined) {
      fail(path, `transition '${t.action}' is by: unit_approver but names no unit relation`);
    }
    if (t.unit !== undefined) {
      if (t.by !== "unit_approver") {
        fail(
          path,
          `transition '${t.action}' names unit but its gate is '${t.by}' — unit belongs to by: unit_approver`,
        );
      }
      const q = parseToType(t.unit);
      if (q.pack !== undefined && q.pack !== pack.name) {
        fail(
          path,
          `transition '${t.action}' unit '${t.unit}' names another pack — the unit relation must be the node's own`,
        );
      }
      if (q.type === "" || q.type.includes(":") || !(pack.relations ?? []).some((r) => r.id === q.type)) {
        fail(path, `transition '${t.action}' unit '${t.unit}' — no such relation`);
      }
    }
    // a `when` name resolves to the code vocabulary, a declared
    // condition or a date-driven flag — anything else is a typo the
    // pack refuses at load
    for (const w of t.when ?? []) {
      if (
        !(CONDITIONS as readonly string[]).includes(w) &&
        pack.conditions?.[w] === undefined &&
        !dateFlags.has(w)
      ) {
        fail(
          path,
          `transition '${t.action}' names unknown condition '${w}' — declare it under conditions: or use a kernel condition`,
        );
      }
    }
    for (const s of expandFrom(t.from, statusIds, terminal)) {
      if (!statusSet.has(s))
        fail(path, `transition '${t.action}' runs from undeclared status '${s}'`);
    }
    for (const s of expandTo(t) ?? []) {
      if (!statusSet.has(s))
        fail(path, `transition '${t.action}' targets undeclared status '${s}'`);
    }
    for (const ty of t.types ?? []) {
      if (!typeSet.has(ty)) fail(path, `transition '${t.action}' names undeclared type '${ty}'`);
    }
    for (const u of Array.isArray(t.ui) ? t.ui : t.ui ? [t.ui] : []) {
      const ut = u.types === undefined ? [] : Array.isArray(u.types) ? u.types : u.types.not;
      for (const ty of ut) {
        if (!typeSet.has(ty))
          fail(path, `transition '${t.action}' ui hint names undeclared type '${ty}'`);
      }
      const us =
        u.statuses === undefined ? [] : Array.isArray(u.statuses) ? u.statuses : u.statuses.not;
      for (const s of us) {
        if (!statusSet.has(s))
          fail(path, `transition '${t.action}' ui hint names undeclared status '${s}'`);
      }
      // TE-0394 / K6 (gap 2): a declared action-group list owns the bar's
      // order — a hint's group must name one of them
      if (
        pack.ui?.action_groups &&
        u.group !== undefined &&
        !pack.ui.action_groups.includes(u.group)
      ) {
        fail(path, `transition '${t.action}' ui hint names undeclared action group '${u.group}'`);
      }
    }
    // TE-0555: on a unit_approver row every bar hint must ask who approves —
    // the probe's `as` stand-in never reaches the fire body, so a hint
    // without a field-'as' prompt could only fail at the gate. A row with
    // no ui draws no button and needs none.
    if (t.by === "unit_approver") {
      for (const u of Array.isArray(t.ui) ? t.ui : t.ui ? [t.ui] : []) {
        if (u.refused === true) continue;
        const p = u.prompt;
        if (typeof p !== "object" || p.field !== "as") {
          fail(
            path,
            `transition '${t.action}' is by: unit_approver — every ui hint must prompt for field 'as' (the approving person)`,
          );
        }
      }
    }
  }

  // TE-0393 / K6 (gap 3): the importer's maps name declared types and
  // statuses — a key spelling out a name the pack does not declare fails
  for (const [prefix, t] of Object.entries(pack.import?.prefix_type ?? {})) {
    if (!typeSet.has(t)) fail(path, `import prefix '${prefix}' names undeclared type '${t}'`);
  }
  for (const [word, s] of Object.entries(pack.import?.status_word ?? {})) {
    if (!statusSet.has(s))
      fail(path, `import status word '${word}' names undeclared status '${s}'`);
  }
  if (pack.import?.default_type !== undefined && !typeSet.has(pack.import.default_type)) {
    fail(path, `import default_type names undeclared type '${pack.import.default_type}'`);
  }
  if (pack.import?.default_status !== undefined && !statusSet.has(pack.import.default_status)) {
    fail(path, `import default_status names undeclared status '${pack.import.default_status}'`);
  }

  // TE-0299: a type's declared `statuses` bound the lifecycle it may hold —
  // every declared status names a pack status, `initial` is one of them,
  // and no transition row the type can fire lands it outside the set
  for (const ty of pack.types) {
    // TE-0817: a per-status display override or the standing flag only make
    // sense on a type that declares the lifecycle they hang off
    if (ty.status_display !== undefined) {
      if (ty.statuses === undefined) {
        fail(path, `type '${ty.id}' declares status_display without statuses — declare the set first`);
      }
      for (const s of Object.keys(ty.status_display)) {
        if (!statusSet.has(s)) {
          fail(path, `type '${ty.id}' status_display names undeclared status '${s}'`);
        } else if (ty.statuses !== undefined && !ty.statuses.includes(s)) {
          fail(path, `type '${ty.id}' status_display '${s}' is outside its declared statuses`);
        }
      }
    }
    if (ty.standing === true && ty.statuses === undefined) {
      fail(path, `type '${ty.id}' declares standing without statuses — there is no terminal state to stand`);
    }
    if (ty.statuses === undefined) {
      if (ty.initial !== undefined) {
        fail(path, `type '${ty.id}' declares initial without statuses — declare the set first`);
      }
      continue;
    }
    const set = new Set(ty.statuses);
    for (const s of ty.statuses) {
      if (!statusSet.has(s)) fail(path, `type '${ty.id}' declares undeclared status '${s}'`);
    }
    if (ty.initial === undefined) {
      fail(path, `type '${ty.id}' declares statuses but no initial — where does it start?`);
    } else if (!set.has(ty.initial)) {
      fail(path, `type '${ty.id}' initial '${ty.initial}' is outside its declared statuses`);
    }
    for (const tr of pack.transitions) {
      if (tr.types !== undefined && !tr.types.includes(ty.id)) continue;
      const reach = expandFrom(tr.from, statusIds, terminal);
      if (!ty.statuses.some((s) => reach.has(s))) continue; // the type never fires this row
      for (const s of expandTo(tr) ?? []) {
        if (!set.has(s)) {
          fail(
            path,
            `transition '${tr.action}' lands type '${ty.id}' on '${s}' — outside its declared statuses`,
          );
        }
      }
    }
  }

  // TE-0422: a type's declared node sections name free headings only —
  // one the kernel's own template or a record stream's section already
  // owns collides: the renderer would emit the head twice, or a managed
  // section would read as a fillable one
  const ownedHeads = new Set<string>([
    ...KERNEL_NODE_SECTIONS.map((h) => h.toLowerCase()),
    ...(pack.records ?? [])
      .map((r) => r.storage)
      .filter((s) => s?.kind === "section" && s.section)
      .map((s) => s!.section!.toLowerCase()),
  ]);
  for (const ty of pack.types) {
    const seenHeads = new Set<string>();
    for (const h of ty.sections ?? []) {
      const key = h.toLowerCase();
      if (seenHeads.has(key)) fail(path, `type '${ty.id}' declares node section '${h}' twice`);
      seenHeads.add(key);
      if (ownedHeads.has(key)) {
        fail(path, `type '${ty.id}' node section '${h}' collides with a kernel-owned heading`);
      }
    }
  }

  // TE-0308 / K2: a type's field set names entries of the pack `fields:`
  // map, and `required` names entries inside that set — a type with no
  // set keeps all pack fields and declares no required names
  for (const ty of pack.types) {
    for (const fn of ty.fields ?? []) {
      if (!pack.fields[fn]) {
        fail(path, `type '${ty.id}' field '${fn}' is not in the pack fields map`);
      }
    }
    if (ty.required !== undefined) {
      if (ty.fields === undefined) {
        fail(path, `type '${ty.id}' declares required without a field set — declare fields first`);
      }
      for (const fn of ty.required) {
        if (!typeFieldAdmits(ty, fn)) {
          fail(path, `type '${ty.id}' requires '${fn}' — outside its declared field set`);
        }
      }
    }
    // TE-0847: profile section rules — `profile_field` stores the selected
    // profile ids and `profile_sections` names the headings they union.
    // Every name must resolve to declared pack data, and no heading may
    // claim a kernel-owned or record-owned section.
    if (ty.profile_sections !== undefined && ty.profile_field === undefined) {
      fail(path, `type '${ty.id}' profile_sections needs profile_field`);
    }
    if (ty.profile_field !== undefined) {
      if (!(pack.profiles ?? []).length) {
        fail(path, `type '${ty.id}' profile_field '${ty.profile_field}' needs declared profiles`);
      }
      const pf = pack.fields[ty.profile_field];
      if (pf === undefined) {
        fail(path, `type '${ty.id}' profile_field '${ty.profile_field}' is not in the pack fields map`);
      } else if (!typeFieldAdmits(ty, ty.profile_field)) {
        fail(path, `type '${ty.id}' profile_field '${ty.profile_field}' is outside its declared field set`);
      } else if (pf.kind !== "array" || pf.items !== "string") {
        fail(path, `type '${ty.id}' profile_field '${ty.profile_field}' is ${pf.kind} — must be an array of strings`);
      }
    }
    if (ty.profile_sections !== undefined) {
      const ps = ty.profile_sections;
      if (ps.common === undefined && Object.keys(ps.profiles ?? {}).length === 0) {
        fail(path, `type '${ty.id}' profile_sections declares no section rules`);
      }
      const checkProfileRules = (where: string, rules: ProfileSectionSpec | undefined) => {
        if (rules === undefined) return;
        const required = new Set<string>();
        const optional = new Set<string>();
        for (const h of rules.required ?? []) {
          const key = h.toLowerCase();
          if (required.has(key)) {
            fail(path, `type '${ty.id}' profile section ${where} names '${h}' twice`);
          }
          required.add(key);
          if (ownedHeads.has(key)) {
            fail(path, `type '${ty.id}' profile section ${where} '${h}' collides with a kernel-owned heading`);
          }
        }
        for (const h of rules.optional ?? []) {
          const key = h.toLowerCase();
          if (optional.has(key)) {
            fail(path, `type '${ty.id}' profile section ${where} names '${h}' twice`);
          }
          optional.add(key);
          if (required.has(key)) {
            fail(path, `type '${ty.id}' profile section ${where} names '${h}' as both required and optional`);
          }
          if (ownedHeads.has(key)) {
            fail(path, `type '${ty.id}' profile section ${where} '${h}' collides with a kernel-owned heading`);
          }
        }
      };
      checkProfileRules("common", ps.common);
      const seenProfileRules = new Map<string, string>();
      for (const [pid, rules] of Object.entries(ps.profiles ?? {})) {
        const key = pid.toLowerCase();
        if (!profileIds.has(key)) {
          fail(path, `type '${ty.id}' profile_sections names undeclared profile '${pid}'`);
        }
        const prior = seenProfileRules.get(key);
        if (prior !== undefined) {
          fail(path, `type '${ty.id}' profile_sections names profile '${pid}' twice (also '${prior}')`);
        }
        seenProfileRules.set(key, pid);
        checkProfileRules(`profile '${pid}'`, rules);
      }
    }
    // TE-0460: `spawns` names the flag that fires the spawn, the object
    // field holding the item template and the date field the daemon writes
    // as the exactly-once witness. All three must exist: the flag in some
    // date field's drives, the two fields in the pack map (and inside the
    // type's own set when it declares one) — template an object, memory a
    // date. A type that spawns but can never carry the firing date field
    // is refused too.
    if (ty.spawns !== undefined) {
      const sp = ty.spawns;
      if (!dateFlags.has(sp.on)) {
        fail(path, `type '${ty.id}' spawns on '${sp.on}' — no date field drives that flag`);
      }
      const inSet = (fn: string) => typeFieldAdmits(ty, fn);
      const tf = pack.fields[sp.template];
      if (!tf) fail(path, `type '${ty.id}' spawns template field '${sp.template}' is not in the pack fields map`);
      else if (tf.kind !== "object") fail(path, `type '${ty.id}' spawns template field '${sp.template}' is ${tf.kind} — must be an object`);
      else if (!inSet(sp.template)) fail(path, `type '${ty.id}' spawns template field '${sp.template}' is outside its declared field set`);
      const mf = pack.fields[sp.memory];
      if (!mf) fail(path, `type '${ty.id}' spawns memory field '${sp.memory}' is not in the pack fields map`);
      else if (mf.kind !== "date") fail(path, `type '${ty.id}' spawns memory field '${sp.memory}' is ${mf.kind} — must be a date`);
      else if (!inSet(sp.memory)) fail(path, `type '${ty.id}' spawns memory field '${sp.memory}' is outside its declared field set`);
      if (sp.template === sp.memory) fail(path, `type '${ty.id}' spawns template and memory name the same field '${sp.template}'`);
      const firing = Object.entries(pack.fields).some(
        ([fn, f]) => f.drives && sp.on in f.drives.flags && inSet(fn),
      );
      if (!firing) fail(path, `type '${ty.id}' spawns on '${sp.on}' but its field set carries no date field driving it`);
    }
    // TE-0648 / D-0042: `repeats` names the field holding the cadence, the
    // date fields that shift forward on the copy and the date field the
    // daemon writes as the exactly-once witness. Every name must exist:
    // `field` a string, `move` entries and `memory` dates, all in the pack
    // map and inside the type's own set when it declares one. `memory` is
    // the daemon's stamp — it must not name `field` or a `move` entry.
    if (ty.repeats !== undefined) {
      const rp = ty.repeats;
      const inSet = (fn: string) => typeFieldAdmits(ty, fn);
      const cf = pack.fields[rp.field];
      if (!cf) fail(path, `type '${ty.id}' repeats field '${rp.field}' is not in the pack fields map`);
      else if (cf.kind !== "string") fail(path, `type '${ty.id}' repeats field '${rp.field}' is ${cf.kind} — must be a string`);
      else if (!inSet(rp.field)) fail(path, `type '${ty.id}' repeats field '${rp.field}' is outside its declared field set`);
      for (const mn of rp.move) {
        const df = pack.fields[mn];
        if (!df) fail(path, `type '${ty.id}' repeats move field '${mn}' is not in the pack fields map`);
        else if (df.kind !== "date") fail(path, `type '${ty.id}' repeats move field '${mn}' is ${df.kind} — must be a date`);
        else if (!inSet(mn)) fail(path, `type '${ty.id}' repeats move field '${mn}' is outside its declared field set`);
      }
      const mf = pack.fields[rp.memory];
      if (!mf) fail(path, `type '${ty.id}' repeats memory field '${rp.memory}' is not in the pack fields map`);
      else if (mf.kind !== "date") fail(path, `type '${ty.id}' repeats memory field '${rp.memory}' is ${mf.kind} — must be a date`);
      else if (!inSet(rp.memory)) fail(path, `type '${ty.id}' repeats memory field '${rp.memory}' is outside its declared field set`);
      if (rp.field === rp.memory) fail(path, `type '${ty.id}' repeats field and memory name the same field '${rp.field}'`);
      if (rp.move.includes(rp.memory)) fail(path, `type '${ty.id}' repeats memory '${rp.memory}' is also a move field — the witness must be its own field`);
      if (rp.move.includes(rp.field)) fail(path, `type '${ty.id}' repeats field '${rp.field}' is also a move field — the cadence is not a date`);
    }
    // TE-0656 / D-0044: a `derived_status` map keys on the kernel
    // condition names and declares on a source or container type — the
    // kernel picks the algorithm from the flag, so the declaration alone
    // picks nothing. A source produces empty/open/finished, a container
    // all four; a container flag wins when a type carries both.
    if (ty.derived_status !== undefined) {
      const container = ty.container === true;
      if (ty.source !== true && !container) {
        fail(
          path,
          `type '${ty.id}' declares derived_status without source or container — the kernel has no algorithm for it`,
        );
      }
      const need = container
        ? DERIVED_STATUS_CONDITIONS
        : DERIVED_STATUS_CONDITIONS.filter((c) => c !== "moving");
      for (const c of need) {
        if (ty.derived_status[c] === undefined) {
          fail(path, `type '${ty.id}' derived_status misses '${c}'`);
        }
      }
    }
    // TE-0327 / K-b: `keys` names the fields whose values identify the
    // node — pack field names, inside the type's own set when it has one
    for (const kn of ty.keys ?? []) {
      if (!pack.fields[kn]) {
        fail(path, `type '${ty.id}' key '${kn}' is not in the pack fields map`);
      } else if (!typeFieldAdmits(ty, kn)) {
        fail(path, `type '${ty.id}' key '${kn}' is outside its declared field set`);
      }
    }
    // TE-0658: `editable` names the fields a human may set on an existing
    // node — each must be a declared field the type admits, and never a
    // kernel-owned name (identity, lifecycle, claim/review bookkeeping)
    for (const en of ty.editable ?? []) {
      if (NON_EDITABLE_FIELDS.has(en)) {
        fail(path, `type '${ty.id}' editable field '${en}' is kernel-owned — it may not be set by hand`);
      }
      if (!pack.fields[en]) {
        fail(path, `type '${ty.id}' editable field '${en}' is not in the pack fields map`);
      } else if (!typeFieldAdmits(ty, en)) {
        fail(path, `type '${ty.id}' editable field '${en}' is outside its declared field set`);
      }
    }
    // TE-0662/TE-0665: `layout` places the type's fields and kernel
    // blocks on the item page — header chips, a strip band, foldable
    // sections and the ordered page blocks. Every placed field name must
    // be a declared field the type admits; the widget must fit the field
    // kind; a tone key must be a value the field can produce; a field or
    // block sits in one place only; section ids are unique, never
    // kernel-owned, and their show_when names declared statuses; body
    // tabs and agent_fold names must be known and placed.
    if (ty.layout !== undefined) {
      const typeStatuses = new Set(ty.statuses ?? statusIds);
      const placed = new Set<string>();
      const placedBlocks = new Set<string>();
      const checkLayoutBlock = (name: string, where: string) => {
        if (!(LAYOUT_BLOCKS as readonly string[]).includes(name)) {
          fail(
            path,
            `type '${ty.id}' layout ${where} block '${name}' is not a known block (${LAYOUT_BLOCKS.join(", ")})`,
          );
        }
        if (placedBlocks.has(name)) {
          fail(path, `type '${ty.id}' layout places block '${name}' twice`);
        }
        placedBlocks.add(name);
      };
      const checkLayoutEntry = (en: LayoutEntrySpec, where: string) => {
        const obj = typeof en === "string" ? undefined : en;
        if (obj?.block !== undefined) {
          checkLayoutBlock(obj.block, where);
          return;
        }
        const names = typeof en === "string" ? [en] : obj!.fields ?? [obj!.field!];
        const shown = typeof en === "string" ? en : (obj!.field ?? obj!.fields!.join(" + "));
        const specs = names.map((fn) => {
          const fspec = pack.fields[fn];
          if (fspec === undefined) {
            fail(path, `type '${ty.id}' layout ${where} field '${fn}' is not in the pack fields map`);
          }
          if (!typeFieldAdmits(ty, fn)) {
            fail(path, `type '${ty.id}' layout ${where} field '${fn}' is outside its declared field set`);
          }
          if (placed.has(fn)) {
            fail(path, `type '${ty.id}' layout places field '${fn}' twice`);
          }
          placed.add(fn);
          return fspec;
        });
        // the widget: an explicit one, the pair's range, or the kind's default
        let widget: string | undefined;
        if (names.length === 2) {
          if (obj?.widget !== undefined && obj.widget !== "range") {
            fail(
              path,
              `type '${ty.id}' layout ${where} '${shown}' reads two fields — only the range widget does`,
            );
          }
          widget = "range";
          for (const [i, fn] of names.entries()) {
            if (specs[i].kind !== "date") {
              fail(
                path,
                `type '${ty.id}' layout ${where} range field '${fn}' is ${specs[i].kind} — must be a date`,
              );
            }
          }
        } else {
          const fspec = specs[0];
          widget = obj?.widget ?? layoutDefaultWidget(fspec.kind, fspec.items);
          if (widget === undefined) {
            fail(
              path,
              `type '${ty.id}' layout ${where} field '${names[0]}' (${fspec.kind}) has no widget`,
            );
          }
          if (widget === "range") {
            fail(
              path,
              `type '${ty.id}' layout ${where} field '${names[0]}' — the range widget reads a fields pair, not one field`,
            );
          }
          if (!layoutWidgetFits(widget, fspec.kind, fspec.items)) {
            fail(
              path,
              `type '${ty.id}' layout ${where} widget '${widget}' does not fit field '${names[0]}' (${fspec.kind})`,
            );
          }
          if (obj?.relative === true && fspec.kind !== "date") {
            fail(
              path,
              `type '${ty.id}' layout ${where} field '${names[0]}' (${fspec.kind}) — relative is for date fields only`,
            );
          }
        }
        // a tone key must be a value the field can produce — an enum or
        // boolean value, or a date position for a date/range entry
        const tone = obj?.tone;
        if (tone !== undefined) {
          const keys = Object.keys(tone);
          if (widget === "range" || specs.every((s) => s.kind === "date")) {
            for (const k of keys) {
              if (!(LAYOUT_DATE_KEYS as readonly string[]).includes(k)) {
                fail(
                  path,
                  `type '${ty.id}' layout ${where} '${shown}' tone key '${k}' is not a date key (${LAYOUT_DATE_KEYS.join(", ")})`,
                );
              }
            }
          } else {
            const fspec = specs[0];
            const allowed =
              fspec.kind === "enum"
                ? fspec.values_ref === "types"
                  ? typeIds
                  : fspec.values_ref === "statuses"
                    ? statusIds
                    : (fspec.values ?? [])
                : fspec.kind === "boolean"
                  ? ["true", "false"]
                  : undefined;
            if (allowed === undefined) {
              fail(
                path,
                `type '${ty.id}' layout ${where} field '${names[0]}' (${fspec.kind}) takes no tone`,
              );
            }
            for (const k of keys) {
              if (!allowed.includes(k)) {
                fail(
                  path,
                  `type '${ty.id}' layout ${where} field '${names[0]}' tone key '${k}' is not a declared value (${allowed.join(", ")})`,
                );
              }
            }
          }
        }
      };
      for (const en of ty.layout.header ?? []) checkLayoutEntry(en, "header");
      for (const en of ty.layout.strip ?? []) checkLayoutEntry(en, "strip");
      const seenSections = new Set<string>();
      for (const sec of ty.layout.sections ?? []) {
        if (typeof sec === "string") {
          if (!(LAYOUT_BLOCKS as readonly string[]).includes(sec)) {
            fail(
              path,
              `type '${ty.id}' layout section '${sec}' is not a known block (${LAYOUT_BLOCKS.join(", ")})`,
            );
          }
          if (!(LAYOUT_SECTION_BLOCKS as readonly string[]).includes(sec)) {
            fail(
              path,
              `type '${ty.id}' layout section '${sec}' is not a kernel section block (${LAYOUT_SECTION_BLOCKS.join(", ")})`,
            );
          }
          checkLayoutBlock(sec, `section '${sec}'`);
          continue;
        }
        const key = sec.id.toLowerCase();
        if (seenSections.has(key)) {
          fail(path, `type '${ty.id}' layout declares section '${sec.id}' twice`);
        }
        seenSections.add(key);
        if ((LAYOUT_KERNEL_SECTIONS as readonly string[]).includes(key)) {
          fail(
            path,
            `type '${ty.id}' layout section '${sec.id}' clashes with a kernel section name`,
          );
        }
        for (const s of sec.show_when?.status ?? []) {
          if (!typeStatuses.has(s)) {
            fail(
              path,
              `type '${ty.id}' layout section '${sec.id}' show_when names status '${s}' the type does not declare`,
            );
          }
        }
        for (const en of sec.fields) checkLayoutEntry(en, `section '${sec.id}'`);
      }
      for (const block of ty.layout.blocks ?? []) {
        checkLayoutBlock(block, "blocks");
      }
      if (ty.layout.body?.tabs !== undefined) {
        const tabs = ty.layout.body.tabs;
        if (tabs.length === 0) {
          fail(path, `type '${ty.id}' layout body.tabs must name at least one tab`);
        }
        for (const tab of tabs) {
          if (!(LAYOUT_TABS as readonly string[]).includes(tab)) {
            fail(
              path,
              `type '${ty.id}' layout body tab '${tab}' is not a known tab (${LAYOUT_TABS.join(", ")})`,
            );
          }
        }
      }
      for (const block of ty.layout.agent_fold ?? []) {
        if (!(LAYOUT_BLOCKS as readonly string[]).includes(block)) {
          fail(
            path,
            `type '${ty.id}' layout agent_fold block '${block}' is not a known block (${LAYOUT_BLOCKS.join(", ")})`,
          );
        }
      }
      for (const block of ty.layout.agent_fold ?? []) {
        if (!placedBlocks.has(block)) {
          fail(path, `type '${ty.id}' layout agent_fold block '${block}' is not placed`);
        }
      }
    }
    // TE-0669 / GLOBAL-WORKSPACE 4b: a superglobal node is a shared fact,
    // not work — it cannot be claimed, it holds at most one standing
    // status, and it never reads a workspace.yaml collection.
    if (ty.scope === "superglobal") {
      if (ty.claimable === true) {
        fail(path, `type '${ty.id}' is scope: superglobal — claimable must not be true`);
      }
      if ((ty.statuses?.length ?? 0) > 1) {
        fail(path, `type '${ty.id}' is scope: superglobal — statuses may name at most one standing status`);
      }
      if (ty.workspace_collection !== undefined) {
        fail(path, `type '${ty.id}' is scope: superglobal — workspace_collection is project-only`);
      }
    }
    // TE-0325 / K-e: the document glob resolves inside the task folder —
    // an absolute or climbing pattern would read outside the workspace
    if (ty.files !== undefined && (isAbsolute(ty.files) || ty.files.split("/").includes(".."))) {
      fail(path, `type '${ty.id}' files glob '${ty.files}' escapes the task folder`);
    }
    // TE-0474 / K9-1: document-form and workspace-collection declarations —
    // one node source per type; every name they use must be declared data
    if (ty.document !== undefined && ty.files === undefined) {
      fail(path, `type '${ty.id}' declares a document form without a files glob`);
    }
    if (ty.files !== undefined && ty.workspace_collection !== undefined) {
      fail(
        path,
        `type '${ty.id}' declares files and a workspace collection — one node source only`,
      );
    }
    if (ty.document?.sha256 !== undefined && pack.fields[ty.document.sha256] === undefined) {
      fail(path, `type '${ty.id}' derives sha256 into undeclared field '${ty.document.sha256}'`);
    }
    if (ty.document?.id !== undefined && pack.fields[ty.document.id] === undefined) {
      fail(path, `type '${ty.id}' reads its node id from undeclared field '${ty.document.id}'`);
    }
    if (ty.document?.path !== undefined) {
      const template = ty.document.path;
      if (isAbsolute(template) || template.split("/").includes("..")) {
        fail(path, `type '${ty.id}' document path '${template}' escapes the task folder`);
      }
      const placeholders = [...template.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
      if (!placeholders.length) fail(path, `type '${ty.id}' document path names no {field} placeholder`);
      for (const field of placeholders) {
        if (pack.fields[field] === undefined) {
          fail(path, `type '${ty.id}' document path reads undeclared field '${field}'`);
        } else if (!typeFieldAdmits(ty, field)) {
          fail(path, `type '${ty.id}' document path reads '${field}' outside its declared field set`);
        }
      }
    }
    // TE-0817: status_line makes the frontmatter `status:` line the type's
    // whole persisted lifecycle — markdown form only, and the type must
    // declare the statuses the line can carry
    if (ty.document?.status_line === true) {
      if (ty.document.form === "yaml") {
        fail(path, `type '${ty.id}' status_line is markdown-form only`);
      }
      if (ty.statuses === undefined) {
        fail(path, `type '${ty.id}' status_line needs declared statuses — the line carries the lifecycle`);
      }
    }
    if (
      ty.workspace_collection !== undefined &&
      !/^[A-Za-z_][A-Za-z0-9_]*$/.test(ty.workspace_collection.key)
    ) {
      fail(
        path,
        `type '${ty.id}' workspace collection key '${ty.workspace_collection.key}' is not a plain mapping key`,
      );
    }
    for (const rule of ty.validate ?? []) {
      const need = (
        name:
          | "field"
          | "member"
          | "list"
          | "list_member"
          | "ref_field"
          | "type"
          | "values"
          | "keys"
          | "pattern"
          | "capture_groups"
          | "delimiter",
      ) => {
        if (rule[name] === undefined)
          fail(path, `type '${ty.id}' validation rule '${rule.rule}' needs ${name}`);
      };
      if (rule.field !== undefined && pack.fields[rule.field] === undefined) {
        fail(
          path,
          `type '${ty.id}' validation rule '${rule.rule}' reads undeclared field '${rule.field}'`,
        );
      }
      if (rule.list !== undefined && pack.fields[rule.list] === undefined) {
        fail(
          path,
          `type '${ty.id}' validation rule '${rule.rule}' reads undeclared list field '${rule.list}'`,
        );
      }
      if (rule.ref_field !== undefined && pack.fields[rule.ref_field] === undefined) {
        fail(
          path,
          `type '${ty.id}' validation rule '${rule.rule}' reads undeclared ref field '${rule.ref_field}'`,
        );
      }
      switch (rule.rule) {
        case "unique_member":
        case "member_in":
          need("field");
          need("member");
          if (rule.rule === "member_in") need("values");
          break;
        case "required_member":
        case "forbidden_member":
          need("field");
          need("member");
          if (rule.when === undefined)
            fail(path, `type '${ty.id}' validation rule '${rule.rule}' needs when`);
          break;
        case "field_in":
          need("field");
          need("values");
          break;
        case "field_ref":
          need("field");
          // TE-0657: `types` is the multi-type form — a ref may name a
          // node of any listed type
          if (rule.type === undefined && rule.types === undefined)
            fail(path, `type '${ty.id}' validation rule 'field_ref' needs type or types`);
          break;
        case "unique_field":
          need("field");
          break;
        case "unique_target":
          need("field");
          need("type");
          break;
        case "member_ref":
          need("field");
          need("member");
          need("type");
          break;
        case "field_value_in_members":
          need("field");
          need("list");
          need("list_member");
          break;
        case "object_keys":
          need("field");
          need("keys");
          break;
        case "object_value_forbidden_pattern":
          need("field");
          need("pattern");
          break;
        case "regex_capture_groups":
          need("field");
          need("capture_groups");
          break;
        case "ref_member":
          need("field");
          need("ref_field");
          need("type");
          need("list");
          need("list_member");
          break;
        case "edge_member":
          need("field");
          need("member");
          need("type");
          need("list");
          need("list_member");
          need("delimiter");
          if (rule.machine_message === undefined || rule.app_message === undefined) {
            fail(
              path,
              `type '${ty.id}' validation rule 'edge_member' needs machine_message and app_message`,
            );
          }
          break;
      }
    }
  }

  const turnSets = [pack.turn.human, pack.turn.agent];
  const seen = new Set<string>();
  for (const list of turnSets) {
    for (const s of list) {
      if (!statusSet.has(s)) fail(path, `turn names undeclared status '${s}'`);
      if (seen.has(s)) fail(path, `turn lists status '${s}' twice`);
      seen.add(s);
    }
  }
  for (const s of statusIds) {
    if (!seen.has(s)) fail(path, `status '${s}' is in no turn list — human or agent?`);
  }

  // TE-0305 / K1 (SC-13): a record the kernel stores on the synced side
  // may not be marked local — the store could not keep that promise
  for (const r of pack.records ?? []) {
    if (r.local && (KERNEL_SYNCED_RECORDS as readonly string[]).includes(r.id)) {
      fail(path, `record '${r.id}' is stored on the synced side — it cannot be marked local`);
    }
    // TE-0387 / K4 (SC-21): a storage declaration names its where — a
    // section kind needs the heading, a file kind needs the path template
    if (r.storage) {
      if (r.storage.kind === "section" && !r.storage.section) {
        fail(path, `record '${r.id}' storage kind 'section' needs a section name`);
      }
      if (r.storage.kind === "file" && !r.storage.path) {
        fail(path, `record '${r.id}' storage kind 'file' needs a path template`);
      }
    }
  }

  // TE-0311 / K3: a synced record id takes no local mark on an observed
  // value for the same reason as records — the store could not keep it
  for (const [oname, o] of Object.entries(pack.observed ?? {})) {
    if (o.local && (KERNEL_SYNCED_RECORDS as readonly string[]).includes(oname)) {
      fail(path, `observed '${oname}' is stored on the synced side — it cannot be marked local`);
    }
    checkMaxAgeField(`observed '${oname}'`, o.max_age_field);
  }

  for (const [fname, f] of Object.entries(pack.fields)) {
    if (f.values_ref === "statuses") {
      for (const v of f.values ?? []) {
        if (!statusSet.has(v)) fail(path, `field '${fname}' has value '${v}' outside statuses`);
      }
      if (f.default !== undefined && !statusSet.has(f.default as string)) {
        fail(path, `field '${fname}' default '${f.default}' is not a status`);
      }
    }
    if (f.values_ref === "types") {
      for (const v of f.values ?? []) {
        if (!typeSet.has(v)) fail(path, `field '${fname}' has value '${v}' outside types`);
      }
    }
  }

  // TE-0537 / SV1: every type carries its resolved class — a declared one
  // wins, the flags derive the rest, so /api/pack and the web read one word
  for (const t of pack.types) {
    t.class ??= deriveTypeClass(t);
  }

  validatePackSkills(pack, path);
  return { ...pack, statusIds, terminal, dir: dirname(path) };
}

/**
 * The workspace's pack registry (TE-0298 / C11): the cross-pack check the
 * single-pack pass defers. Every `pack:type` `to` entry must name a pack
 * resolvable in the workspace and a type declared in it — an unknown pack
 * or type is a PackError, as is an `allocates` target that is not
 * reusable in its own pack. `alsoResolve` joins packs the workspace
 * resolves but does not load (TE-0329): a `to`/`show` ref into one still
 * type-checks against its file but stays dormant, and only `packs`
 * members get their own refs validated and land in the returned map.
 */
export function validateRegistry(
  packs: Iterable<Pack>,
  opts?: { alsoResolve?: Iterable<Pack> },
): Map<string, Pack> {
  const registry = new Map<string, Pack>();
  for (const p of packs) {
    if (registry.has(p.name)) {
      throw new PackError(`pack registry: pack '${p.name}' loaded twice`);
    }
    registry.set(p.name, p);
  }
  const resolving = new Map(registry);
  for (const p of opts?.alsoResolve ?? []) {
    if (!resolving.has(p.name)) resolving.set(p.name, p);
  }
  // TE-0526: folder-set accepts resolve across the registry, and one type
  // may be accepted by one set only — across packs as well as within one.
  const folderOwners = new Map<string, string>();
  for (const p of registry.values()) {
    for (const set of p.folder_sets ?? []) {
      for (const entry of set.accepts) {
        const q = parseToType(entry);
        if (q.pack !== undefined) {
          const target = resolving.get(q.pack);
          if (!target) {
            throw new PackError(`pack ${p.name}: folder set '${set.id}' accepts unknown pack '${q.pack}'`);
          }
          if (!typeSpec(target, q.type)) {
            throw new PackError(`pack ${p.name}: folder set '${set.id}' accepts undeclared type '${entry}'`);
          }
        }
        const key = `${q.pack ?? p.name}:${q.type}`;
        const owner = `${p.name}:${set.id}`;
        const prior = folderOwners.get(key);
        if (prior !== undefined && prior !== owner) {
          throw new PackError(
            `pack registry: type '${key}' appears in folder sets '${prior}' and '${owner}' — a type may appear in one set only`,
          );
        }
        folderOwners.set(key, owner);
      }
    }
  }

  for (const p of registry.values()) {
    for (const r of p.relations ?? []) {
      for (const entry of r.to ?? []) {
        const q = parseToType(entry);
        if (q.pack === undefined) continue; // a bare type was checked locally
        const target = resolving.get(q.pack);
        if (!target) {
          throw new PackError(
            `pack ${p.name}: relation '${r.id}' targets unknown pack '${q.pack}'`,
          );
        }
        const spec = typeSpec(target, q.type);
        if (!spec) {
          throw new PackError(
            `pack ${p.name}: relation '${r.id}' targets undeclared type '${entry}'`,
          );
        }
        if (r.allocates && spec.reusable !== true) {
          throw new PackError(
            `pack ${p.name}: relation '${r.id}' allocates non-reusable type '${entry}'`,
          );
        }
        // TE-0327 / K-b: the same keyless-target check as the local pass
        if (r.resolve !== undefined && spec.keys === undefined) {
          throw new PackError(
            `pack ${p.name}: relation '${r.id}' resolves against '${entry}' which declares no keys`,
          );
        }
      }
      // TE-0538 / SV2: a shape value's `pack:type` entry resolves the same
      // way a `to` entry does — the pack must resolve and the type exist
      for (const targets of Object.values(r.shape ?? {})) {
        for (const entry of targets) {
          const q = parseToType(entry);
          if (q.pack === undefined) continue; // a bare type was checked locally
          const target = resolving.get(q.pack);
          if (!target) {
            throw new PackError(
              `pack ${p.name}: relation '${r.id}' shape targets unknown pack '${q.pack}'`,
            );
          }
          if (!typeSpec(target, q.type)) {
            throw new PackError(
              `pack ${p.name}: relation '${r.id}' shape targets undeclared type '${entry}'`,
            );
          }
        }
      }
      // TE-0396 / K-f: a `pack:<id>` exempts resolves like a `to` entry —
      // the named pack must resolve, the named relation must exist there
      // and declare `inherits`; a bare `<id>` was checked locally
      if (r.exempts !== undefined) {
        const q = parseToType(r.exempts);
        if (q.pack !== undefined) {
          const target = resolving.get(q.pack);
          if (!target) {
            throw new PackError(
              `pack ${p.name}: relation '${r.id}' exempts unknown pack '${q.pack}'`,
            );
          }
          const rel = (target.relations ?? []).find((x) => x.id === q.type);
          if (!rel) {
            throw new PackError(
              `pack ${p.name}: relation '${r.id}' exempts '${r.exempts}' — no such relation`,
            );
          }
          if (rel.inherits === undefined) {
            throw new PackError(
              `pack ${p.name}: relation '${r.id}' exempts '${r.exempts}' which declares no inherits`,
            );
          }
        }
      }
      // TE-0397 / K-f: `writes.from_inherits` in the `pack:<id>` form
      // resolves the same way — the pack must resolve and the relation
      // must declare `inherits`; a bare `<id>` was checked locally
      if (r.writes !== undefined) {
        const q = parseToType(r.writes.from_inherits);
        if (q.pack !== undefined) {
          const target = resolving.get(q.pack);
          if (!target) {
            throw new PackError(
              `pack ${p.name}: relation '${r.id}' writes from unknown pack '${q.pack}'`,
            );
          }
          const rel = (target.relations ?? []).find((x) => x.id === q.type);
          if (!rel) {
            throw new PackError(
              `pack ${p.name}: relation '${r.id}' writes from '${r.writes.from_inherits}' — no such relation`,
            );
          }
          if (rel.inherits === undefined) {
            throw new PackError(
              `pack ${p.name}: relation '${r.id}' writes from '${r.writes.from_inherits}' which declares no inherits`,
            );
          }
        }
      }
      // TE-0539 / SV3: `inherits_down` in the `pack:<id>` form resolves
      // the same way — the pack must resolve and the relation must exist
      // there; a bare `<id>` was checked locally
      if (r.inherits_down !== undefined) {
        const q = parseToType(r.inherits_down);
        if (q.pack !== undefined) {
          const target = resolving.get(q.pack);
          if (!target) {
            throw new PackError(
              `pack ${p.name}: relation '${r.id}' inherits_down unknown pack '${q.pack}'`,
            );
          }
          if (!(target.relations ?? []).some((x) => x.id === q.type)) {
            throw new PackError(
              `pack ${p.name}: relation '${r.id}' inherits_down '${r.inherits_down}' — no such relation`,
            );
          }
        }
      }
      // TE-0328 / K-c: each context show entry must resolve — a relation
      // id anywhere in the registry, an instance field of the relation,
      // an observed name, or a pack field (context.ts renders in the
      // same order)
      for (const entry of r.context?.show ?? []) {
        const local =
          p.fields[entry] !== undefined ||
          r.instance_fields?.[entry] !== undefined ||
          p.observed?.[entry] !== undefined ||
          (p.relations ?? []).some((x) => x.id === entry);
        if (local) continue;
        // TE-0657: a dotted entry walks an object field — `de.unit_id`
        // resolves when the base field is declared kind: object
        const dot = entry.indexOf(".");
        if (dot > 0 && p.fields[entry.slice(0, dot)]?.kind === "object") continue;
        const elsewhere = [...resolving.values()].some(
          (q) => q !== p && (q.relations ?? []).some((x) => x.id === entry),
        );
        if (!elsewhere) {
          throw new PackError(
            `pack ${p.name}: relation '${r.id}' context shows '${entry}' — not a field, an instance field, an observed name or a relation id`,
          );
        }
      }
    }
  }

  // TE-0560 / OR1: a reverse id is one facet namespace — item surfaces key
  // `linked_from` on it and view columns address it as `~<id>`/`#~<id>`,
  // so two packs may not claim the same name.
  const reverseOwners = new Map<string, string>();
  for (const p of registry.values()) {
    for (const r of p.relations ?? []) {
      if (r.reverse === undefined) continue;
      const owner = `${p.name}:${r.id}`;
      const prior = reverseOwners.get(r.reverse.id);
      if (prior !== undefined && prior !== owner) {
        throw new PackError(
          `pack registry: reverse '${r.reverse.id}' declared by '${prior}' and '${owner}' — a reverse id may appear once`,
        );
      }
      reverseOwners.set(r.reverse.id, owner);
    }
  }

  // TE-0542 / SV6: views resolve `pack:` types, edges and roots across
  // the registry, and a view id is one global namespace — `/agent/view`
  // and `/api/view` address it without a pack qualifier.
  const viewOwners = new Map<string, string>();
  for (const p of registry.values()) {
    for (const view of p.views ?? []) {
      const owner = `${p.name}:${view.id}`;
      const prior = viewOwners.get(view.id);
      if (prior !== undefined && prior !== owner) {
        throw new PackError(
          `pack registry: view '${view.id}' declared by '${prior}' and '${owner}' — a view id may appear once`,
        );
      }
      viewOwners.set(view.id, owner);
      for (const entry of view.types ?? []) {
        const q = parseToType(entry);
        if (q.pack === undefined) continue;
        const target = resolving.get(q.pack);
        if (!target) {
          throw new PackError(`pack ${p.name}: view '${view.id}' reads unknown pack '${q.pack}'`);
        }
        if (!typeSpec(target, q.type)) {
          throw new PackError(`pack ${p.name}: view '${view.id}' reads undeclared type '${entry}'`);
        }
      }
      if (view.edge !== undefined) {
        const q = parseToType(view.edge);
        if (q.pack !== undefined) {
          const target = resolving.get(q.pack);
          if (!target) {
            throw new PackError(`pack ${p.name}: view '${view.id}' walks unknown pack '${q.pack}'`);
          }
          if (!(target.relations ?? []).some((r) => r.id === q.type)) {
            throw new PackError(`pack ${p.name}: view '${view.id}' walks undeclared relation '${view.edge}'`);
          }
        }
      }
      // TE-0640 / G1: a gantt's deps resolves `pack:` across the registry like edge
      if (view.deps !== undefined) {
        const q = parseToType(view.deps);
        if (q.pack !== undefined) {
          const target = resolving.get(q.pack);
          if (!target) {
            throw new PackError(`pack ${p.name}: view '${view.id}' deps unknown pack '${q.pack}'`);
          }
          if (!(target.relations ?? []).some((r) => r.id === q.type)) {
            throw new PackError(`pack ${p.name}: view '${view.id}' deps undeclared relation '${view.deps}'`);
          }
        }
      }
      if (view.root !== undefined) {
        const q = parseToType(view.root);
        if (q.pack !== undefined) {
          const target = resolving.get(q.pack);
          if (!target) {
            throw new PackError(`pack ${p.name}: view '${view.id}' roots unknown pack '${q.pack}'`);
          }
          if (!typeSpec(target, q.type)) {
            throw new PackError(`pack ${p.name}: view '${view.id}' roots undeclared type '${view.root}'`);
          }
        }
      }
    }
  }
  return registry;
}

/** Type ids marked reusable — shared resource nodes (TE-0273 / B6). */
export function reusableTypes(pack: Pack): Set<string> {
  return new Set(pack.types.filter((t) => t.reusable).map((t) => t.id));
}

/** The relations declared allocating — `{field, capacity}` per relation (TE-0273 / B6). */
export function allocatingRelations(pack: Pack): Array<{ field: string; capacity: string }> {
  return (pack.relations ?? [])
    .filter((r) => r.allocates)
    .map((r) => ({ field: r.field, capacity: r.allocates!.capacity }));
}

/** The relations declared leasing — relation plus its lease spec (TE-0295 / C8). */
export function leaseRelations(
  pack: Pack,
): Array<{ relation: PackRelation; lease: NonNullable<PackRelation["lease"]> }> {
  return (pack.relations ?? [])
    .filter((r) => r.lease !== undefined)
    .map((r) => ({ relation: r, lease: r.lease! }));
}

/** The relations declared cardinality-bounded — source or target end (TE-0296 / C9). */
export function cardinalityRelations(pack: Pack): PackRelation[] {
  return (pack.relations ?? []).filter(
    (r) => r.cardinality !== undefined || r.to_cardinality !== undefined,
  );
}

/** Capacity a reusable node admits — its configured field, default 1 (exclusive). */
export function capacityOf(pack: Pack, meta: object): number {
  const rec = meta as Record<string, unknown>;
  for (const rel of allocatingRelations(pack)) {
    const v = rec[rel.capacity];
    if (typeof v === "number" && Number.isInteger(v) && v > 0) return v;
  }
  return 1;
}

/** TE-0398 / G1: the flag names the pack's date fields drive — names a `when` clause may use */
export function dateFlagNames(pack: Pack): Set<string> {
  return new Set(Object.values(pack.fields).flatMap((f) => Object.keys(f.drives?.flags ?? {})));
}

/** The relations declared access-gated — relation plus its access spec (TE-0297 / C10). */
export function accessRelations(
  pack: Pack,
): Array<{ relation: PackRelation; access: NonNullable<PackRelation["access"]> }> {
  return (pack.relations ?? [])
    .filter((r) => r.access !== undefined)
    .map((r) => ({ relation: r, access: r.access! }));
}

/**
 * Where the pack lives. `TE_PACK_PATH` wins (tests, fixtures); then the
 * source layout (vitest runs from src/) and the built layout (the daemon
 * runs dist/core/pack — the pack file stays in src/packs).
 */
export function packCandidates(name = "teamengage"): string[] {
  const out: string[] = [];
  // TE_PACK_PATH is the module-pack override. It must not make a named
  // lookup for another pack read the wrong file — an ops lookup in a
  // teamengage-overridden test process would otherwise load teamengage.
  const env = process.env.TE_PACK_PATH;
  if (env && (name === modulePackName() || env.endsWith(join(name, "pack.yaml")))) out.push(env);
  for (const dir of toolPackDirs()) out.push(join(dir, name, "pack.yaml"));
  return out;
}

/** The dirs the tool's shipped packs live under — both layouts packCandidates probes. */
function toolPackDirs(): string[] {
  const here = dirname(fileURLToPath(import.meta.url));
  const out = [
    join(here, "..", "..", "packs"), // src/core/pack → src/packs
    join(here, "..", "..", "..", "src", "packs"), // dist/core/pack → src/packs
  ];
  // Bundled entry points collapse import.meta.url away from the source
  // tree. Tests still point TE_PACK_PATH at one shipped pack; its parent
  // parent is the shipped packs dir, so sibling packs resolve too.
  const env = process.env.TE_PACK_PATH;
  if (env && basename(env) === "pack.yaml") out.push(dirname(dirname(env)));
  return [...new Set(out)];
}

export function resolvePackPath(name = "teamengage"): string {
  const candidates = packCandidates(name);
  for (const p of candidates) if (existsSync(p)) return p;
  throw new PackError(`pack '${name}' not found — tried: ${candidates.join(", ")}`);
}

/** mtime+size signature of one file — undefined when it is absent or unreadable. */
function fileSig(path: string): string | undefined {
  try {
    const st = statSync(path);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return undefined;
  }
}

/**
 * The signature a cached pack load keys on (TE-0549): the pack.yaml stat
 * plus every shipped skill's SKILL.md — validatePackSkills reads those
 * too, so a skill edit must reload the pack as well.
 */
function packSig(path: string): string {
  const parts = [fileSig(path) ?? "-"];
  if (basename(path) === "pack.yaml") {
    const skills = join(dirname(path), "skills");
    try {
      const dirs = readdirSync(skills, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
        .sort();
      for (const name of dirs) {
        parts.push(`${name}=${fileSig(join(skills, name, "SKILL.md")) ?? "-"}`);
      }
    } catch {
      /* no skills dir */
    }
  }
  return parts.join(";");
}

/**
 * Parsed+validated packs by resolved path, keyed on the file signature
 * (TE-0549): findings() reloads the workspace packs on every request and
 * an unchanged pack.yaml must not pay the YAML parse again. An edit,
 * add or delete changes the signature; a missing or broken file never
 * caches — the error path stays live.
 */
const packFileCache = new Map<string, { sig: string; pack: Pack }>();

/**
 * Read, parse and validate a pack. `path` defaults to the resolved
 * location — a call naming no pack resolves the module pack (TE-0420):
 * the workspace primary pack, TE_PACK_PATH still the override.
 */
export function loadPack(path?: string, name?: string): Pack {
  const p = path ?? (name === undefined ? resolveModulePackPath() : resolvePackPath(name));
  const sig = packSig(p);
  const hit = packFileCache.get(p);
  if (hit !== undefined && hit.sig === sig) return hit.pack;
  let raw: unknown;
  try {
    raw = YAML.parse(readFileSync(p, "utf8"));
  } catch (e) {
    throw new PackError(`pack ${p}: unreadable — ${(e as Error).message}`);
  }
  const pack = validatePack(raw, p);
  packFileCache.set(p, { sig, pack });
  return pack;
}

/**
 * The workspace's pack list (TE-0324 / K-d): `packs:` in workspace.yaml
 * names every pack the workspace loads — a workspace ships its own pack at
 * `<task-folder>/packs/<name>/pack.yaml` with no code change. No `packs:`
 * line keeps the single-pack default.
 */
export function workspacePackNames(plansDir: string): string[] {
  const wsYaml = join(plansDir, "workspace.yaml");
  if (!existsSync(wsYaml)) return ["teamengage"];
  let raw: unknown;
  try {
    raw = YAML.parse(readFileSync(wsYaml, "utf8"));
  } catch (e) {
    throw new PackError(`workspace.yaml ${wsYaml}: unreadable — ${(e as Error).message}`);
  }
  const packs = (raw as Record<string, unknown> | null)?.packs;
  if (packs === undefined || packs === null) return ["teamengage"];
  if (!Array.isArray(packs) || !packs.length || packs.some((n) => typeof n !== "string" || !n)) {
    throw new PackError(`workspace.yaml ${wsYaml}: packs must be a non-empty list of pack names`);
  }
  return packs as string[];
}

/**
 * The workspace-side dirs a pack name may resolve under, nearest first —
 * the task folder itself (`plans/packs` when the plans dir is the root)
 * and its parent (`root/packs` when the plans dir is `.teamengage`).
 */
function workspacePackDirs(plansDir: string): string[] {
  return [join(plansDir, "packs"), join(dirname(plansDir), "packs")];
}

/**
 * Resolve a workspace pack name to its pack.yaml: the task folder's
 * packs/ dir first (the workspace's own pack), then the tool's src/packs
 * — where TE_PACK_PATH still wins, inside resolvePackPath.
 */
export function resolveWorkspacePackPath(plansDir: string, name: string): string {
  for (const dir of workspacePackDirs(plansDir)) {
    const p = join(dir, name, "pack.yaml");
    if (existsSync(p)) return p;
  }
  return resolvePackPath(name); // throws PackError when nothing matches
}

/**
 * A workspace root's plans dir — `.teamengage/` first, the root itself,
 * then the single child dir holding workspace.yaml. Mirrors findPlansDir
 * in core/config (unimportable here: config.ts loads the model, the
 * model loads this file — a cycle). Unresolvable roots answer undefined,
 * never throw.
 */
function plansDirOf(absRoot: string): string | undefined {
  const def = join(absRoot, ".teamengage");
  if (existsSync(join(def, "workspace.yaml"))) return def;
  if (existsSync(join(absRoot, "workspace.yaml"))) return absRoot;
  try {
    for (const d of readdirSync(absRoot, { withFileTypes: true })) {
      if (d.isDirectory() && existsSync(join(absRoot, d.name, "workspace.yaml"))) {
        return join(absRoot, d.name);
      }
    }
  } catch {
    /* an unreadable root lists no plans dir */
  }
  return undefined;
}

/**
 * The plans dirs of the machine's registered workspaces (TE-0420) —
 * every `root` the registry names, resolved the way resolveWorkspace
 * resolves it. The registry is `<home>/.teamengage/workspaces.yaml`,
 * `home` the TEAMENGAGE_HOME env or the OS home. A missing or unreadable
 * registry lists none; a broken registry raises the loader's own error
 * upstream, so it lists none here too.
 */
function registryPlansDirs(home?: string): string[] {
  const base = home ?? process.env.TEAMENGAGE_HOME ?? homedir();
  const regPath = join(base, ".teamengage", "workspaces.yaml");
  if (!existsSync(regPath)) return [];
  let raw: unknown;
  try {
    raw = YAML.parse(readFileSync(regPath, "utf8"));
  } catch {
    return [];
  }
  const workspaces = (raw as Record<string, unknown> | null)?.workspaces;
  if (!workspaces || typeof workspaces !== "object") return [];
  const out: string[] = [];
  for (const entry of Object.values(workspaces)) {
    // TE-0669: the superglobal workspace's primary pack (ops) must not vote
    // in modulePackName — a machine whose projects agree on brainstorm or
    // focus would otherwise see two primaries and fall back to teamengage.
    // This reader parses the YAML itself (no loadRegistry: a module cycle),
    // so the registry helpers cannot reach it — skip the marker by hand.
    const marked = Object.entries(entry as Record<string, unknown>).some(
      ([key, value]) => key.toLowerCase() === "superglobal" && value === true,
    );
    if (marked) continue;
    const root = (entry as { root?: unknown })?.root;
    if (typeof root !== "string" || !root) continue;
    const expanded = root === "~" || root.startsWith("~/") ? join(base, root.slice(1)) : root;
    const plansDir = plansDirOf(resolve(expanded));
    if (plansDir) out.push(plansDir);
  }
  return out;
}

/**
 * The workspace primary pack the module pack derives from (TE-0420): the
 * first `packs:` name of every registered workspace. One agreed primary
 * binds the kernel to it — a brainstorm-only workspace boots on
 * brainstorm with no TE_PACK_PATH. No registry, no `packs:` line or
 * mixed primaries keep the shipped default.
 */
export function modulePackName(home?: string): string {
  const primaries = new Set<string>();
  for (const plansDir of registryPlansDirs(home)) {
    try {
      primaries.add(workspacePackNames(plansDir)[0]!);
    } catch {
      /* an unreadable workspace.yaml names no primary */
    }
  }
  return primaries.size === 1 ? [...primaries][0]! : "teamengage";
}

/**
 * Where the module pack resolves (TE-0420): TE_PACK_PATH first — the
 * test/fixture override; then the workspace primary pack under each
 * registered workspace's packs/ dirs; then the tool's shipped packs.
 */
export function resolveModulePackPath(home?: string): string {
  const name = modulePackName(home);
  const candidates: string[] = [];
  if (process.env.TE_PACK_PATH) candidates.push(process.env.TE_PACK_PATH);
  for (const plansDir of registryPlansDirs(home)) {
    for (const dir of workspacePackDirs(plansDir)) candidates.push(join(dir, name, "pack.yaml"));
  }
  for (const dir of toolPackDirs()) candidates.push(join(dir, name, "pack.yaml"));
  for (const p of candidates) if (existsSync(p)) return p;
  throw new PackError(`pack '${name}' not found — tried: ${candidates.join(", ")}`);
}

/**
 * Every pack file the workspace could resolve — its own packs/ dirs, the
 * tool's shipped packs and TE_PACK_PATH — so a cross-pack ref into a pack
 * the workspace resolves but does not name stays dormant (TE-0329):
 * validateRegistry type-checks the ref against the file, and only a ref
 * naming a pack that resolves nowhere refuses the load.
 */
function resolvablePackFiles(plansDir: string): string[] {
  const files: string[] = [];
  for (const dir of [...workspacePackDirs(plansDir), ...toolPackDirs()]) {
    let subs: string[];
    try {
      subs = readdirSync(dir);
    } catch {
      continue; // a dir that does not exist or is unreadable lists nothing
    }
    for (const sub of subs) {
      const p = join(dir, sub, "pack.yaml");
      if (existsSync(p)) files.push(p);
    }
  }
  const env = process.env.TE_PACK_PATH;
  if (env && existsSync(env)) files.push(env);
  return files;
}

/**
 * Stat signature of everything loadWorkspacePacks reads (TE-0549): the
 * workspace.yaml `packs:` list plus every pack.yaml the workspace's and
 * the tool's pack dirs could resolve — a file edit, add or delete
 * changes it, and TE_PACK_PATH still counts.
 */
function workspacePacksSignature(plansDir: string): string {
  const parts = [`ws=${fileSig(join(plansDir, "workspace.yaml")) ?? "-"}`];
  for (const dir of [...workspacePackDirs(plansDir), ...toolPackDirs()]) {
    let subs: string[];
    try {
      subs = readdirSync(dir);
    } catch {
      continue; // a dir that does not exist or is unreadable lists nothing
    }
    for (const sub of subs.sort()) {
      const p = join(dir, sub, "pack.yaml");
      parts.push(`${p}=${fileSig(p) ?? "-"}`);
    }
  }
  const env = process.env.TE_PACK_PATH;
  if (env !== undefined) parts.push(`env=${fileSig(env) ?? "-"}`);
  return parts.join("|");
}

interface WorkspacePacksResult {
  primary: string;
  packs: Map<string, Pack>;
}

/** Workspace registries by plans dir — findings() re-asks on every request (TE-0549). */
const workspacePacksCache = new Map<string, { sig: string; value: WorkspacePacksResult }>();

/**
 * Load the workspace's pack registry (TE-0324 / K-d): every pack
 * workspace.yaml names, each resolved workspace-dir-then-tool, and
 * `validateRegistry` runs once over the whole set — a bad pack or a
 * dangling `pack:type` ref refuses the load at start. `primary` is the
 * workspace's own pack — the first name in the list.
 *
 * The result is cached on the file signature (TE-0549): an unchanged
 * workspace returns the same registry object without re-reading or
 * re-parsing a single YAML file. Callers must not mutate it.
 */
export function loadWorkspacePacks(plansDir: string): WorkspacePacksResult {
  const sig = workspacePacksSignature(plansDir);
  const hit = workspacePacksCache.get(plansDir);
  if (hit !== undefined && hit.sig === sig) return hit.value;
  const value = loadWorkspacePacksFresh(plansDir);
  workspacePacksCache.set(plansDir, { sig, value });
  return value;
}

function loadWorkspacePacksFresh(plansDir: string): WorkspacePacksResult {
  const names = workspacePackNames(plansDir);
  // TE-0329: the [teamengage] default names no registry — the workspace's
  // own pack file (or the tool's shipped one) loads locally validated
  // only, so a shipped relation aiming at packs the workspace never
  // declared stays dormant instead of refusing the load. The same skip
  // Index.load keeps for the common case.
  if (names.length === 1 && names[0] === "teamengage") {
    const pack = loadPack(resolveWorkspacePackPath(plansDir, names[0]), names[0]);
    return { primary: names[0], packs: new Map([[pack.name, pack]]) };
  }
  const loaded = names.map((name) => loadPack(resolveWorkspacePackPath(plansDir, name), name));
  // TE-0329: packs the workspace resolves but does not name join the
  // resolution set — a shipped `to`/`show` ref into one stays dormant
  // instead of refusing the load (packs: [teamengage, ops] carried that
  // regression), and still type-checks against the pack file.
  const named = new Set(loaded.map((p) => p.name));
  const dormant: Pack[] = [];
  for (const file of resolvablePackFiles(plansDir)) {
    try {
      const p = loadPack(file);
      if (!named.has(p.name) && !dormant.some((d) => d.name === p.name)) dormant.push(p);
    } catch {
      // an unparseable file cannot vouch for a dormant ref — its refs fail as unknown
    }
  }
  return { primary: names[0], packs: validateRegistry(loaded, { alsoResolve: dormant }) };
}

/**
 * The task folder a pack type's `files:` glob resolves against (TE-0325 /
 * K-e): the workspace root — the plans dir walked up by the `plans:` path
 * depth workspace.yaml records (`.teamengage` → the parent dir, `.` → the
 * plans dir is the root). When workspace.yaml is missing or unreadable
 * (the PackError workspacePackNames raises, or none at all) the
 * `.teamengage` name convention is the fallback.
 */
export function taskFolderOf(plansDir: string): string {
  let rel: string | undefined;
  try {
    const wsYaml = join(plansDir, "workspace.yaml");
    if (existsSync(wsYaml)) {
      const raw = YAML.parse(readFileSync(wsYaml, "utf8")) as Record<string, unknown> | null;
      if (typeof raw?.plans === "string" && raw.plans) rel = raw.plans;
    }
  } catch {
    /* an unreadable workspace.yaml is workspacePackNames' error, not ours */
  }
  if (rel === undefined) rel = basename(plansDir) === ".teamengage" ? ".teamengage" : ".";
  let root = plansDir;
  for (const seg of rel.split("/")) if (seg !== "" && seg !== ".") root = dirname(root);
  return root;
}

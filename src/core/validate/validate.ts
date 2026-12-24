import { isStale } from "../model/claim.js";
import { PACK, TIERS } from "../model/item.js";
import { relationRefs, shapeAllowed, keyValues, soleRelation } from "../model/refs.js";
import { parseItemRef, parseTargetRef } from "../address/refs.js";
import { appLinkEntries, parseAppLinkPin, parseAppRef } from "../address/app-ref.js";
import { targetsOverlap, type Roots } from "../claims/claims.js";
import { depSatisfied, type Index, type IndexedItem } from "../index/index.js";
import { readdirSync, readFileSync, existsSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { CONTEXT_MAX_LINES } from "../files/repo-context.js";
import { recordOfDecision, stripTrailer } from "../files/records.js";
import {
  LESSON_KINDS,
  LESSON_ROLES,
  LESSON_SCOPE_AXES,
  lessonTextOf,
  parseLessonMemory,
  parseLessonSelector,
} from "../files/lessons.js";
import { missingGitattributesLines } from "../files/gitattributes.js";
import { globToRegExp, sectionBody } from "../files/source.js";
import {
  KERNEL_PHASES,
  parseToType,
  phaseOf,
  taskFolderOf,
  typeFieldSpec,
  typeSpec,
  type Pack,
} from "../pack/index.js";
import { teHome, loadMachineConfig, loadWorkspaceConfig, sameWorkspaceName } from "../config/config.js";
import { appOwnerOf, foreignOnlyTouchesText, ownershipOfResolution } from "../ops/apps.js";
import { KitConfig, workspacePrivacy } from "../model/workspace.js";
import { workspaceSkillEntries } from "../skills/workspace.js";
import { normalizeDomain } from "../domains/domains.js";
import { APPS_PACK, fileReferencesOf } from "../pack/load.js";
import { agentModel } from "../metrics/metrics.js";
import { agentName as commandAgentName, commandModel } from "../dispatch/selector.js";
import { agentsMdStatus, agentsMdText } from "../files/template.js";
import { validationRuleFindings } from "./rules.js";
import {
  acceptingFolderSet,
  folderCycle,
  folderNameKey,
  folderSetKey,
  type FolderNode,
} from "../index/folders.js";
import { folderRefsInText } from "../files/folder-refs.js";
import { workspaceSkillNames } from "../index/context.js";

/** Plan-graph health check (DESIGN CR-0009). Feeds the human inbox + `te validate`. */

/**
 * The pack is the vocabulary (TE-0270 / B3): "started" means every
 * non-terminal status on a phase past the two pre-work phases (draft,
 * ready) in the kernel lifecycle — in_progress and in_review phases today,
 * with hold/waiting riding them as flags. "Finished" is the terminal set.
 * PACK is the model's single load — a fresh `loadPack()` here would pay a
 * second YAML parse on every process start.
 */
/** TE-0888: the Touches field the app-touch resolve relation declares —
 *  derived from the kernel pack, the same seam daemon/pack.ts uses, so the
 *  validator never names the pack literal. */
const TOUCHES_RESOLVE_FIELD = soleRelation(
  PACK,
  "app-touch",
  (r) => typeof r.resolve === "object" && r.resolve.extract !== undefined,
).field;

const PRE_WORK_PHASES: readonly string[] = KERNEL_PHASES.slice(0, 2);
const CLOSED_PHASE = KERNEL_PHASES[KERNEL_PHASES.length - 1];
/** TE-0346: the phase where the holder must work — the same phase test autoReleaseDue sweeps on. */
const WORK_PHASE = KERNEL_PHASES[2];
/** the phase where the item waits on the human's verdict */
const REVIEW_PHASE = KERNEL_PHASES[3];
const STARTED_STATUSES = new Set(
  PACK.statuses
    .filter((s) => !PACK.terminal.has(s.id) && !PRE_WORK_PHASES.includes(s.phase))
    .map((s) => s.id),
);
/** "finished well" — terminal statuses outside the closed phase (done today; dropped keeps the closed phase). */
const DONE_STATUSES = new Set(
  PACK.statuses.filter((s) => s.terminal === true && s.phase !== CLOSED_PHASE).map((s) => s.id),
);

/** Compact wait age for the review_waiting finding: `5m` / `3h` / `12d`. */
function waitAge(ts: string, now: number): string {
  const s = Math.max(0, (now - Date.parse(ts)) / 1000);
  if (s < 3600) return `${(s / 60) | 0}m`;
  if (s < 86400) return `${(s / 3600) | 0}h`;
  return `${(s / 86400) | 0}d`;
}

export type Severity = "error" | "warning" | "info";

export type FindingKind =
  | "dangling_ref"
  // TE-0703: a depends_on ref carrying a workspace part — a dependency may
  // only name an item of this workspace; relates/parent cross-workspace
  // refs stay reference only
  | "cross_workspace_dep"
  // TE-0704: a mirror item's `ws:ID` source reached a terminal status in
  // its workspace — the local stand-in may go
  | "mirror_source_done"
  | "cycle"
  | "done_with_open_deps"
  | "started_on_open_dep"
  | "duplicate_id"
  | "twin_items"
  | "invalid_frontmatter"
  | "conflict_markers"
  | "claim_on_missing"
  | "claim_on_done"
  | "overlapping_claims"
  | "stale_claim"
  | "review_waiting"
  | "dead_claim"
  | "unsynced_claim"
  | "bad_target"
  // ops-pack document findings (TE-0395): neutral names — the ops types'
  // spellings are pack data, these kinds are kernel vocabulary
  | "ops_playbook"
  | "ops_machine"
  // TE-0670: a project machine overlay that has no superglobal base, or
  // holds a field only the superglobal side may set
  | "ops_machine_overlay"
  | "ops_env"
  | "ops_unit"
  | "check"
  | "ops_probe"
  | "cardinality"
  | "shape_break"
  | "type_field"
  | "required_field"
  // TE-0847: a profile-required document heading is absent or blank
  | "missing_section"
  | "date_value"
  | "unresolved_ref"
  // TE-0762: a cross-cutting Touches mark with no reason
  | "cross_cutting"
  // TE-0767: a stored domain that is neither a domain of one of the
  // item's Apps nor a cross_cutting domain — the union rule only adds,
  // so hand-added drift is report-only here
  | "app_domain"
  // TE-0797: a workspace.yaml policy key that names no App, alias,
  // group or domain — dead config
  | "policy_key"
  // TE-0875: a workspace.yaml private value that is not a boolean —
  // the workspace fails closed to foreign App reads until it is fixed
  | "workspace_private"
  | "context_file"
  | "review_models"
  | "agent_models"
  | "web_bundle"
  | "gitattributes"
  | "simple_missing"
  // memory hygiene (TE-0406): a lesson no submit confirmed in
  // lessons_stale_after, and two live decisions marked conflicts_with
  | "stale_lesson"
  | "conflicting_decisions"
  // lesson memory (TE-0583): a kind or audience role outside the vocabulary
  | "lesson_memory"
  // lesson use (TE-0429): a lesson no brief showed inside
  // lesson_unused_after — info, the fix is drop or app-bind
  | "unused_lesson"
  // memory review (TE-0587 / MM5): a preference or fact past
  // memory_review_after — still delivered, marked (unconfirmed), the
  // human confirms or drops it
  | "memory_review"
  // overlay mode (item-file tracking)
  | "untracked_task_file"
  | "missing_source"
  | "duplicate_tag"
  | "unknown_tag"
  // an item's record title differs from its task file's `# ` title
  | "title_mismatch"
  | "agents_md"
  // TE-0746: a <task folder>/skills/<name>/ folder that cannot install or
  // serve — no SKILL.md, or no name+description frontmatter
  | "workspace_skill"
  // virtual folders (TE-0526): report-only filing/tree findings — never a load refusal
  | "bad_filing"
  | "missing_folder"
  | "folder_tree"
  // TE-0849: a declared file_ref value that is missing, outside its root,
  // undecided or whose repo has no local checkout
  | "file_reference"
  // TE-0860: an App link declaration that is not a {name, target} object,
  // misses or blanks a member, names its target with a malformed
  // <workspace>:<app> reference, or repeats a name case-insensitively
  // TE-0865: or carries a malformed pin — anything but {version, sha256}
  | "app_link"
  // TEO-0028: a Contributor Kit public mark with the wrong shape, or a
  // public App card that names no repository URL at all
  | "app_public"
  // TEO-0028: a kit.yaml key whose value has the wrong shape
  | "kit_config"
  // TE-0868: a workspace.yaml `links:` entry whose root does not resolve —
  // the same unavailable-source finding the App-link health pass reports
  | "workspace_link"
  // TE-0888: an App id active in two registered workspaces with no owner
  // on any copy, an owner that is not a registered workspace, or an open
  // item whose Touches resolve only to foreign Apps
  | "app_owner"
  // TE-0656 / D-0044: a container's stored status sits on a different
  // phase than its derived display status
  | "status_mismatch"
  // TE-0755: a chokidar watcher hit a path it cannot read (ELOOP symlink
  // loop, EACCES, …) — the daemon kept running and skipped that path
  | "watcher_error";

export interface Finding {
  severity: Severity;
  kind: FindingKind;
  item?: string;
  path?: string;
  /** who must act on it — default the human's findings stay unnamed */
  owner?: "human" | "agent";
  /** the one-line remedy, when a finding knows it */
  fix?: string;
  /** the record ref a finding names (`#domain:n`), when it has one — the inbox's action buttons read it */
  ref?: string;
  message: string;
}

export interface ValidateOpts {
  now?: number;
  staleAfterMs?: number;
  /** resource name → root, for absolute-path overlap checks */
  roots?: Roots;
  /** GL-0355: repos/ dir holding <repo>.context.md files (≤80 lines each) */
  contextDir?: string;
  /** GL-0361: workspace review_models — warns on an unset deep/quick */
  reviewModels?: { deep?: string; quick?: string; deep_from_tier?: string };
  /** TE-0655: workspace agent_models (model → agent-name globs) plus the
   *  models live sessions declare — an entry whose model differs from what
   *  matching sessions (or, when none declares one, the matching run.*
   *  command's --model in machine.yaml) names is reported; silent when
   *  neither side names a model. */
  agentModels?: {
    map?: Record<string, string[]>;
    sessions?: { agent: string; model?: string }[];
  };
  /** GL-0368: web/ dir holding app.js, teamengage.css and dist/app.js.
   *  Defaults to the tool's own web/ dir; null disables the check. */
  webDir?: string | null;
  /** SC-11: the plans git repo root — its .gitattributes is checked for the
   *  required merge=union lines. Absent/null skips the check. */
  plansRepoRoot?: string | null;
  /** TE-0354: the text `te agents-md` prints now — agentsMdText(daemon base).
   *  Absent, it is read from <daemonHome>/.teamengage/daemon.json; if that
   *  read fails the marker check decides. */
  agentsMdExpected?: string;
  /** TE-0354: the machine home daemon.json lives under — tests pass a temp
   *  dir so the read stays hermetic. */
  daemonHome?: string;
  /** TE-0406: live lesson records (ref = `#domain:n`, at = confirm ms) —
   *  each one older than lessonsStaleAfterMs reports stale_lesson.
   *  TE-0587: `kind` marks preference/fact memories — they answer to
   *  memoryReviewAfterMs instead of the lesson staleness rule */
  lessons?: { ref: string; at: number; text: string; path?: string; kind?: string }[];
  /** TE-0406: workspace lessons_stale_after as ms — absent disables the check */
  lessonsStaleAfterMs?: number;
  /** TE-0587 / MM5: workspace memory_review_after as ms — absent or 0
   *  disables the memory_review finding and the (unconfirmed) mark */
  memoryReviewAfterMs?: number;
  /** TE-0429: use per lesson ref — `at` is the last shown ms; a ref with
   *  no entry was never shown. A lesson whose last show (or, never shown,
   *  its confirm date) is older than lessonUnusedAfterMs reports
   *  unused_lesson as info */
  lessonUse?: Map<string, { shown: number; at?: number }>;
  /** TE-0429: workspace lesson_unused_after as ms — absent defaults to
   *  60d, 0 disables the check */
  lessonUnusedAfterMs?: number;
  /** TE-0605 / RL1: workspace repo names (resolveRepoDirs keys) — a lesson
   *  selector's repos glob, or a paths entry's `repo:` qualifier, that
   *  matches none reports a finding. Absent skips the repo checks. */
  repoNames?: string[];
  /** TE-0612 / RL6: every name the workspace's Apps answer to — node ids
   *  and aliases. A lesson selector's apps entry matching none reports a
   *  finding. Absent skips the apps check. */
  appNames?: string[];
  /** TE-0608 / RL4: the workspace `rule_checks` names — a selector's
   *  `check:<name>` naming none reports a finding. Absent skips the
   *  check-name check. */
  ruleCheckNames?: string[];
  /** TE-0704: a mirror item's `ws:ID` source — its status read across the
   *  registered workspaces (the daemon resolves registered roots first,
   *  the declared links second). Absent skips the mirror_source_done
   *  finding. */
  mirrorSourceStatus?: (ref: string) => string | undefined;
  /** TE-0849: repo name → local checkout dir for declared file_ref
   *  references (resolveRepoDir bound by the caller). Absent, repo-rooted
   *  references report `unavailable` — never a false `missing`. */
  fileRepoDir?: (name: string) => string | undefined;
  /** TE-0888: the validating workspace's own name — the own/foreign
   *  split of an open item's Touches needs it. Absent skips the
   *  open-item ownership check. */
  workspaceName?: string;
  /** TE-0888: every registered workspace name, the validating one
   *  included — an App owner naming none (in any letter case) reports
   *  app_owner. Absent skips the owner-registration check. */
  registeredWorkspaces?: string[];
  /** TE-0888: the copies of an App id the other registered workspaces
   *  hold — the id matches in any letter case. Absent skips the
   *  shared-App check. */
  foreignAppCopies?: (appId: string) => { workspace: string; owner?: string }[];
}

/** The text `te agents-md` prints for this machine's daemon — null while no
 *  daemon has ever run here (no daemon.json, or no port in it). */
function daemonAgentsMdText(daemonHome?: string): string | undefined {
  try {
    const info = JSON.parse(readFileSync(join(teHome(daemonHome), "daemon.json"), "utf8")) as {
      port?: number;
    };
    return info?.port ? agentsMdText(`http://127.0.0.1:${info.port}`) : undefined;
  } catch {
    return undefined;
  }
}

/** The tool's own web/ dir — src/core/validate → repo root → web (same in dist/). */
export function defaultWebDir(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "web");
}

/** GL-0368/DE-0163: true when any web source file (web/*.js, web/*.css —
 *  app.js imports markdown.js, dialogs.js and teamengage.css) is newer
 *  than dist/app.js, or sources exist and the bundle is missing. */
export function webBundleStale(webDir: string): boolean {
  try {
    const distApp = join(webDir, "dist", "app.js");
    const distM = existsSync(distApp) ? statSync(distApp).mtimeMs : 0;
    let newest = 0;
    for (const name of readdirSync(webDir)) {
      if (!name.endsWith(".js") && !name.endsWith(".css")) continue;
      const p = join(webDir, name);
      if (!statSync(p).isFile()) continue;
      newest = Math.max(newest, statSync(p).mtimeMs);
    }
    return newest > 0 && newest > distM;
  } catch {
    return false;
  }
}

/**
 * Cardinality violations in the loaded graph (TE-0296 / C9): a write the
 * kernel refuses locally can still arrive through a plans merge — the
 * graph reports it, never rewrites it. Source end: a relation field
 * holding more than `cardinality.max` is an error; holding less than
 * `min` warns once the node is out of the draft phase (a draft may still
 * carry an empty required field). Target end: more than
 * `to_cardinality.max` edges landing on one node is an error naming the
 * target and its holders.
 */
export function cardinalityFindings(pack: Pack, index: Index): Finding[] {
  const out: Finding[] = [];
  const draftPhase = KERNEL_PHASES[0];
  for (const it of index.items.values()) {
    for (const rel of pack.relations ?? []) {
      const spec = rel.cardinality;
      if (!spec) continue;
      const n = relationRefs(it.meta, rel).length;
      if (spec.max !== undefined && n > spec.max) {
        out.push({
          severity: "error",
          kind: "cardinality",
          item: it.meta.id,
          path: it.path,
          message: `${it.meta.id} field '${rel.field}' holds ${n} refs — '${rel.id}' cardinality max is ${spec.max}`,
        });
      } else if (
        spec.min !== undefined &&
        n < spec.min &&
        phaseOf(pack, it.meta.status) !== draftPhase
      ) {
        out.push({
          severity: "warning",
          kind: "cardinality",
          item: it.meta.id,
          path: it.path,
          message: `${it.meta.id} field '${rel.field}' holds ${n} refs — '${rel.id}' cardinality min is ${spec.min}`,
        });
      }
    }
  }
  for (const rel of pack.relations ?? []) {
    const tmax = rel.to_cardinality?.max;
    if (tmax === undefined) continue;
    // the edges landing on each node — only local refs land here; a
    // cross-workspace ref is that workspace's finding
    const inbound = new Map<string, string[]>();
    for (const it of index.items.values()) {
      for (const ref of relationRefs(it.meta, rel)) {
        let p;
        try {
          p = parseItemRef(ref);
        } catch {
          continue; // bad ref → dangling_ref finding, not an edge
        }
        if (p.workspace) continue;
        const l = inbound.get(p.id) ?? [];
        l.push(it.meta.id);
        inbound.set(p.id, l);
      }
    }
    for (const [target, holders] of inbound) {
      if (holders.length > tmax) {
        out.push({
          severity: "error",
          kind: "cardinality",
          item: target,
          message: `'${rel.id}' allows ${tmax} edge(s) on one target — ${holders.length} land on ${target} (${holders.join(", ")})`,
        });
      }
    }
  }
  return out;
}

/**
 * Tree-shape violations in the loaded graph (TE-0538 / SV2): a relation's
 * `shape` map binds each listed source type to its allowed target types —
 * a stored edge that breaks it is a finding, never a rewrite. A source
 * type the map does not name keeps the relation's `to` rule and reports
 * nothing here; a relation without `shape` behaves exactly as before.
 * Only local refs judge — a cross-workspace edge is that workspace's
 * finding.
 */
export function shapeFindings(index: Index): Finding[] {
  const out: Finding[] = [];
  for (const it of index.items.values()) {
    const pack = index.packOf(it);
    if (!pack) continue;
    for (const rel of pack.relations ?? []) {
      if (rel.shape === undefined) continue;
      const allowed = rel.shape[it.meta.type];
      if (allowed === undefined) continue;
      for (const ref of relationRefs(it.meta, rel)) {
        let p;
        try {
          p = parseItemRef(ref);
        } catch {
          continue; // bad ref → dangling_ref finding, not a shape break
        }
        if (p.workspace) continue;
        const node = index.items.get(p.id);
        if (!node) continue; // missing target → dangling_ref finding
        if (
          shapeAllowed(rel, pack.name, it.meta.type, {
            pack: node.pack ?? index.pack,
            type: node.meta.type,
          }) === false
        ) {
          out.push({
            severity: "error",
            kind: "shape_break",
            item: it.meta.id,
            path: it.path,
            message: `${it.meta.id} field '${rel.field}' edge '${ref}' names a '${node.meta.type}' — '${it.meta.type}' allows only ${allowed.join(", ")} ('${rel.id}' shape)`,
          });
        }
      }
    }
  }
  return out;
}

/**
 * TEO-0028: the Contributor Kit marks on one App card. These are field
 * checks, so they ride typeFieldFindings — the daemon's incremental scan
 * recomputes that same section when a document changes.
 */
function appPublicFieldFindings(it: IndexedItem, admitted: ReadonlySet<string> | undefined): Finding[] {
  if (admitted !== undefined && !admitted.has("public")) return [];
  const out: Finding[] = [];
  const stored = it.meta as unknown as Record<string, unknown>;
  const publicValue = stored.public;
  if (publicValue !== undefined && typeof publicValue !== "boolean") {
    out.push({
      severity: "error",
      kind: "app_public",
      item: it.meta.id,
      path: it.path,
      fix: "use public: true or public: false",
      message: `${it.meta.id} public: ${JSON.stringify(publicValue)} is not a boolean — use true or false`,
    });
  }
  const publicRepo = stored.public_repo;
  if (publicRepo !== undefined && typeof publicRepo !== "string") {
    out.push({
      severity: "error",
      kind: "app_public",
      item: it.meta.id,
      path: it.path,
      fix: "use public_repo: <public git url>",
      message: `${it.meta.id} public_repo is not a string — use the public git URL`,
    });
  }
  if (publicValue === true) {
    const hasPublicRepo = typeof publicRepo === "string" && publicRepo.trim() !== "";
    const repo = stored.repo;
    const hasRepo = typeof repo === "string" && repo.trim() !== "";
    if (!hasPublicRepo && !hasRepo) {
      out.push({
        severity: "warning",
        kind: "app_public",
        item: it.meta.id,
        path: it.path,
        fix: "add public_repo: <public git url>, or repo: <repository url>",
        message: `${it.meta.id} is public but names no public_repo and no repo — the kit cannot publish a source URL`,
      });
    }
  }
  return out;
}

/**
 * Per-type field sets in the loaded graph (TE-0308 / K2): a type's
 * declared `fields` bounds what a node of it may carry — a stored field
 * outside the set is a finding, and so is a declared `required` field
 * the node lacks. Each node answers against its own pack (TE-0325 /
 * K-e: a document node's fields come from the pack its `files:` type
 * lives in). A field holding only its pack default does not count
 * as carried — an empty depends_on on an idea is the parser's fill, not
 * stored data — and an undeclared (passthrough) key counts against the
 * set too, so a mistyped field name surfaces. Report-only: nothing is
 * refused, nothing is rewritten — the stored file keeps every key.
 */
export function typeFieldFindings(index: Index, ids?: ReadonlySet<string>): Finding[] {
  const out: Finding[] = [];
  for (const it of index.items.values()) {
    if (ids && !ids.has(it.meta.id)) continue;
    const pack = index.packOf(it);
    if (!pack) continue;
    const { fields: set, required } = typeFieldSpec(pack, it.meta.type);
    const stored = it.meta as unknown as Record<string, unknown>;
    for (const fn of required) {
      if (stored[fn] === undefined) {
        out.push({
          severity: "warning",
          kind: "required_field",
          item: it.meta.id,
          path: it.path,
          message: `${it.meta.id} misses '${fn}' — type '${it.meta.type}' requires it`,
        });
      }
    }
    if (pack.name === APPS_PACK && it.meta.type === "app") {
      out.push(...appPublicFieldFindings(it, set));
    }
    if (!set) continue;
    // a glob-loaded document node is checked against the fields its file
    // stores (TE-0325 / K-e) — the kernel-filled plumbing (`type`, a
    // derived `id`, the empty list fields) never counts against the set
    const keys = it.stored_fields ?? Object.keys(stored);
    for (const fn of keys) {
      const v = stored[fn];
      if (v === undefined) continue;
      const spec = pack.fields[fn];
      if (spec?.default !== undefined && JSON.stringify(v) === JSON.stringify(spec.default))
        continue;
      if (!set.has(fn)) {
        out.push({
          severity: "warning",
          kind: "type_field",
          item: it.meta.id,
          path: it.path,
          message: `${it.meta.id} carries '${fn}' — outside type '${it.meta.type}' field set`,
        });
      }
    }
  }
  return out;
}

/**
 * TE-0398 / G1: a `kind: date` field (or the `drives.member` date on an
 * array-of-object field) holding a value that does not parse is a
 * warning — the item loads, the date simply drives no flag. Report-only;
 * the stored value is never rewritten and nothing is refused.
 */
export function dateFieldFindings(index: Index, ids?: ReadonlySet<string>): Finding[] {
  const out: Finding[] = [];
  const bad = (it: { meta: { id: string }; path: string }, field: string, v: unknown) =>
    out.push({
      severity: "warning",
      kind: "date_value",
      item: it.meta.id,
      path: it.path,
      message: `${it.meta.id} '${field}' value '${String(v)}' is not a parseable date`,
    });
  // the date-bearing fields, once per pack — a pack with none costs a
  // map lookup per item
  const dateFields = new Map<Pack, [string, NonNullable<Pack["fields"][string]>][]>();
  const fieldsOf = (pack: Pack) => {
    let list = dateFields.get(pack);
    if (!list) {
      list = Object.entries(pack.fields).filter(
        ([, s]) =>
          s.kind === "date" ||
          (s.kind === "array" && s.items === "object" && s.drives !== undefined),
      );
      dateFields.set(pack, list);
    }
    return list;
  };
  for (const it of index.items.values()) {
    if (ids && !ids.has(it.meta.id)) continue;
    const pack = index.packOf(it);
    if (!pack) continue;
    const stored = it.meta as unknown as Record<string, unknown>;
    for (const [fn, spec] of fieldsOf(pack)) {
      if (spec.kind === "date") {
        const v = stored[fn];
        if (v === undefined) continue;
        if (v instanceof Date) continue;
        if (typeof v !== "string" && typeof v !== "number") {
          bad(it, fn, v);
        } else if (typeof v === "string" && Number.isNaN(Date.parse(v))) {
          bad(it, fn, v);
        }
      } else if (spec.kind === "array" && spec.items === "object" && spec.drives !== undefined) {
        const list = stored[fn];
        if (!Array.isArray(list)) continue;
        for (const entry of list) {
          if (typeof entry !== "object" || entry === null) continue;
          const v = (entry as Record<string, unknown>)[spec.drives.member!];
          if (v === undefined) continue;
          if (v instanceof Date) continue;
          if (typeof v !== "string" && typeof v !== "number") {
            bad(it, `${fn}.${spec.drives.member}`, v);
          } else if (typeof v === "string" && Number.isNaN(Date.parse(v))) {
            bad(it, `${fn}.${spec.drives.member}`, v);
          }
        }
      }
    }
  }
  return out;
}

function unresolvedResolveFix(
  index: Index,
  sourcePack: Pack | undefined,
  rel: string,
  key: string,
): string | undefined {
  if (!sourcePack) return undefined;
  const spec = (sourcePack.relations ?? []).find((r) => r.id === rel);
  const rs = typeof spec?.resolve === "object" ? spec.resolve : undefined;
  if (!spec || rs?.member === undefined) return undefined;
  for (const entry of spec.to ?? []) {
    const q = parseToType(entry);
    const targetPack =
      q.pack === undefined
        ? sourcePack
        : index.packOf({
            pack: q.pack,
            meta: { type: q.type } as IndexedItem["meta"],
          } as IndexedItem);
    const keys = targetPack ? typeSpec(targetPack, q.type)?.keys : undefined;
    if (keys?.includes("aliases")) return `add '${key}' to the aliases of the right ${q.type} node`;
  }
  return undefined;
}

/**
 * Key-resolved refs in the loaded graph (TE-0327 / K-b): the index
 * resolved every string a `resolve` relation field carries against the
 * target types' declared `keys`. A string naming no node is a warning;
 * naming several is an error — the same ambiguity rule `duplicate_id`
 * carries, since two nodes answer to one name. Report-only: the stored
 * string is never rewritten, nothing is refused.
 */
export function resolveFindings(index: Index): Finding[] {
  const out: Finding[] = [];
  for (const it of index.items.values()) {
    const sourcePack = index.packOf(it);
    for (const [rel, entries] of Object.entries(it.resolved ?? {})) {
      for (const e of entries) {
        if (e.nodes.length === 0) {
          const fix = unresolvedResolveFix(index, sourcePack, rel, e.key);
          out.push({
            severity: "warning",
            kind: "unresolved_ref",
            item: it.meta.id,
            path: it.path,
            fix,
            message: `${it.meta.id} '${rel}' string '${e.key}' resolves to no node${fix ? ` — ${fix}` : ""}`,
          });
        } else if (e.nodes.length > 1) {
          out.push({
            severity: "error",
            kind: "unresolved_ref",
            item: it.meta.id,
            path: it.path,
            message: `${it.meta.id} '${rel}' string '${e.key}' resolves to ${e.nodes.length} nodes (${e.nodes.join(", ")})`,
          });
        }
      }
    }
  }
  return out;
}

/**
 * TE-0762: the cross-cutting mark on the Touches line always carries a
 * reason — 'cross-cutting — <reason>'. A bare mark (no separator text)
 * is a finding; the K-b resolver already skips the mark, so this is the
 * only place a malformed one surfaces.
 */
export function crossCuttingFindings(index: Index): Finding[] {
  const out: Finding[] = [];
  for (const it of index.items.values()) {
    if (it.cross_cutting !== undefined && it.cross_cutting.reason === undefined) {
      out.push({
        severity: "error",
        kind: "cross_cutting",
        item: it.meta.id,
        path: it.path,
        message: `${it.meta.id} cross-cutting mark has no reason — write '**Touches:** cross-cutting — <reason>'`,
      });
    }
  }
  return out;
}

/**
 * TE-0767: an item takes its domains from its Apps — the write rules
 * union every resolved App's domains into the stored set, and a domain
 * added by hand must be cross_cutting. A stored domain that is neither
 * warns here: report-only, the union rule never removes. App documents
 * own the vocabulary and source documents pick their own domains, so
 * both are skipped. Dormant without the apps pack (no pack declares it,
 * so resolved_apps stays empty everywhere) and when workspace.yaml
 * cannot be read — the cross_cutting flags live there, and guessing
 * them would warn on every hand domain. TE-0811: also dormant while no
 * domain is flagged cross_cutting (the workspace has not adopted the rule),
 * and silent on finished or archived items — nobody acts on those.
 */
export function appDomainFindings(index: Index): Finding[] {
  if (!index.loadedPacks().some((p) => p.name === APPS_PACK)) return [];
  let defs: Record<string, { cross_cutting?: boolean } | null>;
  try {
    defs = loadWorkspaceConfig(index.plansDir).domains;
  } catch {
    return [];
  }
  const crossCutting = new Set(
    Object.entries(defs)
      .filter(([, d]) => d?.cross_cutting === true)
      .map(([n]) => normalizeDomain(n)),
  );
  if (!crossCutting.size) return [];
  const out: Finding[] = [];
  for (const it of index.items.values()) {
    const pack = index.packOf(it);
    if (!pack || (it.pack ?? index.pack) === APPS_PACK) continue;
    if (pack.terminal.has(it.meta.status) || it.meta.archived) continue;
    if (typeSpec(pack, it.meta.type)?.source === true) continue;
    const appDomains = new Set<string>();
    for (const aid of it.resolved_apps ?? []) {
      const node =
        index.items.get(aid) ?? index.duplicateNodes.find((d) => d.meta.id === aid);
      for (const d of node?.meta.domains ?? []) {
        const n = normalizeDomain(d);
        if (n) appDomains.add(n);
      }
    }
    const stray = (it.meta.domains ?? []).filter(
      (d) => !appDomains.has(d) && !crossCutting.has(d),
    );
    if (!stray.length) continue;
    out.push({
      severity: "warning",
      kind: "app_domain",
      item: it.meta.id,
      path: it.path,
      fix: "drop the domain, or flag it cross_cutting in workspace.yaml when it spans every App",
      message:
        `${it.meta.id} ${stray.map((d) => `'${d}'`).join(", ")} ` +
        `${stray.length === 1 ? "is" : "are"} not a domain of its Apps` +
        `${it.resolved_apps?.length ? "" : " (no App resolved)"} and not cross_cutting`,
    });
  }
  return out;
}

/**
 * TE-0785: an App's `skill` field names a workspace skill — a
 * skills/<name>/SKILL.md node (TE-0753). The match is
 * case-insensitive and prints the skill's own case, so only a name no
 * skill node answers warns; the stored string is never rewritten.
 * TE-0817: a skill that exists but is not done warns too — one warning
 * per App (the field lives on the App document, never per task) naming
 * the App, the skill and its state. Dormant without the apps pack or
 * when the workspace declares no skill node at all.
 */
export function appSkillFindings(index: Index): Finding[] {
  if (!index.loadedPacks().some((p) => p.name === APPS_PACK)) return [];
  const skills = workspaceSkillNames(index.loadedPacks(), index.items.values());
  if (!skills.size) return [];
  const out: Finding[] = [];
  for (const it of index.items.values()) {
    if ((it.pack ?? index.pack) !== APPS_PACK) continue;
    const raw = (it.meta as unknown as Record<string, unknown>).skill;
    if (raw === undefined || raw === null) continue;
    const key = typeof raw === "string" ? raw.trim().toLowerCase() : "";
    const ref = key === "" ? undefined : skills.get(key);
    if (ref !== undefined && ref.active) continue;
    out.push({
      severity: "warning",
      kind: ref === undefined ? "unresolved_ref" : "workspace_skill",
      item: it.meta.id,
      path: it.path,
      fix:
        ref === undefined
          ? "name a workspace skill (skills/<name>/SKILL.md) or drop the field"
          : "activate the skill (complete it) or drop the field",
      message:
        ref !== undefined
          ? `${it.meta.id} skill '${ref.name}' is ${ref.status} — only a done skill loads`
          : typeof raw === "string" && raw.trim()
            ? `${it.meta.id} skill '${raw.trim()}' matches no workspace skill`
            : `${it.meta.id} skill must name a workspace skill (skills/<name>/SKILL.md)`,
    });
  }
  return out;
}

/**
 * TE-0860: an App link declaration's shape — every `links` entry is a
 * `{name, target}` object whose target parses as a qualified
 * `<workspace>:<app>` reference, and names are unique
 * case-insensitively (link resolution is). This pass reports every
 * shape fault — non-object entries, missing or blank members,
 * malformed targets, case-folded duplicates — and a name a local App
 * already answers (the local App always wins, so the link name is dead
 * there).
 */
export function appLinkFindings(index: Index): Finding[] {
  const appsPack = index.loadedPacks().find((p) => p.name === APPS_PACK);
  const localKeys = new Set<string>();
  if (appsPack) {
    for (const n of [...index.items.values(), ...index.duplicateNodes]) {
      if ((n.pack ?? index.pack) !== APPS_PACK) continue;
      for (const k of keyValues(appsPack, n.meta)) localKeys.add(k.toLowerCase());
    }
  }
  const out: Finding[] = [];
  for (const it of index.items.values()) {
    const entries = appLinkEntries(it.meta);
    if (!entries.length) continue;
    const seen = new Map<string, string>();
    for (const e of entries) {
      const bad = (message: string, fix: string) =>
        out.push({
          severity: "error",
          kind: "app_link" as const,
          item: it.meta.id,
          path: it.path,
          fix,
          message: `${it.meta.id} ${message}`,
        });
      if (e === null || typeof e !== "object" || Array.isArray(e)) {
        bad("links entry is not a {name, target} object", "declare each link as {name, target}");
        continue;
      }
      const m = e as Record<string, unknown>;
      const name = typeof m.name === "string" ? m.name.trim() : "";
      const target = typeof m.target === "string" ? m.target.trim() : "";
      if (!name) {
        bad("links entry has no usable name — declare {name, target} objects", "give the link a local name");
      }
      if (!target) {
        bad(
          "links entry has no usable target — declare the qualified <workspace>:<app> reference",
          "write the target as <workspace>:<app>",
        );
      }
      if (!name || !target) continue;
      const lk = name.toLowerCase();
      const prev = seen.get(lk);
      if (prev !== undefined) {
        bad(
          `links name '${name}' repeats '${prev}' — names match case-insensitively`,
          "give each link a distinct local name",
        );
      } else {
        seen.set(lk, name);
      }
      if (localKeys.has(lk)) {
        out.push({
          severity: "warning",
          kind: "app_link",
          item: it.meta.id,
          path: it.path,
          fix: "rename the link or drop it — the local App wins the name",
          message: `${it.meta.id} link name '${name}' is also a local App name — uses edges resolve to the local App`,
        });
      }
      try {
        parseAppRef(target);
      } catch {
        bad(
          `link '${name}' target '${target}' is not a qualified <workspace>:<app> reference`,
          "write the target as <workspace>:<app>",
        );
      }
      // TE-0865: a pin selects one contract revision by content identity —
      // anything weaker (a branch name, a bare version, a partial pair) is
      // reported, and a read never falls back to it
      const pin = parseAppLinkPin((e as Record<string, unknown>).pin);
      if (pin.state === "malformed") {
        bad(
          `link '${name}' pin is malformed — ${pin.reason}`,
          "write the pin as {version, sha256} of the selected revision, or drop it for a live link",
        );
      }
    }
  }
  return out;
}

/**
 * TE-0888: the ownership rule's report-only half. Three reports, all
 * dormant without the apps pack:
 *
 * - an App id active in two registered workspaces when no copy declares
 *   an owner — the write-time rule cannot tell which workspace the App
 *   belongs to until one copy says so;
 * - an owner that is not a registered workspace (in any letter case) —
 *   a typo there silently makes the App foreign everywhere;
 * - an open item whose Touches resolve only to foreign Apps — the same
 *   decision the write-time and approval gates refuse, reported here
 *   because a hand-written file can bypass both. Terminal and archived
 *   items are history, and the cross-cutting mark keeps its effect.
 */
export function appOwnerFindings(index: Index, opts: ValidateOpts = {}): Finding[] {
  if (!index.loadedPacks().some((p) => p.name === APPS_PACK)) return [];
  const out: Finding[] = [];
  for (const it of index.items.values()) {
    if ((it.pack ?? index.pack) !== APPS_PACK) continue;
    const owner = appOwnerOf(it.meta);
    if (owner !== undefined && opts.registeredWorkspaces?.length) {
      if (!opts.registeredWorkspaces.some((n) => sameWorkspaceName(owner, n))) {
        out.push({
          severity: "warning",
          kind: "app_owner",
          item: it.meta.id,
          path: it.path,
          fix: "register the owner workspace on this machine, or fix the owner line",
          message: `${it.meta.id} owner '${owner}' is not a registered workspace`,
        });
      }
    }
    if (opts.foreignAppCopies !== undefined) {
      const copies = opts.foreignAppCopies(it.meta.id);
      if (
        copies.length > 0 &&
        owner === undefined &&
        copies.every((c) => c.owner === undefined)
      ) {
        const where = copies.map((c) => c.workspace).join(", ");
        out.push({
          severity: "warning",
          kind: "app_owner",
          item: it.meta.id,
          path: it.path,
          fix: "declare owner: <owning workspace> on the copies in the other workspaces",
          message:
            `${it.meta.id} is active here and in ${where} with no owner — ` +
            `a task in the wrong workspace cannot be told apart from an integration`,
        });
      }
    }
  }
  const wsName = opts.workspaceName;
  if (wsName === undefined) return out;
  for (const it of index.items.values()) {
    if ((it.pack ?? index.pack) === APPS_PACK) continue;
    const pack = index.packOf(it);
    if (!pack) continue;
    if (pack.terminal.has(it.meta.status) || it.meta.archived) continue;
    if (it.cross_cutting !== undefined) continue;
    // a hand-written file can carry junk — findings never throw
    const touches = (it.meta.touches ?? []).filter((t): t is string => typeof t === "string");
    if (!touches.length) continue;
    const res = index.resolveFieldKeys(pack, TOUCHES_RESOLVE_FIELD, touches);
    if (res.dormant) continue;
    const ownership = ownershipOfResolution(res, wsName);
    if (!ownership.foreignOnly) continue;
    out.push({
      severity: "error",
      kind: "app_owner",
      item: it.meta.id,
      path: it.path,
      fix: "move the item to the owner workspace, or add the own App the integration changes",
      message: `${it.meta.id} ${foreignOnlyTouchesText(ownership.foreign)}`,
    });
  }
  return out;
}

/**
 * TE-0875: the workspace privacy flag is boolean or absent. Any other value
 * fails closed — the workspace reads as private to foreign App reads — and
 * the value is reported here so the human fixes the key. Dormant when
 * workspace.yaml cannot be read.
 */
export function privacyFindings(index: Index): Finding[] {
  let config: ReturnType<typeof loadWorkspaceConfig>;
  try {
    config = loadWorkspaceConfig(index.plansDir);
  } catch {
    return [];
  }
  const privacy = workspacePrivacy(config.private);
  if (!privacy.malformed) return [];
  return [
    {
      severity: "error",
      kind: "workspace_private",
      path: join(index.plansDir, "workspace.yaml"),
      message:
        `workspace.yaml private: ${JSON.stringify(config.private)} is not a boolean — ` +
        "the workspace is closed to foreign App reads; use true or false",
    },
  ];
}

/**
 * TE-0797: a policy key that names nothing is dead config — an
 * app_policies key must be an App id, an App alias or `group:<name>`
 * for a declared app_groups entry; an app_groups member must be an App
 * id or alias; a domain_policies key must be a declared domain. App
 * names come from the apps-pack nodes' id and aliases; dormant when
 * workspace.yaml cannot be read.
 */
export function policyFindings(index: Index): Finding[] {
  let config: ReturnType<typeof loadWorkspaceConfig>;
  try {
    config = loadWorkspaceConfig(index.plansDir);
  } catch {
    return [];
  }
  const appPolicies = config.app_policies ?? {};
  const appGroups = config.app_groups ?? {};
  const domainPolicies = config.domain_policies ?? {};
  if (!Object.keys(appPolicies).length && !Object.keys(appGroups).length && !Object.keys(domainPolicies).length) {
    return [];
  }

  const appNames = new Set<string>();
  for (const it of [...index.items.values(), ...index.duplicateNodes]) {
    if ((it.pack ?? index.pack) !== APPS_PACK || it.meta.type !== "app") continue;
    const m = it.meta as unknown as Record<string, unknown>;
    const names = [it.meta.id, ...(Array.isArray(m.aliases) ? m.aliases : [])];
    for (const n of names) {
      if (typeof n === "string" && n.trim()) appNames.add(n.trim().toLowerCase());
    }
  }
  const groupNames = new Set(Object.keys(appGroups).map((g) => g.trim().toLowerCase()));
  const domainNames = new Set(Object.keys(config.domains ?? {}).map((d) => normalizeDomain(d)));

  const out: Finding[] = [];
  const bad = (key: string, what: string, message: string) =>
    out.push({
      severity: "error",
      kind: "policy_key",
      path: join(index.plansDir, "workspace.yaml"),
      message: `workspace.yaml ${what} '${key}' ${message}`,
    });

  for (const key of Object.keys(appPolicies)) {
    const k = key.trim().toLowerCase();
    if (k.startsWith("group:")) {
      if (!groupNames.has(k.slice("group:".length))) {
        bad(key, "app_policies", `names group '${key.slice(key.indexOf(":") + 1)}' — no app_groups entry declares it`);
      }
    } else if (!appNames.has(k)) {
      bad(key, "app_policies", "is not an App id, alias or group:<name>");
    }
  }
  for (const [group, members] of Object.entries(appGroups)) {
    for (const member of members) {
      if (!appNames.has(member.trim().toLowerCase())) {
        bad(member, `app_groups '${group}'`, "is not an App id or alias");
      }
    }
  }
  for (const key of Object.keys(domainPolicies)) {
    if (!domainNames.has(normalizeDomain(key))) {
      bad(key, "domain_policies", "is not a declared domain");
    }
  }
  return out;
}

/**
 * TE-0768: a decision record's stored `apps` names resolve against the
 * App keys through the same K-b lookup an item's field takes — but a
 * decision is a record, not an item, so resolveFindings never sees it.
 * A value no App answers warns; several is an error, the same
 * ambiguity rule unresolved_ref carries. Dormant when no loaded pack
 * declares a resolve relation on `apps` (the apps pack absent), and a
 * superseded record is history, not a live claim.
 */
export function decisionAppsFindings(index: Index): Finding[] {
  const declaring = index
    .loadedPacks()
    .filter((p) =>
      (p.relations ?? []).some((r) => r.field === "apps" && r.resolve !== undefined),
    );
  if (!declaring.length || !index.decisions.size) return [];
  const out: Finding[] = [];
  for (const [id, doc] of index.decisions) {
    if (recordOfDecision(doc).fields.superseded) continue;
    const raw = (doc.meta as unknown as Record<string, unknown>).apps;
    if (!Array.isArray(raw)) continue;
    const values = raw.filter((v): v is string => typeof v === "string");
    if (!values.length) continue;
    // merge the matches every declaring pack's `apps` relation admits —
    // a value is unresolved only when none of them answers it
    const matches = values.map(() => new Map<string, string>());
    let dormant = true;
    for (const p of declaring) {
      const res = index.resolveFieldKeys(p, "apps", values);
      if (res.dormant) continue;
      dormant = false;
      res.results.forEach((r, i) => {
        for (const m of r.matches) if (!matches[i].has(m.id)) matches[i].set(m.id, m.key);
      });
    }
    if (dormant) continue;
    const item = itemOfDecision(doc.meta.item);
    values.forEach((v, i) => {
      const ms = [...matches[i].keys()];
      if (!ms.length) {
        out.push({
          severity: "warning",
          kind: "unresolved_ref",
          item,
          path: doc.path,
          message: `${id} 'apps' string '${v}' resolves to no App`,
        });
      } else if (ms.length > 1) {
        out.push({
          severity: "error",
          kind: "unresolved_ref",
          item,
          path: doc.path,
          message: `${id} 'apps' string '${v}' resolves to ${ms.length} Apps (${ms.join(", ")})`,
        });
      }
    });
  }
  return out;
}

/**
 * TE-0348: the title key the twin check compares — the same normalization
 * the propose duplicate guard applies (ops.ts titleKey, TE-0341): case,
 * spaces and punctuation ignored, a leading "TASK-NN —" or "Bug:" prefix
 * dropped. Keep the two in sync.
 */
const titleKey = (title: string): string =>
  title
    .toLowerCase()
    .replace(/^\s*task-\d+[\s\-—–:]*/, "")
    .replace(/^\s*bug\s*:/, "")
    .replace(/[\s\p{P}\p{S}]+/gu, "");

/** The item names `id` in relates, depends_on or found_by — it knows it exists. */
const namesItem = (it: IndexedItem, id: string): boolean =>
  [...it.meta.relates, ...it.meta.depends_on, ...(it.meta.found_by ?? [])].some((r) => {
    if (r.trim() === id) return true;
    try {
      const p = parseItemRef(r);
      return !p.workspace && p.id.toUpperCase() === id;
    } catch {
      return false; // a malformed ref fails as dangling_ref elsewhere
    }
  });

/**
 * TE-0348: two open items of one project carrying the same normalized
 * title — the twins an id-collision repair leaves when both machines'
 * copies land under different ids, or a retried propose. A pair where one
 * names the other in relates, depends_on or found_by is exempt — the same
 * rule the propose guard applies. Terminal items never count. Report-only,
 * owner human: drop one item, or relate them.
 */
export function twinItemFindings(index: Index): Finding[] {
  const out: Finding[] = [];
  const byTitle = new Map<string, IndexedItem[]>();
  for (const it of index.items.values()) {
    const pack = index.packOf(it);
    if (!pack || pack.terminal.has(it.meta.status)) continue;
    // Twin detection is for project work items. Ops job/step documents have
    // no project field; repeated retries legitimately carry the same title.
    if (!typeSpec(pack, it.meta.type)?.fields?.includes("project")) continue;
    const normalizedTitle = titleKey(it.meta.title ?? "");
    if (!normalizedTitle) continue;
    const key = `${it.meta.project ?? ""}\n${normalizedTitle}`;
    const l = byTitle.get(key) ?? [];
    l.push(it);
    byTitle.set(key, l);
  }
  for (const group of byTitle.values()) {
    for (let i = 0; i + 1 < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        const a = group[i];
        const b = group[j];
        if (namesItem(a, b.meta.id) || namesItem(b, a.meta.id)) continue;
        out.push({
          severity: "warning",
          kind: "twin_items",
          item: a.meta.id,
          path: a.path,
          owner: "human",
          fix: "drop one item, or relate them",
          message: `${a.meta.id} (${a.meta.status}) and ${b.meta.id} (${b.meta.status}) share the title '${a.meta.title}' — drop one item, or relate them`,
        });
      }
    }
  }
  return out;
}

/** The topmost ancestor of an item (itself when it has no live parent chain). */
function planRootOf(index: Index, itemId: string): string {
  let cur = index.items.get(itemId);
  const seen = new Set<string>([itemId]);
  while (cur?.meta.parent) {
    let pid: string;
    try {
      pid = parseItemRef(cur.meta.parent).id;
    } catch {
      break;
    }
    if (seen.has(pid)) break;
    seen.add(pid);
    const p = index.items.get(pid);
    if (!p) break;
    cur = p;
  }
  return cur?.meta.id ?? itemId;
}

/**
 * TE-0406: the live decision-conflict pairs — `conflicts_with` on either
 * side's frontmatter joins two live decisions on the same item, or on
 * items sharing a plan root. A decision whose record is superseded is
 * never live, so a supersede of either side clears the pair. Returns
 * decision id → sorted live opposing ids; validate() turns each pair into
 * a finding and brief marks the decision lines with it.
 */
export function conflictingDecisionIds(index: Index): Map<string, string[]> {
  const itemOf = new Map<string, string>(); // live decision id → its item id
  for (const [id, doc] of index.decisions) {
    if (recordOfDecision(doc).fields.superseded) continue;
    try {
      itemOf.set(id, parseItemRef(doc.meta.item).id);
    } catch {
      itemOf.set(id, doc.meta.item);
    }
  }
  const out = new Map<string, Set<string>>();
  const seen = new Set<string>();
  for (const [id, doc] of index.decisions) {
    const aItem = itemOf.get(id);
    if (aItem === undefined) continue;
    for (const other of doc.meta.conflicts_with ?? []) {
      const b = other.toUpperCase();
      const bItem = itemOf.get(b);
      if (bItem === undefined || b === id) continue;
      const key = [id, b].sort().join("|");
      if (seen.has(key)) continue;
      if (aItem !== bItem && planRootOf(index, aItem) !== planRootOf(index, bItem)) continue;
      seen.add(key);
      (out.get(id) ?? out.set(id, new Set()).get(id)!).add(b);
      (out.get(b) ?? out.set(b, new Set()).get(b)!).add(id);
    }
  }
  return new Map([...out].map(([id, s]) => [id, [...s].sort()]));
}

/**
 * LC4 (TE-0569): the inputs the finding sections share — the clock values
 * the time-based rules read and the folder node map the filing checks
 * read. The daemon builds one per findings() pass and hands it to the
 * per-item sections, so an incremental scan pays for it once.
 */
export interface ScanCtx {
  now: number;
  staleMs: number;
  folderNodes: Map<string, FolderNode>;
  /** taskFolderOf(index.plansDir) — resolved once, not per item */
  taskRoot: string;
  /** TE-0704: ValidateOpts.mirrorSourceStatus carried to itemLinkFindings */
  mirrorSourceStatus?: (ref: string) => string | undefined;
  /** TE-0849: ValidateOpts.fileRepoDir carried to fileReferenceFindings */
  fileRepoDir?: (name: string) => string | undefined;
}

/** Build the ScanCtx validate() and the daemon's incremental scan share. */
export function scanCtx(index: Index, opts: ValidateOpts = {}): ScanCtx {
  return {
    now: opts.now ?? Date.now(),
    staleMs: opts.staleAfterMs ?? 86_400_000,
    folderNodes: new Map([...index.folders.entries()].map(([id, f]) => [id, f.node])),
    taskRoot: taskFolderOf(index.plansDir),
    mirrorSourceStatus: opts.mirrorSourceStatus,
    fileRepoDir: opts.fileRepoDir,
  };
}

/**
 * LC4 (TE-0569): a signature of the folder set — a folder edit can move
 * any item's filing or folder-ref findings, so the daemon's incremental
 * scan treats a change here as an epoch and rebuilds every item.
 */
export function folderSignature(index: Index): string {
  return JSON.stringify([...index.folders.entries()].map(([id, f]) => [id, f.node, f.path]));
}

/**
 * The findings no single item owns — bad files, duplicate ids, the folder
 * tree's own faults and dependency cycles. Recomputed on every pass.
 */
export function prefixFindings(index: Index, ctx: ScanCtx): Finding[] {
  const findings: Finding[] = [];
  const f = (x: Finding) => findings.push(x);

  for (const [path, message] of index.invalidFiles) {
    f({
      severity: "error",
      kind: message.includes("conflict markers") ? "conflict_markers" : "invalid_frontmatter",
      path,
      message,
    });
  }

  for (const id of index.duplicates) {
    f({ severity: "error", kind: "duplicate_id", item: id, message: `duplicate item id ${id}` });
  }

  // TE-0526: folder trees and filings are organization only. Bad data is a
  // finding, never a load failure.
  const folderNodes = ctx.folderNodes;
  const seenFolderCycles = new Set<string>();
  for (const folder of folderNodes.values()) {
    if (folder.parent !== undefined) {
      const parent = folderNodes.get(folder.parent);
      if (!parent) {
        f({
          severity: "error",
          kind: "folder_tree",
          path: index.folders.get(folder.id)?.path,
          message: `folder ${folder.id} names missing parent folder ${folder.parent}`,
        });
      } else if (parent.pack !== folder.pack || parent.set !== folder.set) {
        f({
          severity: "error",
          kind: "folder_tree",
          path: index.folders.get(folder.id)?.path,
          message: `folder ${folder.id} parents across folder sets`,
        });
      }
    }
    if (folderCycle(folderNodes, folder.id, folder.parent)) {
      const key = [folder.id, folder.parent ?? "root"].join(">");
      if (!seenFolderCycles.has(key)) {
        seenFolderCycles.add(key);
        f({
          severity: "error",
          kind: "folder_tree",
          path: index.folders.get(folder.id)?.path,
          message: `folder ${folder.id} sits in a parent cycle`,
        });
      }
    }
  }
  const siblingNames = new Map<string, string>();
  for (const folder of folderNodes.values()) {
    const key = `${folder.pack}:${folder.set}:${folder.parent ?? "root"}:${folderNameKey(folder.name)}`;
    const prior = siblingNames.get(key);
    if (prior !== undefined) {
      f({
        severity: "error",
        kind: "folder_tree",
        path: index.folders.get(folder.id)?.path,
        message: `folders ${prior} and ${folder.id} share the sibling name '${folder.name}'`,
      });
    } else {
      siblingNames.set(key, folder.id);
    }
  }

  for (const cycle of index.cycles) {
    f({
      severity: "error",
      kind: "cycle",
      item: cycle[0],
      message: `dependency cycle: ${cycle.join(" → ")}`,
    });
  }

  return findings;
}

/**
 * LC4 (TE-0569): the link findings one item owns — filing set checks,
 * reference existence, dependency status findings. They read the item,
 * its refs' targets and the folder set, so the daemon's incremental
 * scan recomputes them for a changed id and its referrers only.
 */
export function itemLinkFindings(index: Index, it: IndexedItem, ctx: ScanCtx): Finding[] {
  const findings: Finding[] = [];
  const f = (x: Finding) => findings.push(x);
  const folderNodes = ctx.folderNodes;
  const id = it.meta.id;
  if (it.filing && it.filing.set !== "none") {
    const packs = index.loadedPacks();
    const nodePack = it.pack ?? index.pack ?? packs[0]?.name ?? "teamengage";
    const accepting = acceptingFolderSet(packs, nodePack, it.meta.type);
    if (!accepting || accepting.key !== it.filing.set) {
      f({
        severity: "error",
        kind: "bad_filing",
        item: id,
        path: it.path,
        message: `${id} is filed in '${it.filing.set}', which does not accept type '${it.meta.type}'`,
      });
    } else if (it.filing.folder !== undefined) {
      const folder = folderNodes.get(it.filing.folder);
      if (!folder) {
        f({
          severity: "error",
          kind: "missing_folder",
          item: id,
          path: it.path,
          message: `${id} is filed in missing folder ${it.filing.folder}`,
        });
      } else if (folderSetKey(folder.pack, folder.set) !== it.filing.set) {
        f({
          severity: "error",
          kind: "bad_filing",
          item: id,
          path: it.path,
          message: `${id} is filed in folder ${folder.id} from another set`,
        });
      }
    }
  }
  // TE-0704: an open mirror whose source finished in its workspace — the
  // mirror served its purpose; the human accepts it
  if (it.meta.mirror_of && !PACK.terminal.has(it.meta.status)) {
    const st = ctx.mirrorSourceStatus?.(it.meta.mirror_of);
    if (st !== undefined && PACK.terminal.has(st)) {
      f({
        severity: "info",
        kind: "mirror_source_done",
        item: id,
        path: it.path,
        message: `${id} mirrors ${it.meta.mirror_of} — source done ('${st}') — accept the mirror`,
      });
    }
  }
  // TE-0703: a depends_on edge is ordering, so its refs must be local —
  // a `ws:ID` dep is a cross_workspace_dep error and a missing local dep
  // is a dangling_ref error. parent/relates cross-workspace refs stay
  // reference only and keep their warning for a missing local id.
  for (const { ref, dep } of [
    ...it.meta.depends_on.map((ref) => ({ ref, dep: true })),
    ...(it.meta.parent ? [{ ref: it.meta.parent, dep: false }] : []),
    ...it.meta.relates.map((ref) => ({ ref, dep: false })),
  ]) {
    let parsed;
    try {
      parsed = parseItemRef(ref);
    } catch {
      f({
        severity: "error",
        kind: "dangling_ref",
        item: id,
        path: it.path,
        message: `bad reference '${ref}'`,
      });
      continue;
    }
    if (parsed.workspace) {
      if (dep) {
        f({
          severity: "error",
          kind: "cross_workspace_dep",
          item: id,
          path: it.path,
          message: `${id} depends on ${ref} — a dependency must be an item in this workspace`,
        });
      }
      continue; // cross-workspace refs checked with links loaded
    }
    if (!index.items.has(parsed.id)) {
      f({
        severity: dep ? "error" : "warning",
        kind: "dangling_ref",
        item: id,
        path: it.path,
        message: `${id} references missing item ${parsed.id}`,
      });
    }
  }
  // started (or submitted) while a dependency is no longer in review/done —
  // e.g. the dependency was rejected after this one began on top of it
  if (STARTED_STATUSES.has(it.meta.status)) {
    const back = it.meta.depends_on.filter((d) => {
      try {
        const p = parseItemRef(d);
        const dep = p.workspace ? undefined : index.items.get(p.id);
        return dep && !depSatisfied(dep.meta.status, index.reviewUnblocks, dep.meta.unblocks_on);
      } catch {
        return false;
      }
    });
    if (back.length > 0) {
      f({
        severity: "warning",
        kind: "started_on_open_dep",
        item: id,
        path: it.path,
        message: `${id} is ${it.meta.status} but its dependency ${back.join(", ")} is not done or in review (rejected?) — check the work built on it`,
      });
    }
  }
  if (DONE_STATUSES.has(it.meta.status)) {
    const open = it.meta.depends_on.filter((d) => {
      try {
        const p = parseItemRef(d);
        const dep = p.workspace ? undefined : index.items.get(p.id);
        return dep && !PACK.terminal.has(dep.meta.status);
      } catch {
        return false;
      }
    });
    if (open.length > 0) {
      f({
        severity: "warning",
        kind: "done_with_open_deps",
        item: id,
        path: it.path,
        message: `${id} is done but depends on unfinished: ${open.join(", ")}`,
      });
    }
  }
  return findings;
}

/**
 * Folder references in item text (TE-0530 / F5). Overlay items keep their
 * human text in the source file, so both the stored sections and the
 * recorded sources are scanned. Code is literal text and never a reference.
 * `ids` narrows the scan to those items — the daemon's incremental pass.
 */
export function folderReferenceFindings(index: Index, ids?: ReadonlySet<string>): Finding[] {
  const out: Finding[] = [];
  const folderIds = new Set([...index.folders.keys()].map((id) => id.toLowerCase()));
  const taskRoot = taskFolderOf(index.plansDir);
  for (const it of index.items.values()) {
    if (ids && !ids.has(it.meta.id)) continue;
    const refs = new Set<string>();
    const scan = (text: string | undefined) => {
      for (const ref of folderRefsInText(text ?? "")) refs.add(ref);
    };
    scan(it.meta.title);
    scan(it.preamble);
    for (const section of it.sections) scan(section.body);
    for (const source of new Set(
      [it.meta.source, it.meta.simple_source].filter((x): x is string => typeof x === "string"),
    )) {
      try {
        const abs = join(taskRoot, source);
        if (existsSync(abs)) scan(readFileSync(abs, "utf8"));
      } catch {
        /* unreadable source — the overlay findings report it */
      }
    }
    for (const ref of refs) {
      if (folderIds.has(ref)) continue;
      out.push({
        severity: "warning",
        kind: "missing_folder",
        item: it.meta.id,
        path: it.path,
        message: `${it.meta.id} references missing folder ${ref}`,
      });
    }
  }
  return out;
}

/**
 * The claim findings — missing/done/conflicted/stale/review-waiting/
 * unsynced claims. They read the claim set and each claimed item's
 * status, so the daemon recomputes them on every pass: claims are few.
 */
export function claimFindings(index: Index, ctx: ScanCtx): Finding[] {
  const findings: Finding[] = [];
  const f = (x: Finding) => findings.push(x);
  const { now, staleMs } = ctx;
  for (const claim of index.claims.values()) {
    const it = index.items.get(claim.item);
    if (!it) {
      f({
        severity: "error",
        kind: "claim_on_missing",
        item: claim.item,
        message: `claim on missing item ${claim.item} (${claim.holder})`,
      });
    } else if (PACK.terminal.has(it.meta.status)) {
      f({
        severity: "warning",
        kind: "claim_on_done",
        item: claim.item,
        message: `claim on ${it.meta.status} item ${claim.item}`,
      });
    }
    if (claim.conflicted) {
      f({
        severity: "error",
        kind: "overlapping_claims",
        item: claim.item,
        message: `claim conflicted after sync (${claim.holder} on ${claim.machine})`,
      });
    } else if (isStale(claim, staleMs, now)) {
      // TE-0346: warn only where the holder must still work. A stale lock on
      // an in-review item waits on the human — an info line names the wait.
      const phase = it === undefined ? undefined : phaseOf(PACK, it.meta.status);
      if (phase === WORK_PHASE) {
        f({
          severity: "warning",
          kind: "stale_claim",
          item: claim.item,
          message: `claim by ${claim.holder} on ${claim.machine} is stale`,
        });
      } else if (phase === REVIEW_PHASE) {
        f({
          severity: "info",
          kind: "review_waiting",
          item: claim.item,
          message: `${claim.item} waits ${waitAge(claim.last_seen, now)} for review`,
        });
      }
    }
    if (claim.unsynced) {
      f({
        severity: "info",
        kind: "unsynced_claim",
        item: claim.item,
        message: `claim ${claim.item} not yet pushed to other machines`,
      });
    }
  }
  return findings;
}

/**
 * The target findings one item owns — targets that escape their resource
 * root are dangerous: a rollback on ssh would run rm -rf outside the
 * declared path.
 */
export function itemTargetFindings(it: IndexedItem): Finding[] {
  const findings: Finding[] = [];
  const f = (x: Finding) => findings.push(x);
  for (const t of it.meta.targets ?? []) {
    try {
      parseTargetRef(t);
    } catch {
      f({
        severity: "error",
        kind: "bad_target",
        item: it.meta.id,
        path: it.path,
        message: `${it.meta.id} target '${t}' is invalid or escapes the resource root`,
      });
      continue;
    }
  }
  return findings;
}

// TE-0296 / C9: a cardinality violation arriving through sync — a
// finding, never a silent rewrite
// TE-0538 / SV2: a stored edge that breaks its relation's shape map —
// the same report-only pattern; each node answers against its own pack
// TE-0308 / K2: a stored field outside its type's declared set, or a
// required field the item lacks — the same report-only pattern
// TE-0398 / G1: a date value that does not parse — a finding; the item
// loads and the date simply drives no flag
// TE-0327 / K-b: a resolve-relation string naming no node, or several —
// a finding, never a silent pick, never a stored rewrite
// TE-0474 / K9-1: pack-declared semantic rules. Document paths are
// reported relative to the task folder (`ops/x`, `machines/y`), not with
// the index's `../` escape from the plans dir; workspace collections
// report workspace.yaml itself.
export function validationNodesOf(index: Index) {
  return [...index.duplicateNodes, ...index.items.values()].map((it) => ({
    id: it.meta.id,
    type: it.meta.type,
    pack: it.pack ?? index.pack,
    path: it.path.startsWith("workspace.yaml#")
      ? "workspace.yaml"
      : it.path.replace(/^(?:\.\.\/)+/, ""),
    fields: it.meta as unknown as Record<string, unknown>,
    sections: it.sections,
  }));
}

/**
 * TE-0366: the plain-word layer needs a simple text to lead the item page
 * with. A draft or an item in review without one gets an info line that
 * names the simple call — it never blocks. Reads the item's own record
 * and recorded source file, so the daemon recomputes it per changed id.
 */
export function simpleFindings(it: IndexedItem, ctx: ScanCtx): Finding[] {
  const findings: Finding[] = [];
  const f = (x: Finding) => findings.push(x);
  // TE-0753: a document node is a source — never worked, so the simple
  // layer has nothing to lead with (D-0071)
  if (it.stored_fields !== undefined) return findings;
  const DRAFT_PHASE = PRE_WORK_PHASES[0];
  const taskRoot = ctx.taskRoot;
  const phase = phaseOf(PACK, it.meta.status);
  if (phase !== DRAFT_PHASE && phase !== REVIEW_PHASE) return findings;
  let hasSimple =
    Boolean(it.meta.simple_source) ||
    it.sections.some((s) => s.heading.toLowerCase() === "simple" && /\S/.test(s.body));
  // overlay mode: the ## Simple section lives in the task file, not the
  // record — read the recorded source path (a move shows as missing_source)
  if (!hasSimple && it.meta.source) {
    try {
      const abs = join(taskRoot, it.meta.source);
      if (existsSync(abs))
        hasSimple = Boolean(sectionBody(readFileSync(abs, "utf8"), "Simple")?.trim());
    } catch {
      /* unreadable source — the overlay findings report it */
    }
  }
  if (hasSimple) return findings;
  f({
    severity: "info",
    kind: "simple_missing",
    item: it.meta.id,
    path: it.path,
    owner: "agent",
    fix: `simple ${it.meta.id} {text}`,
    message: `${it.meta.id} is ${it.meta.status} and has no simple text — the advisor writes it: simple ${it.meta.id} {text}`,
  });
  return findings;
}

/** Claims whose declared targets overlap — pairwise over the claim set. */
export function claimOverlapFindings(index: Index, roots?: Roots): Finding[] {
  const findings: Finding[] = [];
  const f = (x: Finding) => findings.push(x);
  const claims = [...index.claims.values()].filter((c) => !c.conflicted);
  for (let i = 0; i < claims.length; i++) {
    for (let j = i + 1; j < claims.length; j++) {
      const o = targetsOverlap(claims[i].targets, claims[j].targets, roots);
      if (o.overlap) {
        f({
          severity: "error",
          kind: "overlapping_claims",
          item: claims[i].item,
          message: `targets of ${claims[i].item} and ${claims[j].item} overlap at ${o.via?.[0]}`,
        });
      }
    }
  }
  return findings;
}

/** The keys a ` (for …)` selector group may carry — `kind`, `see` (RL2) plus the scope axes. */
const LESSON_SELECTOR_KEYS = new Set<string>(["kind", "see", "check", "quiet", ...LESSON_SCOPE_AXES]);

/**
 * The axis keys of one ` (for …)` group body — undefined when any `;`
 * segment is not `key:`-shaped, which makes the whole group prose. A
 * group whose every segment is key-shaped but names an unknown axis is
 * a selector typo, not prose — the caller reports it.
 */
function selectorGroupKeys(body: string): string[] | undefined {
  const keys: string[] = [];
  for (const seg of body.split(";")) {
    const m = /^\s*([A-Za-z]+)\s*:/.exec(seg);
    if (!m) return undefined;
    keys.push(m[1].toLowerCase());
  }
  return keys.length ? keys : undefined;
}

/** Case-insensitive glob match against the workspace's repo names. */
function repoGlobHit(pattern: string, repoNames: string[]): boolean {
  const re = globToRegExp(pattern);
  return repoNames.some((n) => new RegExp(re.source, "i").test(n));
}

/** The `repo:` qualifier of a paths selector entry — undefined on a bare glob. */
function pathEntryRepo(entry: string): string | undefined {
  const m = /^([^\s/:][^:]*):(.*)$/.exec(entry);
  return m?.[1];
}

/**
 * TE-0583 + TE-0605 / RL1: a lesson line's selector must name a known
 * kind, known audience roles and known axes, and its repos globs (the
 * `repos` axis and a `paths` entry's `repo:` qualifier) must match a
 * repo of the workspace. The check reads the stored files directly — a
 * bad value is a finding naming the `#domain:n` line, never a rewrite.
 */
function lessonMemoryFindings(index: Index, opts: ValidateOpts): Finding[] {
  const out: Finding[] = [];
  const dir = join(index.plansDir, "lessons");
  let files: string[] = [];
  try {
    files = readdirSync(dir)
      .filter((f) => f.endsWith(".md"))
      .sort();
  } catch {
    return out;
  }
  const repoNames = opts.repoNames ?? [];
  // TE-0612 / RL6: an apps entry must name an App id or alias — a typo'd
  // name silently never matches
  const appNames = new Set((opts.appNames ?? []).map((n) => n.toLowerCase()));
  for (const f of files) {
    const domain = f.slice(0, -3);
    const path = join("lessons", f);
    let n = 0;
    for (const raw of readFileSync(join(dir, f), "utf8").split("\n")) {
      if (!raw.startsWith("- ")) continue;
      n += 1;
      const ref = `#${domain}:${n}`;
      const text = lessonTextOf(raw).slice(0, 80);
      const body = stripTrailer(raw);
      // unknown selector axes — a ` (for …)` group that is key-shaped
      // throughout but names an axis the selector does not know
      for (const m of body.matchAll(/\s*\(for\s+([^()]*)\)/g)) {
        const keys = selectorGroupKeys(m[1]);
        if (!keys) continue;
        for (const key of keys) {
          if (LESSON_SELECTOR_KEYS.has(key)) continue;
          out.push({
            severity: "warning",
            kind: "lesson_memory",
            path,
            owner: "human",
            fix: `use one of ${[...LESSON_SELECTOR_KEYS].join(", ")}`,
            message: `lesson ${ref} '${text}' has unknown selector axis '${key}' — expected ${[...LESSON_SELECTOR_KEYS].join(", ")}`,
          });
        }
      }
      const selector = parseLessonSelector(body);
      if (selector?.kind !== undefined && !(LESSON_KINDS as readonly string[]).includes(selector.kind)) {
        out.push({
          severity: "warning",
          kind: "lesson_memory",
          path,
          owner: "human",
          fix: `correct ${ref} to kind ${LESSON_KINDS.join(", ")}`,
          message: `lesson ${ref} '${text}' has unknown kind '${selector.kind}' — expected ${LESSON_KINDS.join(", ")}`,
        });
      }
      // a repos glob, or a paths entry's repo qualifier, must name a
      // repo the workspace resolves — a typo'd glob silently never matches
      if (repoNames.length) {
        for (const glob of selector?.scope.repos ?? []) {
          if (repoGlobHit(glob, repoNames)) continue;
          out.push({
            severity: "warning",
            kind: "lesson_memory",
            path,
            owner: "human",
            fix: `name a repo of the workspace or drop the axis`,
            message: `lesson ${ref} '${text}' repos glob '${glob}' matches no repo of the workspace`,
          });
        }
        for (const entry of selector?.scope.paths ?? []) {
          const repo = pathEntryRepo(entry);
          if (repo === undefined || repoGlobHit(repo, repoNames)) continue;
          out.push({
            severity: "warning",
            kind: "lesson_memory",
            path,
            owner: "human",
            fix: `name a repo of the workspace or drop the qualifier`,
            message: `lesson ${ref} '${text}' paths entry '${entry}' names repo glob '${repo}' that matches no repo of the workspace`,
          });
        }
      }
      if (appNames.size) {
        for (const entry of selector?.scope.apps ?? []) {
          if (appNames.has(entry.toLowerCase())) continue;
          out.push({
            severity: "warning",
            kind: "lesson_memory",
            path,
            owner: "human",
            fix: `name an app id or alias of the workspace or drop the axis`,
            message: `lesson ${ref} '${text}' apps entry '${entry}' is no app id or alias`,
          });
        }
      }
      // TE-0608 / RL4: a check:<name> selector must name a rule_checks
      // entry — a typo'd name silently enforces nothing
      if (
        selector?.check !== undefined &&
        opts.ruleCheckNames !== undefined &&
        !opts.ruleCheckNames.includes(selector.check)
      ) {
        out.push({
          severity: "warning",
          kind: "lesson_memory",
          path,
          owner: "human",
          fix: `add rule_checks.${selector.check} to workspace.yaml or drop check:`,
          message: `lesson ${ref} '${text}' check '${selector.check}' has no rule_checks entry`,
        });
      }
      const memory = parseLessonMemory(body);
      if (!memory) continue;
      for (const role of memory.audience?.roles ?? []) {
        if ((LESSON_ROLES as readonly string[]).includes(role)) continue;
        out.push({
          severity: "warning",
          kind: "lesson_memory",
          path,
          owner: "human",
          fix: `correct ${ref} to roles ${LESSON_ROLES.join(", ")}`,
          message: `lesson ${ref} '${text}' has unknown role '${role}' — expected ${LESSON_ROLES.join(", ")}`,
        });
      }
    }
  }
  return out;
}

/**
 * TE-0746: a `<task folder>/skills/<name>/` workspace skill folder — its
 * SKILL.md must exist and carry the name+description frontmatter agents
 * load. Report-only: a bad folder is skipped by install and MCP serving.
 */
function workspaceSkillFindings(taskRoot: string, f: (x: Finding) => void): void {
  for (const skill of workspaceSkillEntries(taskRoot)) {
    if (skill.skillFile === undefined) {
      f({
        severity: "warning",
        kind: "workspace_skill",
        path: skill.dir,
        message: `workspace skill '${skill.name}' has no SKILL.md`,
      });
      continue;
    }
    const publicValue = skill.frontmatter.public;
    if (publicValue !== undefined && typeof publicValue !== "boolean") {
      f({
        severity: "error",
        kind: "workspace_skill",
        item: skill.name,
        path: skill.skillFile,
        fix: "use public: true or public: false",
        message: `workspace skill '${skill.name}' public: ${JSON.stringify(publicValue)} is not a boolean — use true or false`,
      });
    }
    const missing = ["name", "description"].filter(
      (key) => typeof skill.frontmatter[key] !== "string" || skill.frontmatter[key] === "",
    );
    if (missing.length) {
      f({
        severity: "warning",
        kind: "workspace_skill",
        path: skill.skillFile,
        message: `workspace skill '${skill.name}' SKILL.md frontmatter misses ${missing.join(" and ")}`,
      });
    }
  }
}

/**
 * TEO-0028: kit.yaml is optional. When it exists, every declared key must
 * carry the shape the Contributor Kit reads; wrong-shaped data is an error
 * because an export must never guess at it.
 */
function kitConfigFindings(taskRoot: string, f: (x: Finding) => void): void {
  const path = join(taskRoot, "kit.yaml");
  if (!existsSync(path)) return;
  let raw: unknown;
  try {
    raw = YAML.parse(readFileSync(path, "utf8")) ?? {};
  } catch (error) {
    f({
      severity: "error",
      kind: "kit_config",
      path,
      message: `kit.yaml is not valid YAML — ${(error as Error).message}`,
    });
    return;
  }
  const parsed = KitConfig.safeParse(raw);
  if (parsed.success) return;
  for (const issue of parsed.error.issues) {
    const key = issue.path.join(".");
    f({
      severity: "error",
      kind: "kit_config",
      path,
      message: `kit.yaml${key ? ` ${key}` : ""} is wrong — ${issue.message}`,
    });
  }
}

/**
 * The workspace-level trailer findings — context cards, review_models,
 * the web bundle stamp, .gitattributes, AGENTS.md drift, workspace
 * skills, lesson hygiene and decision conflicts. None of them is
 * per-item, so the daemon recomputes them on every pass.
 */
export function workspaceFindings(index: Index, opts: ValidateOpts, ctx: ScanCtx): Finding[] {
  const findings: Finding[] = [];
  const f = (x: Finding) => findings.push(x);
  const { now, taskRoot } = ctx;

  // GL-0355: repos/<repo>.context.md — one context card per repo, ≤80 lines
  if (opts.contextDir) {
    try {
      for (const name of readdirSync(opts.contextDir).filter((n) => n.endsWith(".context.md"))) {
        const p = join(opts.contextDir, name);
        const n = readFileSync(p, "utf8").split("\n").length;
        if (n > CONTEXT_MAX_LINES) {
          f({
            severity: "warning",
            kind: "context_file",
            path: p,
            message: `${name} has ${n} lines — a repo context card stays under ${CONTEXT_MAX_LINES}`,
          });
        }
      }
    } catch {
      /* no repos dir — nothing to check */
    }
  }

  // GL-0361: a configured review gate whose model is not set leaves work
  // unreviewable — warn so the human names the model.
  const rm = opts.reviewModels;
  if (rm && !rm.deep) {
    f({
      severity: "warning",
      kind: "review_models",
      message: `review_models: deep is not set — items at or above deep_from_tier (${rm.deep_from_tier ?? TIERS.at(-1)}) cannot be reviewed`,
    });
  }
  if (rm && !rm.quick) {
    f({
      severity: "warning",
      kind: "review_models",
      message: `review_models: quick is not set — items below deep_from_tier (${rm.deep_from_tier ?? TIERS.at(-1)}) accept only the deep model`,
    });
  }

  // TE-0655: an agent_models entry names the model its agent globs roll up
  // to — when the sessions (or the run.* commands that start them) declare
  // a different model the metrics lie. Sessions win; a session that declares
  // no model falls back to the --model of the matching run.* command, and
  // silence when neither side names one.
  const am = opts.agentModels;
  if (am?.map && Object.keys(am.map).length) {
    let runCommands: string[] | undefined;
    const runModels = () => {
      if (runCommands === undefined) {
        try {
          const run = loadMachineConfig(opts.daemonHome).run;
          runCommands = run
            ? [run.coder, run.reviewer, run.advisor, run.steward, run.pruner].filter(
                (c): c is string => typeof c === "string",
              )
            : [];
        } catch {
          runCommands = [];
        }
      }
      return runCommands;
    };
    for (const [model, globs] of Object.entries(am.map)) {
      const matches = (name: string) => agentModel(name, { [model]: globs }) === model;
      const declared = new Set<string>();
      for (const s of am.sessions ?? []) {
        if (s.model && matches(s.agent)) declared.add(s.model.toLowerCase());
      }
      if (!declared.size) {
        for (const cmd of runModels()) {
          const name = commandAgentName(cmd);
          const m = commandModel(cmd);
          if (m && name && matches(name)) declared.add(m.toLowerCase());
        }
      }
      const wrong = [...declared].filter((d) => d !== model.toLowerCase());
      if (wrong.length) {
        f({
          severity: "warning",
          kind: "agent_models",
          message: `agent_models: '${model}' (${globs.join(", ")}) does not match the declared model '${wrong.join("', '")}'`,
        });
      }
    }
  }

  // GL-0368: warn when source web files are newer than the compiled bundle —
  // the daemon serves web/dist, so a stale bundle hides merged UI changes
  const webDir = opts.webDir === undefined ? defaultWebDir() : opts.webDir;
  if (webDir && webBundleStale(webDir)) {
    f({
      severity: "warning",
      kind: "web_bundle",
      path: join(webDir, "dist", "app.js"),
      message: "web/dist bundle is stale — run npm run build:web (or te restart) to update",
    });
  }

  // SC-11: a plans repo without merge=union on its synced streams turns
  // every diverged pull into raw conflicts — one finding per missing line
  if (opts.plansRepoRoot) {
    for (const line of missingGitattributesLines(opts.plansRepoRoot)) {
      f({
        severity: "warning",
        kind: "gitattributes",
        path: join(opts.plansRepoRoot, ".gitattributes"),
        message: `.gitattributes is missing '${line}' — run te init again to add it`,
      });
    }
  }

  // TE-0354: a task-folder AGENTS.md that drifted from te agents-md's
  // output — a stale or full copy of the protocol teaches every session an
  // outdated flow
  const agentsMdPath = join(taskRoot, "AGENTS.md");
  if (existsSync(agentsMdPath)) {
    const st = agentsMdStatus(
      readFileSync(agentsMdPath, "utf8"),
      opts.agentsMdExpected ?? daemonAgentsMdText(opts.daemonHome),
    );
    if (st === "stale" || st === "full-copy") {
      f({
        severity: "warning",
        kind: "agents_md",
        path: agentsMdPath,
        message: `AGENTS.md holds a ${st === "full-copy" ? "full" : "stale"} copy of the protocol text — regenerate with te agents-md`,
      });
    }
  }

  // TE-0746: <task folder>/skills/<name>/SKILL.md — a workspace skill
  // folder needs its SKILL.md and the name+description frontmatter an
  // agent loads; a bad folder simply never installs or serves
  workspaceSkillFindings(taskRoot, f);

  // TEO-0028: the optional Contributor Kit declaration at the workspace root
  kitConfigFindings(taskRoot, f);

  // TE-0583 + TE-0605: a lesson selector naming an unknown kind, role or
  // axis — or a repos glob no workspace repo matches — the finding names
  // the `#domain:n` line so the human can correct it
  findings.push(...lessonMemoryFindings(index, opts));

  // TE-0406: memory hygiene — a lesson no submit confirmed inside
  // lessons_stale_after is stale; the finding names the fix (confirm it
  // through a submit's lessons_used, or supersede it). TE-0587 / MM5:
  // preferences and facts keep their own review_by rule instead — the
  // memory_review finding below asks the human to confirm or drop them.
  if (opts.lessons && opts.lessonsStaleAfterMs) {
    for (const l of opts.lessons) {
      if (l.kind === "preference" || l.kind === "fact") continue;
      const age = now - l.at;
      if (!Number.isFinite(age) || age <= opts.lessonsStaleAfterMs) continue;
      f({
        severity: "warning",
        kind: "stale_lesson",
        path: l.path,
        owner: "human",
        fix: `confirm ${l.ref} through a submit's lessons_used, or supersede it`,
        message: `lesson ${l.ref} '${l.text}' is ${Math.floor(age / 86_400_000)}d stale — confirm it or supersede it`,
      });
    }
  }

  // TE-0587 / MM5: a preference or fact confirmed longer than
  // memory_review_after ago is still delivered — the memory: block marks
  // it (unconfirmed) — and the inbox asks once per memory: confirm moves
  // the confirm date (te memory confirm), drop removes it
  if (opts.lessons && opts.memoryReviewAfterMs) {
    for (const l of opts.lessons) {
      if (l.kind !== "preference" && l.kind !== "fact") continue;
      const age = now - l.at;
      if (!Number.isFinite(age) || age <= opts.memoryReviewAfterMs) continue;
      f({
        severity: "warning",
        kind: "memory_review",
        path: l.path,
        owner: "human",
        ref: l.ref,
        fix: `te memory confirm ${l.ref} — or drop the memory`,
        message: `memory ${l.ref} '${l.text}' is ${Math.floor(age / 86_400_000)}d past review — confirm it or drop it`,
      });
    }
  }

  // TE-0429: a lesson no brief showed inside lesson_unused_after — info,
  // not a warning: it may still be right, only unseen. The fix is to
  // drop it or bind it to an app (the same remedy the message names).
  // A never-shown lesson counts from its confirm date; a shown one from
  // its last show. This adds to stale_lesson, it does not replace it.
  const lessonUnusedAfterMs = opts.lessonUnusedAfterMs ?? 60 * 86_400_000;
  if (opts.lessons && lessonUnusedAfterMs > 0) {
    for (const l of opts.lessons) {
      const lastShown = opts.lessonUse?.get(l.ref)?.at;
      const age = now - (lastShown ?? l.at);
      if (!Number.isFinite(age) || age <= lessonUnusedAfterMs) continue;
      f({
        severity: "info",
        kind: "unused_lesson",
        path: l.path,
        owner: "human",
        fix: `drop ${l.ref} or bind it to an app`,
        message: `lesson ${l.ref} '${l.text}' — no brief showed it in ${Math.floor(age / 86_400_000)}d — drop it or bind it to an app`,
      });
    }
  }

  // TE-0406: two live decisions on items of one plan marked
  // conflicts_with — flagged until a supersede of either side clears it;
  // the finding lists both ids
  {
    const pairs = conflictingDecisionIds(index);
    const seen = new Set<string>();
    for (const [a, others] of pairs) {
      for (const b of others) {
        const key = [a, b].sort().join("|");
        if (seen.has(key)) continue;
        seen.add(key);
        const doc = index.decisions.get(a);
        f({
          severity: "warning",
          kind: "conflicting_decisions",
          item: doc ? itemOfDecision(doc.meta.item) : a,
          path: doc?.path,
          owner: "human",
          fix: `supersede ${a} or ${b}`,
          message: `decisions ${a} and ${b} conflict — supersede one`,
        });
      }
    }
  }

  return findings;
}

/**
 * TE-0656 / D-0044: a container whose stored status disagrees with its
 * derived display status — the stored lifecycle and the parts-derived
 * class sit on different phases. Flag spellings share their phase with
 * the derived name (a parked or waiting plan does not report); a
 * hand-set verdict against what the parts say does. The comparison is
 * phase-level and only runs where the derived name resolves to a pack
 * status — a pack mapping classes to non-status names skips the check.
 */
export function derivedStatusFindings(index: Index): Finding[] {
  const out: Finding[] = [];
  for (const it of index.items.values()) {
    const p = index.packOf(it);
    if (p === undefined) continue;
    const ts = typeSpec(p, it.meta.type);
    if (ts?.container !== true || ts.derived_status === undefined) continue;
    if (it.derived_status === undefined || it.derived_status === it.meta.status) continue;
    const storedPhase = phaseOf(p, it.meta.status);
    const derivedPhase = phaseOf(p, it.derived_status);
    if (derivedPhase === undefined || storedPhase === derivedPhase) continue;
    out.push({
      severity: "warning",
      kind: "status_mismatch",
      item: it.meta.id,
      message: `stored status '${it.meta.status}' (${storedPhase}) disagrees with derived '${it.derived_status}' (${derivedPhase})`,
    });
  }
  return out;
}

/**
 * TE-0849: declared `file_ref` fields — every stored value resolves to a
 * locator plus a state. `missing` names the doc and the reference, so a
 * restored file clears the finding; `unavailable` means the repo has no
 * checkout here (never a false `missing`); `undecided` and `outside`
 * report without exposing the file.
 */
export function fileReferenceFindings(index: Index, ctx: ScanCtx): Finding[] {
  const findings: Finding[] = [];
  const f = (x: Finding) => findings.push(x);
  const env = { taskRoot: ctx.taskRoot, repoDir: ctx.fileRepoDir };
  for (const it of index.items.values()) {
    const pack = index.packOf(it);
    if (!pack) continue;
    const fields = it.meta as unknown as Record<string, unknown>;
    for (const hit of fileReferencesOf(pack, fields, env)) {
      const where = hit.root === "repo" ? `repo '${hit.repo}'` : hit.root === "workspace" ? "the workspace" : "no resolvable root";
      switch (hit.state) {
        case "missing":
          f({
            severity: "warning",
            kind: "file_reference",
            item: it.meta.id,
            fix: `write '${hit.field}: ${hit.value}' pointing at a file that exists under ${where}`,
            message: `${it.meta.id} '${hit.field}' references '${hit.path}' — file missing under ${where}`,
          });
          break;
        case "unavailable":
          f({
            severity: "warning",
            kind: "file_reference",
            item: it.meta.id,
            fix: `clone the repo on this machine, or change '${hit.field}' to a resolvable root`,
            message: `${it.meta.id} '${hit.field}' references '${hit.path}' — repo '${hit.repo}' has no local checkout here (unavailable, not missing)`,
          });
          break;
        case "outside":
          f({
            severity: "warning",
            kind: "file_reference",
            item: it.meta.id,
            fix: `keep '${hit.field}' paths inside the declared root`,
            message: `${it.meta.id} '${hit.field}' references '${hit.path}' — path escapes its declared root; content is never exposed`,
          });
          break;
        case "undecided":
          f({
            severity: "warning",
            kind: "file_reference",
            item: it.meta.id,
            fix: `add a root qualifier ('@workspace', '@repo', '@<repo>') or leave the field empty`,
            message: `${it.meta.id} '${hit.field}' references '${hit.value}' — undecided root; not verified`,
          });
          break;
        case "ok":
          break;
      }
    }
  }
  return findings;
}

export function validate(index: Index, opts: ValidateOpts = {}): Finding[] {
  const ctx = scanCtx(index, opts);
  const findings: Finding[] = [];
  findings.push(...prefixFindings(index, ctx));
  for (const it of index.items.values()) findings.push(...itemLinkFindings(index, it, ctx));
  findings.push(...folderReferenceFindings(index));
  findings.push(...claimFindings(index, ctx));
  for (const it of index.items.values()) findings.push(...itemTargetFindings(it));
  findings.push(...cardinalityFindings(PACK, index));
  findings.push(...shapeFindings(index));
  findings.push(...typeFieldFindings(index));
  findings.push(...dateFieldFindings(index));
  findings.push(...resolveFindings(index));
  findings.push(...decisionAppsFindings(index));
  findings.push(...crossCuttingFindings(index));
  findings.push(...appDomainFindings(index));
  findings.push(...appSkillFindings(index));
  findings.push(...appLinkFindings(index));
  findings.push(...appOwnerFindings(index, opts));
  findings.push(...policyFindings(index));
  findings.push(...privacyFindings(index));
  findings.push(...validationRuleFindings(index.loadedPacks(), validationNodesOf(index)));
  findings.push(...twinItemFindings(index));
  findings.push(...derivedStatusFindings(index));
  findings.push(...fileReferenceFindings(index, ctx));
  for (const it of index.items.values()) findings.push(...simpleFindings(it, ctx));
  findings.push(...claimOverlapFindings(index, opts.roots));
  findings.push(...workspaceFindings(index, opts, ctx));
  return findings;
}

function itemOfDecision(item: string): string {
  try {
    return parseItemRef(item).id;
  } catch {
    return item;
  }
}

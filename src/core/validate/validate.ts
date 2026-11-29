import { isStale } from "../model/claim.js";
import { PACK, TIERS } from "../model/item.js";
import { relationRefs } from "../model/refs.js";
import { parseItemRef, parseTargetRef } from "../address/refs.js";
import { targetsOverlap, type Roots } from "../claims/claims.js";
import { depSatisfied, type Index, type IndexedItem } from "../index/index.js";
import { readdirSync, readFileSync, existsSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CONTEXT_MAX_LINES } from "../files/repo-context.js";
import { missingGitattributesLines } from "../files/gitattributes.js";
import { KERNEL_PHASES, phaseOf, taskFolderOf, typeFieldSpec, type Pack } from "../pack/index.js";
import { teHome } from "../config/config.js";
import { agentsMdStatus, agentsMdText } from "../files/template.js";

/** Plan-graph health check (DESIGN CR-0009). Feeds the human inbox + `te validate`. */

/**
 * The pack is the vocabulary (TE-0270 / B3): "started" means every
 * non-terminal status on a phase past the two pre-work phases (draft,
 * ready) in the kernel lifecycle — in_progress and in_review phases today,
 * with hold/waiting riding them as flags. "Finished" is the terminal set.
 * PACK is the model's single load — a fresh `loadPack()` here would pay a
 * second YAML parse on every process start.
 */
const PRE_WORK_PHASES: readonly string[] = KERNEL_PHASES.slice(0, 2);
const CLOSED_PHASE = KERNEL_PHASES[KERNEL_PHASES.length - 1];
const STARTED_STATUSES = new Set(
  PACK.statuses
    .filter((s) => !PACK.terminal.has(s.id) && !PRE_WORK_PHASES.includes(s.phase))
    .map((s) => s.id),
);
/** "finished well" — terminal statuses outside the closed phase (done today; dropped keeps the closed phase). */
const DONE_STATUSES = new Set(
  PACK.statuses.filter((s) => s.terminal === true && s.phase !== CLOSED_PHASE).map((s) => s.id),
);

export type Severity = "error" | "warning" | "info";

/** Who must act on a finding (TE-0347): the human decides, an agent fixes,
 *  or the daemon repairs it by itself (`te validate --repair`). */
export type FindingOwner = "human" | "agent" | "daemon";

/**
 * Every finding kind `te validate` can report (TE-0347) — a runtime list,
 * so the type derives from it and a new kind with no FINDING_FIXES entry
 * fails both typecheck and the "every kind has an owner and a fix" test.
 */
export const FINDING_KINDS = [
  "dangling_ref",
  "cycle",
  "done_with_open_deps",
  "started_on_open_dep",
  "duplicate_id",
  "invalid_frontmatter",
  "conflict_markers",
  "claim_on_missing",
  "claim_on_done",
  "overlapping_claims",
  "stale_claim",
  "dead_claim",
  "unsynced_claim",
  "bad_target",
  "playbook",
  "machine",
  "env",
  "check",
  "ops_probe",
  "cardinality",
  "type_field",
  "required_field",
  "unresolved_ref",
  "context_file",
  "review_models",
  "web_bundle",
  "gitattributes",
  // overlay mode (item-file tracking)
  "untracked_task_file",
  "missing_source",
  "duplicate_tag",
  "unknown_tag",
  "agents_md",
] as const;
export type FindingKind = (typeof FINDING_KINDS)[number];

export interface Finding {
  severity: Severity;
  kind: FindingKind;
  item?: string;
  path?: string;
  message: string;
  /** who must act (TE-0347) — enrichFinding fills it from FINDING_FIXES;
   *  a producer that sets its own owner keeps it */
  owner?: FindingOwner;
  /** one line — the command or the action that clears the finding */
  fix?: string;
}

/**
 * The kernel's fix table (TE-0347): one owner and one fix line per finding
 * kind. Kernel data about kernel kinds — a finding a pack rule creates
 * carries its own fix text from the pack, and enrichFinding never
 * overwrites it.
 */
export const FINDING_FIXES: Record<FindingKind, { owner: FindingOwner; fix: string }> = {
  dangling_ref: { owner: "human", fix: "remove the dead reference, or create the missing item" },
  cycle: { owner: "human", fix: "remove one reference on the cycle to break it" },
  done_with_open_deps: { owner: "human", fix: "reopen the item, or drop the unfinished dependencies" },
  started_on_open_dep: { owner: "human", fix: "check the work built on the reopened dependency" },
  duplicate_id: { owner: "human", fix: "give one of the items a different id" },
  invalid_frontmatter: { owner: "human", fix: "fix the file's frontmatter so it parses" },
  conflict_markers: { owner: "human", fix: "resolve the conflict markers in the file" },
  claim_on_missing: { owner: "human", fix: "release the claim — the item is gone" },
  claim_on_done: { owner: "daemon", fix: "te validate --repair removes the claim" },
  overlapping_claims: { owner: "human", fix: "release one of the overlapping claims" },
  stale_claim: { owner: "agent", fix: "take the item over with claim, or release the claim" },
  dead_claim: { owner: "agent", fix: "claim the item to take it over, or release the claim" },
  unsynced_claim: { owner: "daemon", fix: "te sync pushes the claim to the other machines" },
  bad_target: { owner: "human", fix: "fix or remove the target reference" },
  playbook: { owner: "human", fix: "fix the playbook file" },
  machine: { owner: "human", fix: "fix the machine record or workspace.yaml" },
  env: { owner: "human", fix: "fix the env file" },
  check: { owner: "agent", fix: "fix the item's ## Checks section" },
  ops_probe: { owner: "human", fix: "check the target host, then run te ops probe <target>" },
  cardinality: { owner: "human", fix: "remove the extra references, or change the pack's limit" },
  type_field: {
    owner: "daemon",
    fix: "te validate --repair drops an empty stray key on a done item; a human removes the rest",
  },
  required_field: { owner: "human", fix: "add the required field" },
  unresolved_ref: { owner: "human", fix: "fix the string so it names exactly one node" },
  context_file: { owner: "agent", fix: "trim the repo context card under the line limit" },
  review_models: { owner: "human", fix: "set review_models in workspace.yaml" },
  web_bundle: { owner: "daemon", fix: "run npm run build:web (or te restart) to rebuild the bundle" },
  gitattributes: { owner: "human", fix: "run te init again to add the missing lines" },
  untracked_task_file: { owner: "human", fix: "te import it, or add it to ignore" },
  missing_source: { owner: "human", fix: "restore the task file, or pull the plans" },
  duplicate_tag: { owner: "human", fix: "remove the te: line from the copy" },
  unknown_tag: { owner: "human", fix: "pull the plans, or remove the te: line" },
  agents_md: { owner: "agent", fix: "regenerate with te agents-md and write the file" },
};

/** Fill owner and fix from FINDING_FIXES where the producer left them unset (TE-0347). */
export function enrichFinding<T extends Finding>(f: T): T {
  const t = FINDING_FIXES[f.kind];
  if (!t) return f;
  if (f.owner === undefined) f.owner = t.owner;
  if (f.fix === undefined) f.fix = t.fix;
  return f;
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
      } else if (spec.min !== undefined && n < spec.min && phaseOf(pack, it.meta.status) !== draftPhase) {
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
export function typeFieldFindings(index: Index): Finding[] {
  const out: Finding[] = [];
  for (const it of index.items.values()) {
    const pack = index.packOf(it);
    if (!pack) continue;
    const { required } = typeFieldSpec(pack, it.meta.type);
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
    for (const fn of strayTypeFields(it, pack)) {
      out.push({
        severity: "warning",
        kind: "type_field",
        item: it.meta.id,
        path: it.path,
        message: `${it.meta.id} carries '${fn}' — outside type '${it.meta.type}' field set`,
      });
    }
  }
  return out;
}

/**
 * The stored keys a node carries outside its type's declared field set —
 * shared by the type_field finding and the repair list (TE-0347). A
 * glob-loaded document node answers against the keys its file stores
 * (TE-0325 / K-e): the kernel-filled plumbing (`type`, a derived `id`,
 * the empty list fields) never counts, and a field holding only its pack
 * default is the parser's fill, not stored data.
 */
function strayTypeFields(it: IndexedItem, pack: Pack): string[] {
  const { fields: set } = typeFieldSpec(pack, it.meta.type);
  if (!set) return [];
  const stored = it.meta as unknown as Record<string, unknown>;
  const keys = it.stored_fields ?? Object.keys(stored);
  const out: string[] = [];
  for (const fn of keys) {
    const v = stored[fn];
    if (v === undefined) continue;
    const spec = pack.fields[fn];
    if (spec?.default !== undefined && JSON.stringify(v) === JSON.stringify(spec.default)) continue;
    if (!set.has(fn)) out.push(fn);
  }
  return out;
}

/**
 * TE-0347: an "empty" stored value — a repair may drop the key without
 * losing anything the human wrote (false and 0 are values, not empty).
 */
function isEmptyStoredValue(v: unknown): boolean {
  return (
    v === null ||
    v === "" ||
    (Array.isArray(v) && v.length === 0) ||
    (typeof v === "object" && v !== null && !Array.isArray(v) && Object.keys(v).length === 0)
  );
}

/**
 * The type_field findings `te validate --repair` may fix by itself
 * (TE-0347): done items only, never document nodes (a pack document's
 * stray key is a human edit on the doc file), and only keys holding an
 * empty value — a non-empty stray key stays the human's call.
 */
export function typeFieldRepairs(index: Index): Array<{ item: string; path: string; field: string }> {
  const out: Array<{ item: string; path: string; field: string }> = [];
  for (const it of index.items.values()) {
    if (!DONE_STATUSES.has(it.meta.status) || it.stored_fields !== undefined) continue;
    const pack = index.packOf(it);
    if (!pack) continue;
    const stored = it.meta as unknown as Record<string, unknown>;
    for (const fn of strayTypeFields(it, pack)) {
      if (isEmptyStoredValue(stored[fn])) out.push({ item: it.meta.id, path: it.path, field: fn });
    }
  }
  return out;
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
    for (const [rel, entries] of Object.entries(it.resolved ?? {})) {
      for (const e of entries) {
        if (e.nodes.length === 0) {
          out.push({
            severity: "warning",
            kind: "unresolved_ref",
            item: it.meta.id,
            path: it.path,
            message: `${it.meta.id} '${rel}' string '${e.key}' resolves to no node`,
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

export function validate(index: Index, opts: ValidateOpts = {}): Finding[] {
  const findings: Finding[] = [];
  const now = opts.now ?? Date.now();
  const staleMs = opts.staleAfterMs ?? 86_400_000;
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

  for (const cycle of index.cycles) {
    f({
      severity: "error",
      kind: "cycle",
      item: cycle[0],
      message: `dependency cycle: ${cycle.join(" → ")}`,
    });
  }

  for (const it of index.items.values()) {
    const id = it.meta.id;
    for (const ref of [...it.meta.depends_on, ...(it.meta.parent ? [it.meta.parent] : []), ...it.meta.relates]) {
      let parsed;
      try {
        parsed = parseItemRef(ref);
      } catch {
        f({ severity: "error", kind: "dangling_ref", item: id, path: it.path, message: `bad reference '${ref}'` });
        continue;
      }
      if (parsed.workspace) continue; // cross-workspace refs checked with links loaded
      if (!index.items.has(parsed.id)) {
        f({
          severity: "warning",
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
  }

  for (const claim of index.claims.values()) {
    const it = index.items.get(claim.item);
    if (!it) {
      f({ severity: "error", kind: "claim_on_missing", item: claim.item, message: `claim on missing item ${claim.item} (${claim.holder})` });
    } else if (PACK.terminal.has(it.meta.status)) {
      f({ severity: "warning", kind: "claim_on_done", item: claim.item, message: `claim on ${it.meta.status} item ${claim.item}` });
    }
    if (claim.conflicted) {
      f({ severity: "error", kind: "overlapping_claims", item: claim.item, message: `claim conflicted after sync (${claim.holder} on ${claim.machine})` });
    } else if (isStale(claim, staleMs, now)) {
      f({ severity: "warning", kind: "stale_claim", item: claim.item, message: `claim by ${claim.holder} on ${claim.machine} is stale` });
    }
    if (claim.unsynced) {
      f({ severity: "info", kind: "unsynced_claim", item: claim.item, message: `claim ${claim.item} not yet pushed to other machines` });
    }
  }

  // targets that escape their resource root are dangerous — a rollback on
  // ssh would run rm -rf outside the declared path
  for (const it of index.items.values()) {
    for (const t of it.meta.targets ?? []) {
      try {
        parseTargetRef(t);
      } catch {
        f({ severity: "error", kind: "bad_target", item: it.meta.id, path: it.path, message: `${it.meta.id} target '${t}' is invalid or escapes the resource root` });
        continue;
      }
    }
  }

  // TE-0296 / C9: a cardinality violation arriving through sync — a
  // finding, never a silent rewrite
  for (const v of cardinalityFindings(PACK, index)) f(v);

  // TE-0308 / K2: a stored field outside its type's declared set, or a
  // required field the item lacks — the same report-only pattern
  for (const v of typeFieldFindings(index)) f(v);

  // TE-0327 / K-b: a resolve-relation string naming no node, or several —
  // a finding, never a silent pick, never a stored rewrite
  for (const v of resolveFindings(index)) f(v);

  const claims = [...index.claims.values()].filter((c) => !c.conflicted);
  for (let i = 0; i < claims.length; i++) {
    for (let j = i + 1; j < claims.length; j++) {
      const o = targetsOverlap(claims[i].targets, claims[j].targets, opts.roots);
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
  const agentsMdPath = join(taskFolderOf(index.plansDir), "AGENTS.md");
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

  // TE-0347: every finding leaves here naming its owner and its fix
  return findings.map(enrichFinding);
}

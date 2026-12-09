import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import YAML from "yaml";
import {
  expandTilde,
  findPlansDir,
  loadRegistry,
  projectEntries,
  superglobalEntry,
} from "../../core/config/config.js";
import { git, isRepo } from "../../resources/git/git.js";
import { kebab, loadMachines, machineFindings, splitFrontmatter } from "../../core/ops/machine.js";
import { parseTrans } from "../../core/ops/trans.js";

/**
 * `te superglobal import [--apply] [--choose <id>.<field>=<workspace>]` —
 * GLOBAL-WORKSPACE §5. Moves the machine facts every project workspace
 * holds into the one superglobal workspace and rewrites each project's
 * machines/*.machine.md as an overlay (id, apps, deploy edges, folders,
 * databases, project rules, tier/roles overrides). Dry run is the
 * default: it prints the differing fields and the plan, changes nothing.
 *
 * Choices are never picked silently: a superglobal field whose copies
 * disagree, or a machine-to-machine edge whose notes disagree, needs a
 * `--choose` answer (or an interactive pick under --apply).
 */

/* ------------------------------------------------------------------ *
 * field split — GLOBAL-WORKSPACE 3a. Mirrors the merge's own sets;    *
 * machine.ts keeps its copies private, so they live here too.          *
 * ------------------------------------------------------------------ */

/** superglobal fields a .machine.md may hold (runner lives only in .machine.local) */
const SUPERGLOBAL_FIELDS = [
  "aliases",
  "title",
  "host",
  "mount",
  "hostnames",
  "ip",
  "kind",
  "sys",
  "ssh",
  "listeners",
  "hardware",
  "handled_by",
] as const;

/** compared like the other superglobal fields, but a project overlay may override them (3a) */
const OVERRIDE_FIELDS = ["tier", "roles"] as const;

/** fields only an overlay may hold */
const OVERLAY_FIELDS = ["apps", "folders", "databases"] as const;

const DEPLOY_EDGE = "deploy";

const edgeKindOf = (e: unknown): string =>
  e !== null && typeof e === "object" ? String((e as Record<string, unknown>).kind ?? "") : "";
const edgeToOf = (e: unknown): string =>
  e !== null && typeof e === "object" ? String((e as Record<string, unknown>).to ?? "") : "";

/** stable JSON — object keys sorted, so value comparison ignores key order */
function canon(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (Array.isArray(v)) return `[${v.map(canon).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canon(o[k])}`)
    .join(",")}}`;
}

/** recursive merge — the same rule machine.ts's deepMerge plays by */
function deepMerge(base: unknown, over: unknown): unknown {
  if (over === undefined) return base;
  if (Array.isArray(over) || typeof over !== "object" || over === null) return over;
  if (typeof base !== "object" || base === null || Array.isArray(base)) return over;
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(over as Record<string, unknown>)) out[k] = deepMerge(out[k], v);
  return out;
}

const asObj = (v: unknown): Record<string, unknown> | undefined =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

const asList = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/* ------------------------------------------------------------------ *
 * collection — read every workspace's machines/ the old way (§5.2).   *
 * ------------------------------------------------------------------ */

interface MachineCopy {
  /** registry name of the workspace this copy lives in */
  ws: string;
  root: string;
  isSuper: boolean;
  /** the workspace already ran the import — this copy is an overlay, not a full record */
  merged: boolean;
  /** workspace-relative path of the .machine.md — "" for a .machine.local-only record */
  rel: string;
  /** absolute path of the .machine.md */
  file?: string;
  fm: Record<string, unknown>;
  body: string;
  /** absolute .machine.local path + parsed content, when present */
  localFile?: string;
  local?: Record<string, unknown>;
}

interface WorkspaceFiles {
  ws: string;
  root: string;
  plansDir: string;
  isSuper: boolean;
  copies: Map<string, MachineCopy[]>;
  /** id → absolute .agents.md path */
  agents: Map<string, string>;
  /** id → absolute .machine.trans.md path */
  trans: Map<string, string>;
}

function readMachinesDir(
  ws: string,
  root: string,
  plansDir: string,
  isSuper: boolean,
): WorkspaceFiles {
  const out: WorkspaceFiles = {
    ws,
    root,
    plansDir,
    isSuper,
    copies: new Map(),
    agents: new Map(),
    trans: new Map(),
  };
  const dir = join(root, "machines");
  if (!existsSync(dir)) return out;
  let merged = false;
  try {
    const wy = asObj(YAML.parse(readFileSync(join(plansDir, "workspace.yaml"), "utf8")));
    merged = wy?.machine_merge === true;
  } catch {
    /* no readable workspace.yaml — treat every copy as a full record */
  }
  const ensureCopy = (id: string): MachineCopy => {
    let list = out.copies.get(id);
    if (!list) out.copies.set(id, (list = []));
    // one machine record per workspace — a stray second file merges into it
    let c = list.find((x) => x.ws === ws);
    if (!c) {
      c = { ws, root, isSuper, merged, rel: "", fm: {}, body: "" };
      list.push(c);
    }
    return c;
  };
  const readLocal = (abs: string): Record<string, unknown> => {
    try {
      return asObj(YAML.parse(readFileSync(abs, "utf8"))) ?? {};
    } catch {
      return {};
    }
  };
  for (const name of readdirSync(dir).sort()) {
    const abs = join(dir, name);
    if (name.endsWith(".machine.local")) {
      const id = kebab(name.slice(0, -".machine.local".length));
      const c = ensureCopy(id);
      if (c.localFile === undefined) {
        c.localFile = abs;
        c.local = readLocal(abs);
      }
      continue;
    }
    if (name.endsWith(".machine.trans.md")) {
      out.trans.set(kebab(name.slice(0, -".machine.trans.md".length)), abs);
      continue;
    }
    if (name.endsWith(".agents.md")) {
      out.agents.set(kebab(name.slice(0, -".agents.md".length)), abs);
      continue;
    }
    if (!name.endsWith(".machine.md")) continue;
    const fileId = name.slice(0, -".machine.md".length);
    let fm: Record<string, unknown> = {};
    let body = "";
    try {
      const { fm: parsed, body: b } = splitFrontmatter(readFileSync(abs, "utf8"), name);
      fm = asObj(parsed) ?? {};
      body = b;
    } catch {
      /* an unparseable file still groups under its file id — validate reports it */
    }
    const id = kebab(String(fm.id ?? fileId));
    const c = ensureCopy(id);
    c.file = abs;
    c.rel = `machines/${name}`;
    c.fm = fm;
    c.body = body;
    const localAbs = join(dir, `${fileId}.machine.local`);
    if (existsSync(localAbs) && c.localFile === undefined) {
      c.localFile = localAbs;
      c.local = readLocal(localAbs);
    }
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * the plan — per machine id, what the base and each overlay become.   *
 * ------------------------------------------------------------------ */

interface ChoiceSpec {
  /** `<id>.<field>` or `<id>.edge.<kind>.<to>` or `<id>.body` */
  key: string;
  id: string;
  label: string;
  /** workspace name → the value that copy asserts */
  options: Map<string, unknown>;
}

interface MachinePlan {
  id: string;
  copies: MachineCopy[];
  /** base .machine.md frontmatter fields, resolved */
  baseFm: Record<string, unknown>;
  baseBody: string;
  /** per project copy: the overlay frontmatter to write */
  overlays: Map<MachineCopy, Record<string, unknown>>;
  /** project copies whose .machine.md should be deleted (only an id left, no body) */
  deleteOverlay: Set<MachineCopy>;
  /** project copies whose .machine.local keeps only overlay-side keys */
  keepLocal: Map<MachineCopy, Record<string, unknown>>;
  /** a copy asserted runner — lands in the superglobal .machine.local */
  runner: boolean;
  choices: ChoiceSpec[];
}

const FIELD_ORDER = [
  "id",
  "aliases",
  "title",
  "host",
  "mount",
  "hostnames",
  "ip",
  "kind",
  "sys",
  "ssh",
  "listeners",
  "hardware",
  "handled_by",
  "tier",
  "roles",
  "rules",
  "edges",
];

function orderFm(fm: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of FIELD_ORDER) if (fm[k] !== undefined) out[k] = fm[k];
  for (const k of Object.keys(fm)) if (!(k in out)) out[k] = fm[k];
  return out;
}

function preview(v: unknown): string {
  const s = typeof v === "string" ? v : canon(v);
  return s.length > 60 ? `${s.slice(0, 57)}…` : s;
}

/**
 * Build the per-id plan. `choices` maps `<id>.<field>` → workspace name.
 * Unresolved choices stay in plan.choices for the caller to print or ask.
 */
function planMachine(id: string, copies: MachineCopy[], choices: Map<string, string>): MachinePlan {
  const plan: MachinePlan = {
    id,
    copies,
    baseFm: {},
    baseBody: "",
    overlays: new Map(),
    deleteOverlay: new Set(),
    keepLocal: new Map(),
    runner: false,
    choices: [],
  };
  const projectCopies = copies.filter((c) => !c.isSuper);
  // full records only — a merged overlay's superglobal fields are dead data
  // (the merge reads overlay tier/roles/rules/apps, never host/title/…)
  const claimCopies = copies.filter((c) => !c.merged);
  const allCopies = copies;
  const pending = new Map<string, ChoiceSpec>();

  /* -- scalar / object superglobal fields -- */
  const resolved = new Map<string, unknown>(); // field → chosen value
  const fields = [...SUPERGLOBAL_FIELDS, ...OVERRIDE_FIELDS];
  for (const field of fields) {
    // distinct asserted values across every full copy (project + existing super base)
    const byCanon = new Map<string, { value: unknown; ws: string }>();
    for (const c of claimCopies) {
      const v = c.fm[field];
      if (v === undefined) continue;
      const k = canon(v);
      if (!byCanon.has(k)) byCanon.set(k, { value: v, ws: c.ws });
    }
    if (byCanon.size === 0) continue;
    if (byCanon.size === 1) {
      resolved.set(field, [...byCanon.values()][0].value);
      continue;
    }
    // a choice: --choose <id>.<field>=<ws> picks that copy's value
    const key = `${id}.${field}`;
    const options = new Map<string, unknown>();
    for (const c of claimCopies) {
      const v = c.fm[field];
      if (v !== undefined && !options.has(c.ws)) options.set(c.ws, v);
    }
    const chosenWs = choices.get(key);
    const hit = chosenWs === undefined ? undefined : claimCopies.find((c) => c.ws === chosenWs && c.fm[field] !== undefined);
    if (hit) resolved.set(field, hit.fm[field]);
    else pending.set(key, { key, id, label: field, options });
  }

  /* -- machine-to-machine edges (§5.4): union of non-deploy edges, deduped
        by kind + to; a same kind+to with different content is a choice -- */
  interface EdgeGroup {
    kind: string;
    to: string;
    variants: Map<string, { edge: Record<string, unknown>; ws: string }>;
    order: number;
  }
  const groups = new Map<string, EdgeGroup>();
  let order = 0;
  for (const c of allCopies) {
    for (const e of asList(c.fm.edges)) {
      const eo = asObj(e);
      if (!eo || edgeKindOf(eo) === DEPLOY_EDGE) continue;
      const kind = edgeKindOf(eo);
      const to = edgeToOf(eo);
      const gk = `${kind}${to}`;
      let g = groups.get(gk);
      if (!g) groups.set(gk, (g = { kind, to, variants: new Map(), order: order++ }));
      const ck = canon(eo);
      if (!g.variants.has(ck)) g.variants.set(ck, { edge: eo, ws: c.ws });
    }
  }
  const baseEdges: Record<string, unknown>[] = [];
  for (const g of [...groups.values()].sort((a, b) => a.order - b.order)) {
    if (g.variants.size === 1) {
      baseEdges.push([...g.variants.values()][0].edge);
      continue;
    }
    const key = `${id}.edge.${g.kind}.${g.to}`;
    const options = new Map<string, unknown>();
    for (const v of g.variants.values()) if (!options.has(v.ws)) options.set(v.ws, v.edge);
    const chosenWs = choices.get(key);
    const hit = chosenWs === undefined ? undefined : [...g.variants.values()].find((v) => v.ws === chosenWs);
    if (hit) baseEdges.push(hit.edge);
    else pending.set(key, { key, id, label: `edge ${g.kind} → ${g.to}`, options });
  }

  /* -- rules: a rule every project copy carries becomes a base rule (3d),
        and rules the superglobal base already holds stay asserted — a rerun
        must never drop them just because the rewritten overlays no longer
        repeat them. The rest stay in their own overlay -- */
  const ruleSet = (c: MachineCopy) => asList(c.fm.rules).map(String);
  const projectRuleLists = projectCopies.map(ruleSet);
  const commonProjects = projectRuleLists.length
    ? projectRuleLists.reduce((acc, r) => acc.filter((x) => r.includes(x)))
    : [];
  const baseRules = [...new Set([...copies.filter((c) => c.isSuper).flatMap(ruleSet), ...commonProjects])];
  const sharedSet = new Set(baseRules);

  /* -- tier/roles: the chosen base value; an overlay keeps its own value
        whenever it differs from the base default (3c) -- */
  const effectiveTier = (c: MachineCopy) => (c.fm.tier === undefined ? "dev" : String(c.fm.tier));
  const effectiveRoles = (c: MachineCopy) => canon(c.fm.roles ?? []);
  const baseTier = resolved.get("tier");
  const baseRoles = resolved.get("roles");
  const baseTierEff = baseTier === undefined ? "dev" : String(baseTier);
  const baseRolesEff = canon(baseRoles ?? []);

  /* -- body for the notes: --choose wins, else the superglobal base's own
        body is asserted, else the longest full-record body -- */
  const bodyKey = `${id}.body`;
  const bodyOptions = new Map<string, unknown>();
  for (const c of allCopies) if (!bodyOptions.has(c.ws)) bodyOptions.set(c.ws, c.body);
  const chosenBodyWs = choices.get(bodyKey);
  const bodyCopy =
    (chosenBodyWs === undefined ? undefined : allCopies.find((c) => c.ws === chosenBodyWs)) ??
    [...claimCopies].sort((a, b) => b.body.trim().length - a.body.trim().length)[0];
  const bodyText = (bodyCopy?.body ?? "").trimEnd();
  plan.baseBody = bodyText ? `${bodyText}\n` : "";
  if (chosenBodyWs !== undefined && !allCopies.some((c) => c.ws === chosenBodyWs)) {
    pending.set(bodyKey, { key: bodyKey, id, label: "body (notes)", options: bodyOptions });
  }

  /* -- assemble the base frontmatter -- */
  const baseFm: Record<string, unknown> = { id };
  for (const [k, v] of resolved) baseFm[k] = v;
  if (baseRules.length) baseFm.rules = baseRules;
  if (baseEdges.length) baseFm.edges = baseEdges;
  // `runner` is per-computer — it never lands in the shared file (3c)
  plan.baseFm = orderFm(baseFm);
  plan.choices = [...pending.values()];

  /* -- overlays: one per project copy -- */
  for (const c of projectCopies) {
    const fm: Record<string, unknown> = { id };
    for (const f of OVERLAY_FIELDS) {
      const v = c.fm[f];
      if (v === undefined) continue;
      if (Array.isArray(v) && v.length) fm[f] = v;
    }
    const ownRules = asList(c.fm.rules).map(String).filter((r) => !sharedSet.has(r));
    if (ownRules.length) fm.rules = ownRules;
    // keep the copy's tier/roles only when they differ from the base default —
    // an implicit "dev"/[] a base override would otherwise flip counts too.
    // A merged overlay keeps only an explicit value: absent means inherit the
    // base, so a rerun must not stamp "dev" over a base that chose "prod".
    const tierKeep = c.merged
      ? c.fm.tier === undefined
        ? undefined
        : String(c.fm.tier)
      : effectiveTier(c);
    if (tierKeep !== undefined && tierKeep !== baseTierEff) fm.tier = tierKeep;
    const rolesKeep = c.merged
      ? c.fm.roles === undefined
        ? undefined
        : canon(c.fm.roles)
      : effectiveRoles(c);
    if (rolesKeep !== undefined && rolesKeep !== baseRolesEff) fm.roles = asList(c.fm.roles);
    const deploy = asList(c.fm.edges).filter((e) => edgeKindOf(e) === DEPLOY_EDGE);
    if (deploy.length) fm.edges = deploy;
    const hasFields = Object.keys(fm).some((k) => k !== "id");
    // a body identical to the base's adds nothing — the merge concatenates
    // base and overlay bodies, so keeping it would print the notes twice
    const hasBody = c.body.trim().length > 0 && c.body.trimEnd() !== bodyText;
    plan.overlays.set(c, orderFm(fm));
    if (!hasFields && !hasBody) plan.deleteOverlay.add(c);
  }

  /* -- .machine.local split (4d): superglobal keys move to the superglobal
        workspace's own .machine.local; overlay keys and env stay -- */
  for (const c of projectCopies) {
    if (!c.localFile || !c.local) continue;
    const keep = splitLocalKeys(c.local).keepPart;
    if (Object.keys(keep).length) plan.keepLocal.set(c, keep);
  }
  for (const c of allCopies) {
    if (!c.local) continue;
    if (c.fm.runner === true || c.local.runner === true) plan.runner = true;
  }
  return plan;
}

/* ------------------------------------------------------------------ *
 * trans files — ad hoc lines move to the superglobal file, job lines *
 * stay in the project (4e).                                           *
 * ------------------------------------------------------------------ */

const TRANS_HEAD = (id: string) =>
  `# ${id} — activity log\n\nWhat happened to this machine, in order. Ad-hoc changes (\`te machines trans\`)\nand the ops jobs that name a target on it. Append-only.\n`;

function transBlock(e: { ts: string; kind: string; actor: string; job?: string; text: string }): string {
  const head =
    e.kind === "job" ? `### ${e.ts} · job ${e.job} · ${e.actor}` : `### ${e.ts} · adhoc · ${e.actor}`;
  return `\n${head}\n${e.text}\n`;
}

/* ------------------------------------------------------------------ *
 * git helpers — the uncommitted precondition and the per-repo commit. *
 * ------------------------------------------------------------------ */

async function repoTop(dir: string): Promise<string | undefined> {
  try {
    return (await git(dir, ["rev-parse", "--show-toplevel"])).trim() || undefined;
  } catch {
    return undefined;
  }
}

/** repo-relative scope covering the whole workspace dir inside the repo —
 *  machines/, .teamengage/ and the task files at its root all count */
function repoScopes(repo: string, wsRoot: string): string[] {
  const rel = relative(repo, wsRoot);
  if (rel === "") return ["."];
  if (rel.startsWith("..")) return [];
  return [rel];
}

async function dirtyInRepo(repo: string, scopes: string[]): Promise<string[]> {
  if (!scopes.length) return [];
  const out = await git(repo, ["status", "--porcelain", "--untracked-files=all", "--", ...scopes]).catch(() => "");
  return out.split("\n").filter(Boolean);
}

/* ------------------------------------------------------------------ *
 * the command                                                        *
 * ------------------------------------------------------------------ */

const opts = (args: string[], n: string) => {
  const out: string[] = [];
  args.forEach((a, i) => {
    if (a === n && args[i + 1] !== undefined) out.push(args[i + 1]);
  });
  return out;
};

export async function superglobalCmd(args: string[], home?: string): Promise<number> {
  const sub = args[0]?.toLowerCase();
  if (sub === "import") return superglobalImport(args.slice(1), home);
  if (sub === undefined || sub === "--help" || sub === "-h") {
    process.stdout.write(
      "te superglobal import [--apply] [--choose <id>.<field>=<workspace>] [--json]\n" +
        "  merges every project's machines/ into the superglobal workspace — dry run unless --apply\n",
    );
    return 0;
  }
  process.stderr.write(`te superglobal: unknown command '${args[0]}'\n`);
  return 2;
}

async function superglobalImport(args: string[], home?: string): Promise<number> {
  const apply = args.includes("--apply");
  const json = args.includes("--json");
  const choices = new Map<string, string>();
  for (const raw of opts(args, "--choose")) {
    const eq = raw.indexOf("=");
    if (eq === -1) {
      process.stderr.write(`te superglobal import: --choose wants <id>.<field>=<workspace>, got '${raw}'\n`);
      return 2;
    }
    choices.set(raw.slice(0, eq).trim().toLowerCase(), raw.slice(eq + 1).trim());
  }

  const registry = loadRegistry(home);
  const sg = superglobalEntry(registry);
  if (!sg) {
    process.stderr.write("te superglobal import: no superglobal workspace registered — run te init --superglobal first\n");
    return 1;
  }
  const [sgName, sgEntry] = sg;
  const sgRoot = resolve(expandTilde(sgEntry.root, home));

  // collect every workspace's machines/ the old way — never through the merge
  const workspaces: WorkspaceFiles[] = [];
  for (const [name, entry] of projectEntries(registry)) {
    const root = resolve(expandTilde(entry.root, home));
    let plansDir: string;
    try {
      plansDir = findPlansDir(root);
    } catch {
      continue; // a broken workspace is a daemon load finding, not an import blocker
    }
    workspaces.push(readMachinesDir(name, root, plansDir, false));
  }
  let sgPlans: string;
  try {
    sgPlans = findPlansDir(sgRoot);
  } catch {
    sgPlans = sgRoot;
  }
  const sgFiles = readMachinesDir(sgName, sgRoot, sgPlans, true);
  workspaces.push(sgFiles);

  // every id across every workspace — superglobal copies join the pool so a
  // rerun after a stopped --apply never loses fields already moved (§5.2)
  const byId = new Map<string, MachineCopy[]>();
  for (const wf of workspaces) {
    for (const [id, copies] of wf.copies) {
      byId.set(id, [...(byId.get(id) ?? []), ...copies]);
    }
  }
  const plans = [...byId.entries()]
    .map(([id, copies]) => planMachine(id, copies, choices))
    .sort((a, b) => a.id.localeCompare(b.id));
  const unresolved = plans.flatMap((p) => p.choices);

  /* -- precondition (§5.1): no uncommitted changes in any plans repo involved -- */
  const involved = workspaces.filter(
    (x) => x.isSuper || x.copies.size > 0 || x.agents.size > 0 || x.trans.size > 0,
  );
  const repos = new Map<string, Set<string>>();
  for (const x of involved) {
    const repo = (await repoTop(x.root)) ?? (await repoTop(x.plansDir));
    if (!repo || !(await isRepo(repo))) continue;
    if (!repos.has(repo)) repos.set(repo, new Set());
    for (const s of repoScopes(repo, x.root)) repos.get(repo)!.add(s);
  }
  const dirty: string[] = [];
  for (const [repo, scopes] of repos) {
    for (const line of await dirtyInRepo(repo, [...scopes])) dirty.push(`${repo}: ${line}`);
  }

  if (json) {
    process.stdout.write(
      JSON.stringify(
        {
          apply,
          superglobal: sgName,
          dirty,
          unresolved: unresolved.map((c) => ({
            key: c.key,
            id: c.id,
            label: c.label,
            options: [...c.options.keys()],
          })),
          machines: plans.map((p) => ({
            id: p.id,
            copies: p.copies.map((c) => `${c.ws}${c.isSuper ? " (base)" : ""}`),
            base: p.baseFm,
            overlays: p.copies
              .filter((c) => !c.isSuper)
              .map((c) => ({
                ws: c.ws,
                fm: p.overlays.get(c),
                delete: p.deleteOverlay.has(c),
              })),
          })),
        },
        null,
        2,
      ) + "\n",
    );
    return dirty.length ? 1 : 0;
  }

  const w = (s: string) => process.stdout.write(s + "\n");
  w(`superglobal import — ${apply ? "apply" : "dry run (nothing is written; pass --apply)"}`);
  w(`superglobal workspace: ${sgName} (${sgRoot})`);
  for (const p of plans) {
    const copies = p.copies.map((c) => `${c.ws}${c.isSuper ? " (base)" : ""}`).join(", ");
    w(`\n${p.id}: copies in ${copies}`);
    for (const c of p.choices) {
      const optsShown = [...c.options.entries()].map(([ws, v]) => `${ws}=${preview(v)}`).join("  |  ");
      w(`  ? ${c.key} — ${c.label} differs: ${optsShown}`);
    }
    if (!p.choices.length) {
      const bits = Object.keys(p.baseFm).filter((k) => k !== "id");
      w(`  base: ${bits.length ? bits.join(", ") : "id only"}`);
    }
    for (const c of p.copies.filter((x) => !x.isSuper)) {
      const fm = p.overlays.get(c);
      const keys = fm ? Object.keys(fm).filter((k) => k !== "id") : [];
      const verb = p.deleteOverlay.has(c)
        ? "delete (only an id left)"
        : keys.length
          ? `overlay keeps ${keys.join(", ")}`
          : "overlay keeps body only";
      w(`  ${c.ws}: ${verb}`);
    }
  }
  if (dirty.length) {
    w("\nrefused — uncommitted changes in a plans repo involved:");
    for (const d of dirty) w(`  ${d}`);
    w("commit or stash them first — the import rewrites tracked files");
    return 1;
  }
  if (unresolved.length && !apply) {
    w("\nchoices needed — re-run with --choose <id>.<field>=<workspace> (or --apply to pick interactively)");
    return 0;
  }
  if (!apply) return 0;

  // interactive pick for anything --choose did not answer
  if (unresolved.length) {
    if (!process.stdin.isTTY) {
      process.stderr.write(
        "te superglobal import: choices needed but no terminal — pass --choose <id>.<field>=<workspace>\n",
      );
      for (const c of unresolved) process.stderr.write(`  ${c.key} — options: ${[...c.options.keys()].join(", ")}\n`);
      return 1;
    }
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    try {
      for (const c of unresolved) {
        const names = [...c.options.keys()];
        const hint = names.map((n, i) => `${i + 1}) ${n}`).join("  ");
        for (;;) {
          const ans = (await rl.question(`${c.key} (${c.label}) — pick ${hint}: `)).trim();
          const pick = /^\d+$/.test(ans)
            ? names[Number(ans) - 1]
            : names.find((n) => n.toLowerCase() === ans.toLowerCase());
          if (pick !== undefined) {
            choices.set(c.key, pick);
            break;
          }
          process.stderr.write(`  not one of: ${names.join(", ")}\n`);
        }
      }
    } finally {
      rl.close();
    }
  }

  // rebuild every plan once all choices are answered
  const finalPlans = unresolved.length
    ? [...byId.entries()]
        .map(([id, copies]) => planMachine(id, copies, choices))
        .sort((a, b) => a.id.localeCompare(b.id))
    : plans;
  const stillOpen = finalPlans.flatMap((p) => p.choices);
  if (stillOpen.length) {
    for (const c of stillOpen) {
      process.stderr.write(`te superglobal import: unresolved ${c.key} — options: ${[...c.options.keys()].join(", ")}\n`);
    }
    return 1;
  }

  /* -- write the superglobal bases, locals, overlays, trans, flags -- */
  const sgMachinesDir = join(sgRoot, "machines");
  mkdirSync(sgMachinesDir, { recursive: true });
  const track = new Map<string, { repo: string; paths: Set<string> }>();
  const trackPath = async (absDir: string, absFile: string) => {
    const repo = await repoTop(absDir);
    if (!repo) return;
    const rel = relative(repo, absFile);
    if (rel.startsWith("..")) return;
    if (!track.has(repo)) track.set(repo, { repo, paths: new Set() });
    track.get(repo)!.paths.add(rel);
  };
  for (const p of finalPlans) {
    // base .machine.md — superglobal fields, base edges, shared rules, chosen body
    const basePath = join(sgMachinesDir, `${p.id}.machine.md`);
    writeFileSync(basePath, `---\n${YAML.stringify(p.baseFm).trimEnd()}\n---\n${p.baseBody}`);
    await trackPath(sgRoot, basePath);

    // superglobal .machine.local — project copies' superglobal overrides first,
    // the existing super local last so this machine's own record wins
    const localParts: Record<string, unknown>[] = [];
    for (const c of p.copies) {
      if (c.isSuper || !c.local) continue;
      const { superPart } = splitLocalKeys(c.local);
      if (Object.keys(superPart).length) localParts.push(superPart);
    }
    for (const c of p.copies) {
      if (!c.isSuper || !c.localFile) continue;
      localParts.push(c.local ?? {});
    }
    const mergedLocal = localParts.reduce<Record<string, unknown>>(
      (acc, part) => deepMerge(acc, part) as Record<string, unknown>,
      {},
    );
    if (p.runner) mergedLocal.runner = true;
    const localPath = join(sgMachinesDir, `${p.id}.machine.local`);
    if (Object.keys(mergedLocal).length) writeFileSync(localPath, YAML.stringify(mergedLocal));
    else rmSync(localPath, { force: true });
    // .local is git-ignored — nothing to track
  }

  for (const wf of workspaces) {
    if (wf.isSuper) continue;
    let migrated = false;
    for (const [id, copies] of wf.copies) {
      const plan = finalPlans.find((p) => p.id === id)!;
      for (const c of copies) {
        if (c.isSuper) continue;
        migrated = true;
        if (c.file) {
          if (plan.deleteOverlay.has(c)) {
            rmSync(c.file, { force: true });
            await trackPath(wf.root, c.file);
          } else {
            const fm = plan.overlays.get(c) ?? { id };
            const own = c.body.trimEnd();
            const body = own === plan.baseBody.trimEnd() ? "" : own;
            const text = `---\n${YAML.stringify(orderFm(fm)).trimEnd()}\n---\n${body ? `${body}\n` : ""}`;
            writeFileSync(c.file, text);
            await trackPath(wf.root, c.file);
          }
        }
        if (c.localFile && c.local) {
          const keep = plan.keepLocal.get(c);
          if (keep === undefined) rmSync(c.localFile, { force: true });
          else writeFileSync(c.localFile, YAML.stringify(keep));
          // .local is git-ignored — nothing to track
        }
      }
    }
    // .agents.md: move to the superglobal workspace when it has none (§4f)
    for (const [id, agentsPath] of wf.agents) {
      const target = join(sgMachinesDir, `${id}.agents.md`);
      if (!existsSync(target)) {
        writeFileSync(target, readFileSync(agentsPath, "utf8"));
        rmSync(agentsPath, { force: true });
        await trackPath(sgRoot, target);
        await trackPath(wf.root, agentsPath);
      } else {
        w(`note: ${wf.ws} and ${sgName} both have ${id}.agents.md — kept both; merge by hand`);
      }
    }
    // trans: ad hoc lines to the superglobal file, job lines stay (§4e)
    for (const [id, transPath] of wf.trans) {
      let entries: ReturnType<typeof parseTrans> = [];
      try {
        entries = parseTrans(readFileSync(transPath, "utf8"));
      } catch {
        continue;
      }
      const adhoc = entries.filter((e) => e.kind === "adhoc");
      const jobs = entries.filter((e) => e.kind === "job");
      if (adhoc.length) {
        const sgTrans = join(sgMachinesDir, `${id}.machine.trans.md`);
        const prev = existsSync(sgTrans) ? readFileSync(sgTrans, "utf8").replace(/\s*$/, "\n") : TRANS_HEAD(id);
        writeFileSync(sgTrans, prev + adhoc.map(transBlock).join(""));
        await trackPath(sgRoot, sgTrans);
      }
      if (jobs.length) {
        writeFileSync(transPath, TRANS_HEAD(id) + jobs.map(transBlock).join(""));
        await trackPath(wf.root, transPath);
      } else {
        rmSync(transPath, { force: true });
        await trackPath(wf.root, transPath);
      }
    }
    // machine_merge: true in the project's workspace.yaml — surgical text edit,
    // the file's comments survive (§3f)
    if (migrated) {
      const wy = join(wf.plansDir, "workspace.yaml");
      if (existsSync(wy)) {
        const text = readFileSync(wy, "utf8");
        const next = /^machine_merge:.*$/m.test(text)
          ? text.replace(/^machine_merge:.*$/m, "machine_merge: true")
          : `${text.replace(/\s*$/, "\n")}machine_merge: true\n`;
        if (next !== text) {
          writeFileSync(wy, next);
          await trackPath(wf.root, wy);
        }
      }
    }
  }

  /* -- self-check (§5.8): the merged view must show no machine findings -- */
  const findings: string[] = [];
  for (const x of involved) {
    for (const f of machineFindings(loadMachines(x.root, { home }))) {
      if (f.kind.startsWith("ops_machine")) findings.push(`${x.ws}: ${f.severity} ${f.path ?? ""} ${f.message}`);
    }
  }
  if (findings.length) {
    w("\nvalidate findings after the rewrite — NOT committed:");
    for (const f of findings) w(`  ${f}`);
    return 1;
  }

  /* -- one commit per touched repo; never push -- */
  const commits: string[] = [];
  for (const { repo, paths } of track.values()) {
    if (!paths.size) continue;
    const dirtyNow = await dirtyInRepo(repo, [...paths]);
    if (!dirtyNow.length) continue;
    const rel = [...paths];
    await git(repo, ["add", "--", ...rel]);
    try {
      await git(repo, ["commit", "-m", `te: superglobal import — ${finalPlans.map((p) => p.id).join(", ")}`]);
      commits.push(`${repo} (${rel.length} file(s))`);
    } catch (e) {
      w(`! commit failed in ${repo}: ${(e as Error).message.split("\n")[0]} — changes left uncommitted`);
    }
  }
  w(`\nimported ${finalPlans.length} machine(s) into ${sgName}`);
  for (const c of commits) w(`  committed ${c}`);
  if (!commits.length) w("  nothing to commit — every repo was already clean");
  w("not pushed — te sync or the human pushes");
  return 0;
}

/** the .machine.local keys that belong to the superglobal side (4d) */
const LOCAL_MOVE = new Set([...SUPERGLOBAL_FIELDS, "runner"]);

function splitLocalKeys(local: Record<string, unknown>): { superPart: Record<string, unknown>; keepPart: Record<string, unknown> } {
  const superPart: Record<string, unknown> = {};
  const keepPart: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(local)) {
    if (k === "edges" && Array.isArray(v)) {
      const keepEdges = v.filter((e) => edgeKindOf(e) === DEPLOY_EDGE);
      const superEdges = v.filter((e) => edgeKindOf(e) !== DEPLOY_EDGE);
      if (keepEdges.length) keepPart.edges = keepEdges;
      if (superEdges.length) superPart.edges = [...asList(superPart.edges), ...superEdges];
      continue;
    }
    if (LOCAL_MOVE.has(k)) superPart[k] = v;
    else keepPart[k] = v;
  }
  return { superPart, keepPart };
}

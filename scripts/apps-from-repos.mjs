#!/usr/bin/env node
/**
 * scripts/apps-from-repos.mjs — generate apps/*.app.md from the workspace
 * repos (TE-0330).
 *
 * Hand-written App data goes stale; this scans the workspace's `repos:`
 * globs (the same list `te sync` uses) and writes one `apps/<id>.app.md`
 * per repo with:
 *   - id, repo, title, status, kind (guessed from the repo layout),
 *   - aliases (module config names, binary names, package names, the
 *     droneengage_* → de_* swap, deployment names whose probe or install
 *     path points at the repo),
 *   - domains (matched against the workspace `domains:` keywords),
 *   - uses (a vendored de_common / droneengage_server_common link),
 *   - a generated "## On machines" block listing the machines and targets
 *     that name the App.
 *
 * Every `targets.<t>.app` string and every `apps[].name` in
 * machines/*.machine.md must resolve to exactly one App. A name that the
 * scan cannot place gets a placeholder App document the human can fold
 * into another App's aliases — no name is left dangling.
 *
 * Workspace-specific names the scan cannot guess (renames, planned
 * repos, deploy names with no path hint) go in `apps/aliases.yaml` —
 * plain data the human reviews like any App file:
 *
 *   aliases:                     # force name → App
 *     de_wiki: droneengage_ap_wiki
 *   apps:                        # extra App docs (repo not in the globs)
 *     droneengage_yolo_ai_generic: {kind: module, repo: droneengage_yolo_ai_generic}
 *
 * A second run keeps a field the human changed: each file carries a
 * `apps-from-repos-state` marker with the last generated values; a field
 * equal to its generated baseline is regenerated, a different field is
 * kept. Only the block between `apps-from-repos:begin`/`end` markers is
 * rewritten — all other body text is left alone.
 *
 *   node scripts/apps-from-repos.mjs --root <task-folder> [--dry]
 *
 * --dry prints the report without writing. The report lists every App
 * written, every placeholder created, every deployment name that still
 * resolves to zero or several Apps, and the `**Touches:**` prefixes of
 * open items that resolve to no App (for the task's Notes).
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { Buffer } from "node:buffer";
import console from "node:console";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import YAML from "yaml";

const HERE = dirname(fileURLToPath(import.meta.url)); // scripts/

// ---------- args ----------

const argv = process.argv.slice(2);
const argVal = (n) => {
  const i = argv.indexOf(n);
  return i === -1 ? undefined : argv[i + 1];
};
const ROOT = argVal("--root");
const DRY = argv.includes("--dry");
if (!ROOT) {
  console.error("usage: node scripts/apps-from-repos.mjs --root <task-folder> [--dry]");
  process.exit(2);
}
const wsRoot = resolve(ROOT);
const plansDir = join(wsRoot, ".teamengage");

// ---------- small helpers ----------

const read = (p) => readFileSync(p, "utf8");
const expandTilde = (p) => (p.startsWith("~") ? join(process.env.HOME ?? "~", p.slice(1)) : p);
const uniq = (a) => [...new Set(a)];
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** Load a YAML file, {} when absent or empty. */
function yamlFile(p) {
  if (!existsSync(p)) return {};
  const v = YAML.parse(read(p));
  return v && typeof v === "object" ? v : {};
}

/** frontmatter (--- ... ---) + body of a markdown file; null without frontmatter. */
function splitDoc(text) {
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text);
  if (!m) return null;
  let meta = {};
  try {
    const v = YAML.parse(m[1]);
    if (v && typeof v === "object") meta = v;
  } catch {
    return null;
  }
  return { meta, body: m[2] };
}

/** `readdir` a dir, names only; [] when missing. */
const ls = (p) => {
  try {
    return readdirSync(p, { withFileTypes: true });
  } catch {
    return [];
  }
};

/** Files matching re under dir, skipping noise dirs, depth-limited. */
function scanFiles(dir, re, depth = 3) {
  const skip = new Set(["node_modules", ".git", "build", "target", "dist", "__pycache__"]);
  const out = [];
  const walk = (d, left) => {
    if (left < 0) return;
    for (const e of ls(d)) {
      if (e.name.startsWith(".") && e.name !== ".gitmodules") continue;
      const p = join(d, e.name);
      if (e.isDirectory()) {
        if (!skip.has(e.name)) walk(p, left - 1);
      } else if (re.test(e.name)) out.push(p);
    }
  };
  walk(dir, depth);
  return out;
}

// ---------- workspace ----------

const wsYaml = join(plansDir, "workspace.yaml");
if (!existsSync(wsYaml)) {
  console.error(`no ${wsYaml} — --root must be a TeamEngage task folder`);
  process.exit(2);
}
const ws = yamlFile(wsYaml);

/** The repos te sync carries: literal paths plus dir/* globs of .git dirs. */
function repoDirs() {
  const out = new Map(); // name → dir
  for (const pat of ws.repos ?? []) {
    const abs = resolve(wsRoot, expandTilde(pat));
    if (abs.endsWith(`${sep}*`) || abs.endsWith("*")) {
      for (const d of ls(dirname(abs))) {
        if (d.isDirectory() && existsSync(join(dirname(abs), d.name, ".git")) && !out.has(d.name)) {
          out.set(d.name, join(dirname(abs), d.name));
        }
      }
    } else if (existsSync(abs) && !out.has(basename(abs))) {
      out.set(basename(abs), abs);
    }
  }
  return out;
}

/** The app type's kind enum, read from the shipped apps pack when present. */
function kindValues() {
  const fallback = ["module", "server", "tool", "script", "common_lib"];
  const packPath = join(HERE, "..", "src", "packs", "apps", "pack.yaml");
  if (!existsSync(packPath)) return fallback;
  const pack = yamlFile(packPath);
  const values = pack?.fields?.kind?.values;
  return Array.isArray(values) && values.length ? values : fallback;
}
const KINDS = kindValues();

// ---------- repo scan ----------

const STRONG = 3; // de_*.config.module*.json — the module's own name
const MED = 2; // declared binary/package names
const WEAK = 1; // de_*.local / prefix swap — a plausible name only

/** One repo dir → the App fields the layout suggests. */
function scanRepo(name, dir) {
  const aliases = []; // {name, s}
  // no all-caps captures (CMake vars like OUTPUT_BINARY), first claim wins on strength
  const add = (n, s) => {
    if (!n || !/^[A-Za-z0-9._-]+$/.test(n) || /^[A-Z][A-Z0-9_]+$/.test(n)) return;
    const ex = aliases.find((a) => a.name === n);
    if (ex) ex.s = Math.max(ex.s, s);
    else aliases.push({ name: n, s });
  };
  const uses = [];
  const files = ls(dir).map((e) => e.name);

  // a de_*.config.module at the repo top names this module; deeper copies
  // (vendored sources, app assets, build output) belong to another App —
  // they become `uses` hints, never alias claims
  const bundled = /(^|\/)(external|assets|build|third_party|vendor|node_modules|intermediates)(\/|$)/;
  let ownModuleCfg = 0;
  for (const p of scanFiles(dir, /^de_.*\.config\.module.*\.json$/i)) {
    const n = basename(p).replace(/\.config\.module.*\.json$/i, "");
    if (bundled.test(relative(dir, p))) uses.push(n);
    else { add(n, STRONG); ownModuleCfg++; }
  }

  for (const f of files) {
    const m = /^(de_.+)\.(?:config\.)?local$/.exec(f);
    if (m) add(m[1], WEAK);
  }

  const cmake = join(dir, "CMakeLists.txt");
  let hasExec = false;
  if (existsSync(cmake)) {
    const t = read(cmake);
    for (const m of t.matchAll(/OUTPUT_NAME\s+"([^"]+)"/g)) add(m[1], MED);
    for (const m of t.matchAll(/add_executable\s*\(\s*([A-Za-z0-9._-]+)/gi)) add(m[1], MED);
    hasExec = /add_executable\s*\(/i.test(t);
  }

  const cargo = join(dir, "Cargo.toml");
  let cargoBin = false;
  if (existsSync(cargo)) {
    const t = read(cargo);
    const pkgName = /\[package\][^[]*?name\s*=\s*"([^"]+)"/s.exec(t)?.[1];
    add(pkgName, MED);
    for (const m of t.matchAll(/\[\[bin\]\][^[]*?name\s*=\s*"([^"]+)"/gs)) {
      add(m[1], MED);
      cargoBin = true;
    }
    if (/^droneengage_server_common\s*=/m.test(t)) uses.push("droneengage_server_common");
  }

  const pkg = join(dir, "package.json");
  let pkgBuild = false;
  let pkgServer = false;
  if (existsSync(pkg)) {
    try {
      const p = JSON.parse(read(pkg));
      add(p.name, MED);
      if (p.bin) for (const n of typeof p.bin === "string" ? [p.name] : Object.keys(p.bin)) add(n, MED);
      pkgBuild = Boolean(p.scripts?.build);
      pkgServer = Boolean(p.bin) || existsSync(join(dir, "server.js")) || files.some((f) => /^ecosystem.*\.js$/.test(f));
    } catch {
      /* unreadable package.json — layout guesses still apply */
    }
  }

  if (name.startsWith("droneengage_")) add(`de_${name.slice("droneengage_".length)}`, WEAK);

  const gitmodules = join(dir, ".gitmodules");
  if (existsSync(gitmodules) && /de_common/.test(read(gitmodules))) uses.push("droneengage_common");
  if (existsSync(join(dir, "de_common")) || existsSync(join(dir, "src", "de_common"))) uses.push("droneengage_common");

  const android =
    existsSync(join(dir, "settings.gradle")) ||
    scanFiles(dir, /AndroidManifest\.xml$/, 3).length > 0;
  const hasPy = existsSync(join(dir, "pyproject.toml")) || existsSync(join(dir, "setup.py"));
  const autotools = existsSync(join(dir, "configure.ac")) || existsSync(join(dir, "Makefile.am"));

  let kind = "tool";
  if (ownModuleCfg || android) kind = "module";
  else if (cargoBin) kind = "server";
  else if (existsSync(cargo) && !cargoBin) kind = "common_lib";
  else if (existsSync(cmake)) kind = hasExec ? "module" : "common_lib";
  else if (autotools) kind = "common_lib";
  else if (existsSync(pkg)) kind = pkgServer ? "server" : "tool";
  else if (hasPy) kind = "tool";
  else if (files.some((f) => f.endsWith(".sh")) || ls(join(dir, "helper_scripts")).length || ls(join(dir, "scripts")).length) kind = "script";
  if (!KINDS.includes(kind)) kind = "tool";

  let build;
  if (existsSync(join(dir, "build.sh"))) build = "./build.sh";
  else if (cargoBin || existsSync(cargo)) build = "cargo build --release";
  else if (pkgBuild) build = "npm run build";
  else if (existsSync(join(dir, "install.sh"))) build = "./install.sh";
  else if (existsSync(join(dir, "Makefile")) || existsSync(join(dir, "BUILD.gn"))) build = "make";

  let run;
  if (name === "teamengage") run = "te";
  else if (existsSync(join(dir, "sim")) && hasPy) run = "./sim";

  return { id: name, title: name, status: "active", kind, repo: name, build, run, aliases, uses: uniq(uses) };
}

// ---------- deployment names: machines + targets ----------

/** {name, machine, path, port, env} entries from machines/*.machine.md. */
function machineApps() {
  const dir = join(wsRoot, "machines");
  const out = [];
  for (const f of ls(dir)) {
    if (!f.name.endsWith(".machine.md")) continue;
    const doc = splitDoc(read(join(dir, f.name)));
    if (!doc) continue;
    const machine = doc.meta.id ?? f.name.replace(/\.machine\.md$/, "");
    for (const a of doc.meta.apps ?? []) {
      if (a && typeof a === "object" && typeof a.name === "string") {
        out.push({ name: a.name, machine, path: a.path, port: a.port, env: a.env });
      }
    }
  }
  return out;
}

/** {name, target, machine, hint} entries from workspace.yaml targets:. */
function targetApps() {
  const out = [];
  for (const [id, t] of Object.entries(ws.targets ?? {})) {
    if (t && typeof t === "object" && typeof t.app === "string") {
      out.push({ name: t.app, target: id, machine: t.machine, hint: `${t.probe ?? ""} ${t.title ?? ""}` });
    }
  }
  return out;
}

/** Path-shaped tokens a hint string carries — basenames and inner segments. */
function pathHints(text) {
  const out = [];
  for (const m of String(text ?? "").matchAll(/\/[A-Za-z0-9._~/-]+/g)) {
    const segs = m[0].split("/").filter(Boolean);
    out.push(...segs);
  }
  return uniq(out);
}

// ---------- aliases.yaml hints ----------

const hints = yamlFile(join(wsRoot, "apps", "aliases.yaml"));
const forcedAliases = hints.aliases && typeof hints.aliases === "object" ? hints.aliases : {};
const extraApps = hints.apps && typeof hints.apps === "object" ? hints.apps : {};

// ---------- build the App set ----------

const apps = new Map(); // id → {fields, machines:[], targets:[], placeholder?}
for (const [name, dir] of repoDirs()) {
  const s = scanRepo(name, dir);
  apps.set(s.id, { fields: s, machines: [], targets: [], hints: [] });
}
for (const [id, spec] of Object.entries(extraApps)) {
  if (apps.has(id)) continue;
  const f = typeof spec === "object" && spec !== null ? spec : {};
  const strings = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim()) : []);
  apps.set(id, {
    fields: {
      id,
      title: f.title ?? id,
      status: "active",
      kind: KINDS.includes(f.kind) ? f.kind : "tool",
      repo: f.repo,
      build: f.build,
      run: f.run,
      cwd: f.cwd,
      args: strings(f.args),
      aliases: strings(f.aliases).map((name) => ({ name, s: STRONG })),
      uses: strings(f.uses),
      // TE-0785: the persona skill is hand-set data — aliases.yaml may
      // declare it for an App no repo scan produces; generatedFields
      // carries it into the emitted doc
      skill: typeof f.skill === "string" && f.skill.trim() ? f.skill.trim() : undefined,
      // TE-0888: the owning workspace is hand-set data like skill —
      // aliases.yaml may declare it for an extra App
      owner: typeof f.owner === "string" && f.owner.trim() ? f.owner.trim() : undefined,
    },
    machines: [],
    targets: [],
    note: f.note ?? "declared in apps/aliases.yaml — no checkout under the workspace repos: globs",
  });
}

/** key → app ids, the way the kernel resolves (lowercased, every key). */
function keyMap() {
  const map = new Map();
  const addKey = (k, id) => {
    const l = String(k).toLowerCase();
    if (!map.has(l)) map.set(l, new Set());
    map.get(l).add(id);
  };
  for (const [id, a] of apps) {
    addKey(id, id);
    if (a.fields.repo) addKey(a.fields.repo, id);
    for (const al of a.fields.aliases) addKey(typeof al === "object" ? al.name : al, id);
  }
  return map;
}
const resolveName = (name) => [...(keyMap().get(String(name).toLowerCase()) ?? [])];

/** Attach a generated alias to an App, honouring strength on conflicts. */
function giveAlias(appId, name, s) {
  const app = apps.get(appId);
  if (!app) return;
  if (!app.fields.aliases.some((a) => a.name === name)) app.fields.aliases.push({ name, s });
}

// deployment names: each becomes an alias of the one repo its hints point
// at; what stays nameless gets a placeholder App so no edge dangles
const machineList = machineApps();
const targetList = targetApps();
const deployReport = [];
for (const entry of [...machineList, ...targetList]) {
  const { name } = entry;
  if (resolveName(name).length > 0) {
    deployReport.push({ name, entry, how: "key" });
    continue;
  }
  // probe/path hints: each segment votes for the one repo it names —
  // exact match (any length), a repo-name suffix (≥6), or a repo-name
  // prefix (≥10). A segment voting for several repos is namespace noise
  // ('droneengage', 'apps', 'src') and counts for nothing.
  const hintText = `${entry.path ?? ""} ${entry.hint ?? ""}`;
  // two tiers: a segment matching a repo NAME (exact, or a suffix ≥6 /
  // prefix ≥10 of it) votes strong; matching only an App's ALIAS votes
  // weak. A segment matching several repos is namespace noise
  // ('droneengage', 'apps', 'src') and counts for nothing. Strong votes
  // decide; weak ones count only when no repo is named.
  const strong = new Map();
  const weak = new Map();
  for (const h of pathHints(hintText)) {
    const exact = [];
    const partial = [];
    const aliasHits = [];
    for (const [id, a] of apps) {
      const repo = a.fields.repo ?? "";
      if (h === repo || h === id) exact.push(id);
      else if ((h.length >= 6 && repo.endsWith(h)) || (h.length >= 10 && repo.startsWith(h))) partial.push(id);
      else if (a.fields.aliases.some((al) => al.name === h)) aliasHits.push(id);
    }
    // 'droneengage_server' names droneengage_server exactly — the fact that
    // droneengage_server_common starts with it must not dilute the vote
    if (exact.length === 1) { if (!strong.has(exact[0])) strong.set(exact[0], h); }
    else if (exact.length === 0 && partial.length === 1) { if (!strong.has(partial[0])) strong.set(partial[0], h); }
    else if (exact.length === 0 && partial.length === 0 && aliasHits.length === 1) { if (!weak.has(aliasHits[0])) weak.set(aliasHits[0], h); }
  }
  const votes = strong.size >= 1 ? strong : weak;
  if (votes.size === 1) {
    const [id, h] = [...votes.entries()][0];
    giveAlias(id, name, MED);
    deployReport.push({ name, entry, how: `path hint '${h}'` });
  } else {
    deployReport.push({ name, entry, how: votes.size > 1 ? `ambiguous hints → ${[...votes.keys()].join(", ")}` : "no hint" });
  }
}

// forced aliases from apps/aliases.yaml — they always win
for (const [name, appId] of Object.entries(forcedAliases)) {
  if (!apps.has(appId)) {
    apps.set(appId, {
      fields: { id: appId, title: appId, status: "active", kind: "tool", repo: appId, aliases: [], uses: [] },
      machines: [],
      targets: [],
      note: "declared in apps/aliases.yaml — no checkout under the workspace repos: globs",
    });
  }
  giveAlias(appId, name, STRONG);
  for (const r of deployReport) if (r.name === name && r.how !== "key") r.how = "aliases.yaml";
}

// a name claimed as alias by several Apps resolves to ONE owner:
// 1. an App that IS the name (id or repo) outranks every alias claim —
//    a deliberate doc for a name that legitimately means two things;
// 2. else the strongest source (a de_*.config.module name outranks a
//    de_*.local or the prefix swap);
// 3. else the claimant whose repo holds the alias stem (de_mavlink →
//    droneengage_mavlink beats a bundler);
// 4. else alphabetically-first App. Never a silent double-key.
const claimed = new Map(); // lowercased name → [{appId, s}]
for (const [id, a] of apps) {
  for (const al of a.fields.aliases) {
    const l = al.name.toLowerCase();
    const arr = claimed.get(l) ?? [];
    arr.push({ appId: id, s: al.s });
    claimed.set(l, arr);
  }
}
const aliasConflicts = new Set();
const ownerOf = (l) => [...apps.entries()].find(([id, a]) => id === l || (a.fields.repo ?? "") === l)?.[0];
for (const [l, arr] of claimed) {
  const claimants = uniq(arr.map((a) => a.appId));
  const top = Math.max(...arr.map((a) => a.s));
  const owner = ownerOf(l);
  const tied = claimants.filter((id) => arr.find((a) => a.appId === id)?.s === top);
  const stem = l.replace(/^(de|droneengage)_/, "");
  const stemmed = tied.filter((id) => ((apps.get(id).fields.repo ?? "") || id).includes(stem));
  const keep = owner ?? (claimants.length === 1 ? claimants[0] : (stemmed.sort()[0] ?? tied.sort()[0]));
  for (const appId of claimants) {
    if (appId === keep) continue;
    const app = apps.get(appId);
    app.fields.aliases = app.fields.aliases.filter((al) => al.name.toLowerCase() !== l);
    aliasConflicts.add(`${l} kept on ${keep}, dropped from ${appId}`);
  }
}

// `uses` stems (bundled module configs, vendored libs) resolve to App ids;
// a stem that hits nothing or several keeps its raw name only if it is a
// real key — else it would leave a dangling key
for (const a of apps.values()) {
  const resolved = [];
  for (const u of a.fields.uses ?? []) {
    const hits = resolveName(u);
    if (hits.length === 1) resolved.push(hits[0]);
    else if (hits.length === 0) resolved.push(u); // external lib, no App — keep the name
  }
  a.fields.uses = uniq(resolved);
}

// the final link: one hit lists the machine/target under that App, none
// gets a placeholder App (so every deployment name resolves), several is
// reported by the audit
for (const r of deployReport) {
  const hits = resolveName(r.name);
  if (hits.length === 1) {
    const app = apps.get(hits[0]);
    // a target entry also carries `machine` (its host) — the marker is `target`
    (r.entry.target !== undefined ? app.targets : app.machines).push(r.entry);
    r.to = hits[0];
    continue;
  }
  if (hits.length > 1) {
    r.to = null;
    r.how = `ambiguous key (${hits.join(", ")})`;
    continue;
  }
  const id = r.name;
  if (!apps.has(id)) {
    apps.set(id, {
      fields: {
        id,
        title: id,
        status: "active",
        kind: r.entry.port || r.entry.env ? "server" : "tool",
        aliases: [],
        uses: [],
      },
      machines: [],
      targets: [],
      placeholder: true,
      note: `placeholder — '${r.name}' is named by ${r.entry.target !== undefined ? `target ${r.entry.target}` : `machine ${r.entry.machine}`} but matched no repo under the workspace repos: globs; fold it into another App's aliases or fill its fields`,
    });
  }
  apps.get(id)[r.entry.target !== undefined ? "targets" : "machines"].push(r.entry);
  r.to = id;
  r.how = `placeholder (${r.how})`;
}

// ---------- domains ----------

function appDomains(app) {
  const names = new Set([app.fields.id, app.fields.repo, ...app.fields.aliases.map((a) => a.name)].filter(Boolean));
  const out = [];
  for (const [dom, spec] of Object.entries(ws.domains ?? {})) {
    const kws = (spec && typeof spec === "object" && Array.isArray(spec.keywords) ? spec.keywords : []).map(String);
    let hit = names.has(dom);
    for (const k of kws) {
      if (names.has(k) || (k.length >= 4 && [...names].some((n) => n.includes(k)))) {
        hit = true;
        break;
      }
    }
    if (hit) out.push(dom);
  }
  return out.sort();
}

// ---------- emit files ----------

const FIELD_ORDER = ["id", "title", "status", "kind", "repo", "build", "run", "cwd", "args", "aliases", "domains", "uses", "version", "skill", "owner"];
const SET_FIELDS = new Set(["aliases", "domains", "uses", "args"]);
const STATE_RE = /<!--\s*apps-from-repos-state:\s*([A-Za-z0-9+/=_-]+)\s*-->/;
const BLOCK_RE = /<!--\s*apps-from-repos:begin\s*-->([\s\S]*?)<!--\s*apps-from-repos:end\s*-->/;

function generatedFields(app) {
  const f = app.fields;
  const out = { id: f.id, title: f.title, status: "active", kind: f.kind };
  if (f.repo) out.repo = f.repo;
  if (f.build) out.build = f.build;
  if (f.run) out.run = f.run;
  if (f.cwd) out.cwd = f.cwd;
  if (f.args?.length) out.args = f.args;
  const al = uniq((f.aliases ?? []).map((a) => (typeof a === "object" ? a.name : a))).filter((a) => a && a !== f.id && a !== f.repo).sort();
  if (al.length) out.aliases = al;
  const doms = appDomains(app);
  if (doms.length) out.domains = doms;
  const uses = uniq(f.uses ?? []).filter((u) => apps.has(u)).sort();
  if (uses.length) out.uses = uses;
  // TE-0785: `skill` is never generated — it survives a rerun through
  // the human-set path in emit(); aliases.yaml may still declare it
  if (f.skill) out.skill = f.skill;
  // TE-0888: `owner` is never generated from the scan either — the same
  // human-set path keeps the line on a rerun; aliases.yaml may declare it
  if (f.owner) out.owner = f.owner;
  return out;
}

function generatedBlock(app) {
  const lines = [];
  const seen = new Map(); // machine → entries
  for (const m of app.machines) {
    const arr = seen.get(m.machine) ?? [];
    arr.push(m);
    seen.set(m.machine, arr);
  }
  if (seen.size || app.targets.length) {
    lines.push("## On machines", "");
    for (const [machine, entries] of [...seen.entries()].sort()) {
      for (const e of entries) {
        const bits = [`name \`${e.name}\``];
        if (e.path) bits.push(`at \`${e.path}\``);
        const meta = [e.env && `env: ${e.env}`, e.port && `port: ${e.port}`].filter(Boolean).join(", ");
        if (meta) bits.push(`(${meta})`);
        lines.push(`- **${machine}** — ${bits.join(" ")}`);
      }
    }
    if (app.targets.length) {
      lines.push("", `Targets: ${uniq(app.targets.map((t) => `\`${t.target}\``)).join(", ")}`);
    }
  } else {
    lines.push("## On machines", "", "No machine or target names this app yet.");
  }
  if (app.note) lines.push("", `> ${app.note}`);
  return lines.join("\n");
}

function emit(app, dir) {
  const file = join(dir, `${app.fields.id}.app.md`);
  const gen = generatedFields(app);
  let meta = {};
  let body = "";
  let baseline = {};
  if (existsSync(file)) {
    const doc = splitDoc(read(file));
    if (doc) {
      meta = doc.meta;
      body = doc.body;
      const sm = STATE_RE.exec(body);
      if (sm) {
        try {
          baseline = JSON.parse(Buffer.from(sm[1], "base64url").toString("utf8")) ?? {};
        } catch {
          baseline = {};
        }
      }
    }
  }
  const out = {};
  for (const k of FIELD_ORDER) {
    const g = gen[k];
    const c = meta[k];
    const b = baseline[k];
    if (c === undefined) {
      if (g !== undefined) out[k] = g;
    } else if (b !== undefined && eq(c, b)) {
      if (g !== undefined) out[k] = g; // untouched generated value — refresh
    } else if (b === undefined) {
      out[k] = c; // not generated before — treat as human-set
    } else if (SET_FIELDS.has(k) && Array.isArray(c) && Array.isArray(b) && Array.isArray(g)) {
      // human edited the set: keep human additions (c\b), honour human
      // removals (b\c), add the new generated members
      out[k] = uniq([...g, ...c.filter((x) => !b.includes(x))]).filter((x) => !(b.includes(x) && !c.includes(x))).sort();
    } else {
      out[k] = c; // human changed it — keep
    }
  }
  out.id = gen.id;
  out.status = out.status ?? "active";

  const block = `<!-- apps-from-repos:begin -->\n${generatedBlock(app)}\n<!-- apps-from-repos:end -->`;
  if (BLOCK_RE.test(body)) body = body.replace(BLOCK_RE, block);
  else body = `${body.trimEnd()}\n\n${block}\n`;
  body = body.replace(STATE_RE, "").trimEnd();
  const state = Buffer.from(JSON.stringify(gen), "utf8").toString("base64url");
  const preamble = body.trim()
    ? body
    : `Generated by \`scripts/apps-from-repos.mjs\` from the workspace \`repos:\` globs,\nmachine files and \`targets:\`. Fields you change survive a rerun; only the\nmarked block below is regenerated.\n\n${block}\n`;
  const yaml = YAML.stringify(out, { lineWidth: 0 }).trimEnd();
  return `---\n${yaml}\n---\n${preamble.trimEnd()}\n\n<!-- apps-from-repos-state: ${state} -->\n`;
}

// ---------- Touches prefixes of open items ----------

const OPEN = new Set(["draft", "ready", "in_progress", "in_review", "waiting", "hold", "blocked"]);
function openTouches() {
  const prefixes = new Map(); // prefix → [item ids]
  const itemsDir = join(plansDir, "items");
  for (const f of scanFiles(itemsDir, /\.md$/, 4)) {
    const doc = splitDoc(read(f));
    if (!doc || !OPEN.has(doc.meta.status) || typeof doc.meta.source !== "string") continue;
    const src = join(wsRoot, doc.meta.source);
    if (!existsSync(src)) continue;
    const line = read(src).split("\n").find((l) => l.startsWith("**Touches:**"));
    if (!line) continue;
    for (const e of line.replace("**Touches:**", "").split(";")) {
      const i = e.indexOf(":");
      if (i < 0) continue;
      const prefix = e.slice(0, i).trim();
      if (!prefix) continue;
      const arr = prefixes.get(prefix) ?? [];
      arr.push(doc.meta.id);
      prefixes.set(prefix, arr);
    }
  }
  return prefixes;
}

// ---------- run ----------

const appsDir = join(wsRoot, "apps");
if (!DRY) mkdirSync(appsDir, { recursive: true });

const written = [];
for (const app of [...apps.values()].sort((a, b) => a.fields.id.localeCompare(b.fields.id))) {
  const text = emit(app, appsDir);
  if (!DRY) writeFileSync(join(appsDir, `${app.fields.id}.app.md`), text);
  written.push(app.fields.id);
}

// resolution audit: every deployment name and every open Touches prefix
const unresolvedDeploy = deployReport.filter((r) => {
  const n = resolveName(r.name).length;
  return n !== 1;
});
const touches = openTouches();
const unresolvedTouches = [...touches.entries()]
  .map(([p, ids]) => ({ prefix: p, ids: uniq(ids), n: resolveName(p).length }))
  .filter((r) => r.n !== 1);

console.log(`${DRY ? "[dry] " : ""}apps: ${written.length} document(s) ${DRY ? "would be" : ""} written to ${appsDir}`);
console.log(`  from repos globs: ${written.length - Object.keys(extraApps).length - [...apps.values()].filter((a) => a.placeholder).length}`);
console.log(`  extra (aliases.yaml): ${Object.keys(extraApps).length}`);
console.log(`  placeholders: ${[...apps.values()].filter((a) => a.placeholder).map((a) => a.fields.id).join(", ") || "none"}`);
console.log(`deployment names: ${deployReport.length} — ${deployReport.filter((r) => r.how === "key").length} by key, ${deployReport.filter((r) => r.how.startsWith("path hint")).length} by path hint, ${deployReport.filter((r) => r.how === "aliases.yaml").length} by aliases.yaml, ${deployReport.filter((r) => r.how.startsWith("placeholder")).length} as placeholder`);
if (aliasConflicts.size) {
  console.log(`alias conflicts resolved:`);
  for (const c of [...aliasConflicts].sort()) console.log(`  ${c}`);
}
if (unresolvedDeploy.length) {
  console.log(`UNRESOLVED deployment names (must be 1):`);
  for (const r of unresolvedDeploy) console.log(`  ${r.name} → ${resolveName(r.name).join(", ") || "nothing"}`);
}
console.log(`open-item Touches prefixes: ${touches.size}`);
for (const r of unresolvedTouches.sort((a, b) => b.ids.length - a.ids.length)) {
  console.log(`  UNRESOLVED '${r.prefix}' (${r.n} match) used by ${r.ids.length} item(s): ${r.ids.slice(0, 6).join(", ")}${r.ids.length > 6 ? ", …" : ""}`);
}

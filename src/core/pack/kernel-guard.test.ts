import { describe, it, expect } from "vitest";
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import ts from "typescript";

/**
 * TE-0272 — the kernel guard (ported from strategy-engage SE-0036/SE-0038):
 * no non-test source file under the kernel folders may name a node type, a
 * stored status or a relation of a shipped pack outside comments. The
 * names are read from every shipped pack under packs/ so a new pack is
 * checked too — only generic code may live in the kernel; everything
 * domain rides the pack seam.
 *
 * TE-0395 (K6): the folder list is gone — the guard walks all of src/
 * (except src/packs, the pack data itself) and all of web/ (except
 * web/dist, the generated bundle). A new folder joins the scan with no
 * test edit; the planted-file test proves it. Wire words that share a
 * pack spelling may use hidden forms only with an explicit ALLOW entry.
 */

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const WEB_ROOT = join(ROOT, "..", "web");

/**
 * The ops migration ledger. TE-0478 empties it: the ops surface reads and
 * writes pack-shaped records and keeps its one-release wire words under
 * reviewed ALLOW entries, so every source file joins the scan.
 */
const OPS_PENDING = new Map<string, string>([]);

/**
 * Known residual surfaces — each entry is documented in docs/KERNEL.md
 * ("still pack-flavoured"). The kernel's own lifecycle vocabulary is the
 * one exception left: KERNEL_PHASES lives in the pack schema, and the
 * pack's status ids happen to share its spellings. Everywhere else names
 * a phase through KERNEL_PHASES / phaseStatus(), never a literal.
 */
const ALLOW: Record<string, Set<string>> = {
  // kernel lifecycle phases, plus the synced review record id kept for the storage contract
  "src/core/pack/schema.ts": new Set(["draft", "ready", "in_progress", "in_review", "done", "review"]),

  // TE-0646 / F1: the kernel's core field set — three core field names
  // share the spellings of the Forge pack relations that ride them; the
  // hits are object keys and label strings, never a pack literal
  "src/core/pack/core-fields.ts": new Set(["parent", "depends_on", "relates"]),

  // wire or derived-state spellings that only collide with pack words; runtime values already come from the pack or a kernel schema
  "src/core/index/feature.ts": new Set(["active", "draft", "waiting", "ready"]), // derived feature states — wire labels, not stored statuses
  "src/core/index/index.ts": new Set(["draft", "ready", "in_progress", "done", "dropped", "idea", "feature"]), // compile-time derived-state unions and kindLiteral display-kind keys; runtime statuses come from the pack
  "src/core/index/search.ts": new Set(["discussion"]), // search-source wire kind
  "src/core/index/why.ts": new Set(["superseded", "passed"]), // verdict and result wire text
  "src/core/files/prune.ts": new Set(["passed"]), // verify verdict wire text
  // TE-0845: "reference" is the artifact-link default purpose — a kernel
  // wire spelling that only collides with the research pack's type id
  "src/core/files/markdown.ts": new Set(["reference"]),
  "src/core/model/item.ts": new Set(["done", "skipped", "reference"]), // kernel ReviewFinding state spellings; "reference" the artifact-link default purpose
  "src/core/model/record.ts": new Set(["harvest"]), // kernel harvest stream id shares the brainstorm type spelling
  "src/core/model/workspace.ts": new Set(["hold"]), // touch-overlap mode declared by the kernel schema
  "src/core/pack/load.ts": new Set(["machine", "resource", "apps"]), // writer-machine field in the kernel record schema; the resource query key names kernel query vocabulary, not a pack ref; APPS_PACK is the shipped apps pack's own name
  // the apps pack's name and its machine-overlay `apps` field — wire and
  // stored-field spellings the kernel must name to load, resolve and draw it
  "src/core/index/context.ts": new Set(["apps"]), // context axis id for the item's resolved Apps
  "src/core/ops/apps.ts": new Set(["apps"]), // workspacePack(root, "apps") loads the shipped apps pack by name
  "src/core/ops/unit.ts": new Set(["apps"]), // same — the apps pack load for unit views
  "src/core/ops/version.ts": new Set(["apps"]), // Machine.apps overlay field in the version-report signature
  "src/core/validate/validate.ts": new Set(["apps", "app"]), // the apps relation field name the validator resolves; "app" is the apps pack's node-type spelling its App scan matches
  // TE-0797: the policy surfaces resolve App nodes by the apps pack's `app`
  // type spelling — the same kernel-names-the-pack seam as the "apps" entries
  "src/core/policy/policy.ts": new Set(["app"]), // policy source kind for an App-keyed policy
  "src/cli/commands/policy.ts": new Set(["app"]), // `te policy show <app>` matches App nodes by type
  "src/daemon/api/api.ts": new Set(["apps"]), // the 'apps' list key on the machines wire record
  "src/core/pack/view.ts": new Set(["resource"]), // the resource query key — kernel query vocabulary, not a pack ref
  "src/core/state/machine.ts": new Set(["review", "hold", "unit"]), // compile-time action ids; runtime ids derive from pack transitions — "unit" is the Cadence["unit"] time-unit key (s/m/h/d), not the ops unit type
  "src/core/verify/results.ts": new Set(["machine"]), // machine field in the verify record schema
  "src/daemon/pack.ts": new Set(["machine", "draft", "pending", "passed", "stopped", "review", "idea"]), // centralized wire collisions — promo, inbox and record-field spellings
  "src/daemon/sync/sync.ts": new Set(["machine"]), // machine field in the claim wire record
  "src/mcp/pack.ts": new Set(["idea"]), // display-kind render bucket, not an item-type test

  // TE-0606 / RL2: the lesson-record kind `rule` and the /agent/rules wire
  // topic share the teamengage pack's `.rule.md` type spelling — kernel
  // lesson vocabulary and a route name, not the pack's document type
  "src/core/files/lessons.ts": new Set(["rule", "apps"]), // "apps" is the ScopedLessons kind wire value
  "src/agent/http.ts": new Set(["rule", "apps"]), // "apps" is the agent tool name

  // TE-0593 / DC4: the mandate record's own lifecycle (proposed/active) and
  // the 'hold' power name collide with pack status spellings — mandate
  // vocabulary is kernel-owned, stored in mandates/*.json, pack-free
  "src/core/mandate/mandate.ts": new Set(["proposed", "active", "hold"]),
  "src/daemon/mandate/mandates.ts": new Set(["proposed", "active"]),

  // TEO-0015 / DISC-26: the batch record's lifecycle (proposed), its seed
  // member kind and its hold history action collide with pack spellings —
  // batch vocabulary is kernel-owned, stored in batches/*.json, pack-free
  "src/core/batch/batch.ts": new Set(["proposed", "seed", "hold"]),

  // TEO-0019 / DISC-26: the morning report's section names share pack status
  // spellings — report vocabulary is kernel-owned inside batches/*.json
  "src/daemon/batch/report.ts": new Set(["done", "in_review", "waiting", "failed", "skipped"]),

  // TEO-0018 / DISC-26: the night record's lifecycle phase `active` collides
  // with the pack status spelling — the night phase vocabulary is
  // kernel-owned, stored in the batch record's saved object, pack-free
  "src/daemon/batch/night.ts": new Set(["active"]),
  "src/daemon/dispatch/dispatch.ts": new Set(["active"]),
  "src/daemon/api/ops.ts": new Set(["active", "hold", "apps", "app"]), // "apps" is the K-b resolve field name for the apps pack's Apps relation; "app" is the app: selector clause kind
  "src/daemon/store/store.ts": new Set(["reference"]), // TE-0845: the artifact-link purpose vocabulary — "reference" is the default purpose, a wire spelling colliding with the research pack's type id

  // TE-0800: the app:/group: selector clause kinds — "app" shares the apps
  // pack's node-type spelling; the grammar token is selector vocabulary,
  // not a pack reference
  "src/core/dispatch/selector.ts": new Set(["app"]),

  // pre-existing pack-coupled CLI nouns outside this daemon-scoped change — documented debt, not new hidden forms
  "src/cli/commands/prune.ts": new Set(["task", "bug", "spike"]), // legacy fixed prune set outside this daemon-scoped change
  "src/cli/commands/schedule.ts": new Set(["schedule"]), // pre-existing type spelling outside this daemon-scoped change
  "src/cli/main.ts": new Set(["schedule", "apps"]), // user-facing command spellings share the type ids

  // TE-0690 — the team page reads mandate lifecycle states (active/proposed)
  // and shows pack-spelling display labels ("ready") — UI wire text, never a
  // pack reference; restart.ts reads systemd's active unit state
  "src/cli/commands/restart.ts": new Set(["active"]),
  // client.ts reads systemd's ActiveState values — unit wire text, never a pack reference
  "src/cli/client.ts": new Set(["active", "failed"]),
  // shim.ts reads the same systemd ActiveState values for its wait hint — unit wire text
  "src/mcp/shim/shim.ts": new Set(["active", "failed"]),
  // TE-0801: "review" is the delegation policy's field spelling on the wire
  "web/app.js": new Set(["active", "proposed", "ready", "apps", "review"]), // "apps" is the ops apps route and pack-id wire spelling; "review" the policy field name

  // ops-pack surfaces and runtime stay flagged for K9: these are ops wire states, types and relations
  "src/agent/ops-tools.ts": new Set(["passed"]),
  "src/cli/commands/apps.ts": new Set(["machine"]),
  "src/cli/commands/machines.ts": new Set(["job", "env"]),
  "src/cli/commands/superglobal.ts": new Set(["job", "apps"]), // trans heading '### ts · job <id> · actor' — the on-disk format, same as trans.ts; OVERLAY_FIELDS names the machine overlay keys
  "src/cli/commands/ops.ts": new Set(["waiting", "failed", "succeeded", "stopped", "installed_on"]),
  "src/core/ops/deployed.ts": new Set(["succeeded", "apps"]), // Machine.apps overlay field in the deployed-record signature
  "src/core/ops/job.ts": new Set(["job", "step", "draft", "pending", "running", "waiting", "failed", "passed", "succeeded", "stopped", "skipped", "aborted", "has_steps", "instance_of"]),
  "src/core/ops/machine.ts": new Set(["env", "apps"]), // the .machine.local env: pin key — a raw yaml field, not the env document type; OVERLAY_FIELDS names the machine overlay keys
  "src/core/ops/notes.ts": new Set(["playbook", "machine", "pending", "task"]),
  "src/core/ops/probe.ts": new Set(["machine", "env"]),
  "src/core/ops/runner.ts": new Set(["waiting", "failed", "succeeded", "stopped", "aborted"]),
  "src/core/ops/trans.ts": new Set(["job", "machine"]),
  "src/daemon/api/opsapi.ts": new Set(["playbook", "machine", "waiting", "failed", "passed", "installed_on", "app"]),
  "web/ops-floor.js": new Set(["review"]),
  // metrics panel column keys — wire labels on the counts view, not stored statuses
  "web/kit/counts.js": new Set(["done", "in_review"]),

  // TEO-0030: the Contributor Kit export copies the workspace's file-format
  // vocabulary — apps/ and skills/ are kernel-level workspace folders, so
  // their spellings are kit format words that only collide with pack type ids
  "src/core/kit/export.ts": new Set(["skill"]), // "skill" is the app-card frontmatter field the export copies verbatim
  "src/cli/commands/init.ts": new Set(["task"]), // the kit import proposes seeds as the teamengage pack's work-item type; the importer pins that pack into the workspace.yaml it writes
  "src/core/kit/update.ts": new Set(["skill"]), // "skill" is the app-card frontmatter field the kit format owns — the same key the export writes
  "src/cli/commands/kit.ts": new Set(["app", "skill", "task"]), // user-facing count nouns in the export summary line; "task" is the seed type the update proposes, the same write the import makes
};

/**
 * `.ts` files under all of src/ except src/packs, plus `.js` files under
 * all of web/ except web/dist — tests never scanned. No folder list: a file planted in a brand-new folder
 * is scanned the same way.
 */
function sources(): string[] {
  const out: string[] = [];
  const walk = (dir: string, keep: (p: string) => boolean) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p, keep);
      else if (keep(p)) out.push(p);
    }
  };
  walk(
    ROOT,
    (p) => p.endsWith(".ts") && !p.endsWith(".test.ts") && !relative(ROOT, p).startsWith(`packs/`),
  );
  walk(
    WEB_ROOT,
    (p) =>
      p.endsWith(".js") && !p.endsWith(".test.js") && !relative(WEB_ROOT, p).startsWith(`dist/`),
  );
  return out;
}

/** the path the ALLOW and OPS_PENDING maps key — web/ files sit one level above src/ */
function relName(file: string): string {
  const rel = relative(ROOT, file).replace(/\\/g, "/");
  return rel.startsWith("../web/") ? rel.slice(3) : "src/" + rel;
}

/** Every literal the guard scans for, read from every shipped pack. */
function packLiterals(): string[] {
  const out = new Set<string>();
  for (const dir of readdirSync(join(ROOT, "packs"))) {
    let yaml: {
      types?: { id: string }[];
      statuses?: { id: string }[];
      relations?: { id: string }[];
    };
    try {
      yaml = YAML.parse(readFileSync(join(ROOT, "packs", dir, "pack.yaml"), "utf8"));
    } catch {
      continue; // not a pack dir or an unreadable file — nothing to scan
    }
      for (const t of yaml.types ?? []) out.add(t.id);
    for (const s of yaml.statuses ?? []) out.add(s.id);
    for (const r of yaml.relations ?? []) out.add(r.id);
  }
  // `target` and `holder` are the lease schema's own placeholder names.
  // They are kernel syntax, not pack vocabulary, even when a pack happens
  // to use the same spelling for a relation of its own.
  out.delete("target");
  out.delete("holder");
  return [...out];
}

/** Line and block comments hold prose, not literals — blank them out. */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, (m) => " ".repeat(m.length)).replace(/\/\/[^\n]*/g, "");
}

/** quoted occurrences of a pack literal — "done", 'epic' — in source text */
function namesLiteral(text: string, lit: string): boolean {
  return new RegExp(`["']${lit}["']`).test(text);
}

type HiddenHit = {
  lit: string;
  form: "bare-key" | "template" | "template-part" | "type-member" | "enum-member";
  line: number;
};

function propertyNameText(name: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) return name.text;
  return undefined;
}

function directKeyExtractingCallee(called: ts.Expression): boolean {
  if (!ts.isPropertyAccessExpression(called)) return false;
  if (ts.isIdentifier(called.expression) && called.expression.text === "Reflect" && called.name.text === "ownKeys") return true;
  return (
    ts.isIdentifier(called.expression) &&
    called.expression.text === "Object" &&
    (called.name.text === "keys" || called.name.text === "entries" || called.name.text === "getOwnPropertyNames")
  );
}

function readsParamKeys(fn: ts.FunctionDeclaration | ts.FunctionExpression | ts.ArrowFunction): boolean {
  const params = new Set(
    fn.parameters.flatMap((parameter) => (ts.isIdentifier(parameter.name) ? [parameter.name.text] : [])),
  );
  if (!params.size || !fn.body) return false;
  let reads = false;
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && directKeyExtractingCallee(node.expression)) {
      for (const argument of node.arguments) {
        const value = unwrapExpression(argument);
        if (ts.isIdentifier(value) && params.has(value.text)) reads = true;
      }
    }
    if (ts.isForInStatement(node)) {
      const value = unwrapExpression(node.expression);
      if (ts.isIdentifier(value) && params.has(value.text)) reads = true;
    }
    ts.forEachChild(node, visit);
  };
  visit(fn.body);
  return reads;
}

/** Local helpers that expose the keys of an object parameter — the wireWord/opsWord spelling carriers. */
function keyExtractingHelpers(source: ts.SourceFile): Set<string> {
  const out = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name && readsParamKeys(node)) out.add(node.name.text);
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer)) &&
      readsParamKeys(node.initializer)
    ) {
      out.add(node.name.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

function unwrapExpression(node: ts.Expression): ts.Expression {
  let out = node;
  while (
    ts.isAsExpression(out) ||
    ts.isSatisfiesExpression(out) ||
    ts.isParenthesizedExpression(out) ||
    ts.isTypeAssertionExpression(out)
  ) {
    out = out.expression;
  }
  return out;
}

function keyExtractingCallee(called: ts.Expression, helpers: Set<string>): boolean {
  return (ts.isIdentifier(called) && helpers.has(called.text)) || directKeyExtractingCallee(called);
}

function objectWithKeys(node: ts.ObjectLiteralExpression): boolean {
  return node.properties.length > 0;
}

type VariableScope = {
  parent?: VariableScope;
  names: Map<string, ts.ObjectLiteralExpression | undefined>;
};

type ScopedFunction =
  | ts.FunctionDeclaration
  | ts.FunctionExpression
  | ts.ArrowFunction
  | ts.MethodDeclaration
  | ts.ConstructorDeclaration
  | ts.GetAccessorDeclaration
  | ts.SetAccessorDeclaration;

function isScopedFunction(node: ts.Node): node is ScopedFunction {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessor(node) ||
    ts.isSetAccessor(node)
  );
}

function bindingNames(name: ts.BindingName): string[] {
  if (ts.isIdentifier(name)) return [name.text];
  return name.elements.flatMap((element) => (ts.isBindingElement(element) ? bindingNames(element.name) : []));
}

function lookupVariable(scope: VariableScope, name: string): ts.ObjectLiteralExpression | undefined {
  for (let at: VariableScope | undefined = scope; at; at = at.parent) {
    if (at.names.has(name)) return at.names.get(name);
  }
  return undefined;
}

/**
 * Object literals whose keys are extracted, including a literal first assigned
 * to a local variable. The variable walk is lexical: a same-named object in a
 * sibling function never explains a key read here, and parameters or non-object
 * locals shadow outer object variables.
 */
function keyCarrierObjects(source: ts.SourceFile, helpers: Set<string>): Set<ts.ObjectLiteralExpression> {
  const root: VariableScope = { names: new Map() };
  const out = new Set<ts.ObjectLiteralExpression>();
  const collectKeysRead = (expression: ts.Expression, scope: VariableScope): void => {
    const value = unwrapExpression(expression);
    if (ts.isObjectLiteralExpression(value) && objectWithKeys(value)) out.add(value);
    if (ts.isIdentifier(value)) {
      const object = lookupVariable(scope, value.text);
      if (object) out.add(object);
    }
  };
  const visit = (node: ts.Node, scope: VariableScope): void => {
    const scopedFunction = isScopedFunction(node);
    const scoped = scopedFunction || ts.isBlock(node) || ts.isCaseBlock(node);
    const current: VariableScope = scoped ? { parent: scope, names: new Map() } : scope;
    if (scopedFunction) {
      for (const parameter of node.parameters) {
        for (const name of bindingNames(parameter.name)) current.names.set(name, undefined);
      }
    }
    if (ts.isVariableDeclaration(node)) {
      const init = node.initializer ? unwrapExpression(node.initializer) : undefined;
      const object = init && ts.isObjectLiteralExpression(init) && objectWithKeys(init) ? init : undefined;
      for (const name of bindingNames(node.name)) {
        current.names.set(name, ts.isIdentifier(node.name) ? object : undefined);
      }
    }
    if (ts.isCallExpression(node) && keyExtractingCallee(node.expression, helpers)) {
      for (const argument of node.arguments) collectKeysRead(argument, current);
    }
    if (ts.isForInStatement(node)) collectKeysRead(node.expression, current);
    ts.forEachChild(node, (child) => visit(child, current));
  };
  visit(source, root);
  return out;
}

/** Unquoted forms that still produce a pack word: key-carrier objects, keyof members, enum members and template parts. */
function hiddenLiteralHits(text: string, literals: ReadonlySet<string>, fileName = "hidden.ts"): HiddenHit[] {
  const source = ts.createSourceFile(
    fileName,
    text,
    ts.ScriptTarget.ES2022,
    true,
    fileName.endsWith(".js") ? ts.ScriptKind.JS : ts.ScriptKind.TS,
  );
  const helpers = keyExtractingHelpers(source);
  const carriers = keyCarrierObjects(source, helpers);
  const hits: HiddenHit[] = [];
  const seen = new Set<string>();
  const add = (lit: string | undefined, form: HiddenHit["form"], node: ts.Node): void => {
    if (!lit || !literals.has(lit)) return;
    const key = `${lit}:${form}`;
    if (seen.has(key)) return;
    seen.add(key);
    hits.push({ lit, form, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1 });
  };
  const visit = (node: ts.Node): void => {
    if (ts.isObjectLiteralExpression(node) && carriers.has(node)) {
      for (const p of node.properties) {
        if (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) add(propertyNameText(p.name), "bare-key", p.name);
      }
    }
    if (ts.isTypeOperatorNode(node) && node.operator === ts.SyntaxKind.KeyOfKeyword && ts.isTypeLiteralNode(node.type)) {
      for (const member of node.type.members) {
        if (ts.isPropertySignature(member)) add(propertyNameText(member.name), "type-member", member.name);
      }
    }
    if (ts.isEnumMember(node)) add(propertyNameText(node.name), "enum-member", node.name);
    if (ts.isNoSubstitutionTemplateLiteral(node)) add(node.text, "template", node);
    if (ts.isTemplateExpression(node) || ts.isTemplateLiteralTypeNode(node)) {
      add(node.head.text, "template-part", node.head);
      for (const span of node.templateSpans) add(span.literal.text, "template-part", span.literal);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return hits;
}

function hiddenLiterals(text: string, literals: readonly string[], fileName: string): Map<string, HiddenHit> {
  const words = new Set(literals);
  const out = new Map<string, HiddenHit>();
  for (const hit of hiddenLiteralHits(text, words, fileName)) if (!out.has(hit.lit)) out.set(hit.lit, hit);
  return out;
}

describe("kernel guard (TE-0272): no pack literal outside comments", () => {
  const literals = packLiterals();
  const files = sources();
  console.info(
    `kernel guard: ${files.length} files scanned, ${OPS_PENDING.size} ops files wait in OPS_PENDING`,
  );

  it("detects a planted literal — and skips it inside a comment", () => {
    const dirty = stripComments(
      `const t = "epic"; // a "done" in prose is fine\n/* "waiting" too */`,
    );
    expect(namesLiteral(dirty, "epic")).toBe(true);
    expect(namesLiteral(dirty, "done")).toBe(false);
    expect(namesLiteral(dirty, "waiting")).toBe(false);
  });

  it("detects unquoted hidden forms — key, type member, enum member and template", () => {
    const words = new Set([
      "done",
      "ready",
      "failed",
      "waiting",
      "hold",
      "helperword",
      "noise",
      "scopednoise",
      "typepart",
      "in_review",
      "draft",
      "exprpart",
    ]);
    const hits = hiddenLiteralHits(
      `const x = "x";
const key = Object.keys({ done: 1 })[0];
const entries = Object.entries({ ready: true });
for (const forInKey in { failed: false }) void forInKey;
const indirect = { waiting: "wire" };
const indirectKey = Object.keys(indirect)[0];
const spell = (o) => Object.keys(o)[0];
const helperHit = spell({ helperword: 0 });
const noisy = (o) => Object.keys({ fixed: 0 }).length + String(o);
const noisyHit = noisy({ noise: 0 });
type State = keyof { hold: 0 };
type TemplateType = \`pre-\${string}typepart\`;
enum Mode { in_review }
const whole = \`draft\`;
const part = \`pre-\${x}exprpart\`;
const usesParam = (body) => Object.keys(body).length;
const unrelated = () => { const body = { scopednoise: 0 }; return body; };
// type Commented = keyof { dropped: 0 };
`,
      words,
    );
    expect(hits).toEqual([
      { lit: "done", form: "bare-key", line: 2 },
      { lit: "ready", form: "bare-key", line: 3 },
      { lit: "failed", form: "bare-key", line: 4 },
      { lit: "waiting", form: "bare-key", line: 5 },
      { lit: "helperword", form: "bare-key", line: 8 },
      { lit: "hold", form: "type-member", line: 11 },
      { lit: "typepart", form: "template-part", line: 12 },
      { lit: "in_review", form: "enum-member", line: 13 },
      { lit: "draft", form: "template", line: 14 },
      { lit: "exprpart", form: "template-part", line: 15 },
    ]);
  });

  it("scans a file planted in a brand-new folder — the walk is not list-driven", () => {
    const dir = join(ROOT, `guard-probe-${process.pid}`);
    mkdirSync(dir);
    try {
      writeFileSync(join(dir, "planted.ts"), `const s = Object.keys({ done: 0 })[0];\nexport { s };\n`);
      const planted = sources().find((f) => relative(ROOT, f).startsWith("guard-probe-"));
      expect(planted).toBeDefined();
      const raw = readFileSync(planted!, "utf8");
      const text = stripComments(raw);
      expect(namesLiteral(text, "done")).toBe(false);
      expect(hiddenLiterals(raw, literals, planted!).has("done")).toBe(true);
      expect(ALLOW[relName(planted!)]).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads the pack vocabulary itself", () => {
    expect(literals).toContain("task");
    expect(literals).toContain("done");
    expect(literals).toContain("depends_on");
    expect(literals.length).toBeGreaterThan(10);
  });

  it("OPS_PENDING is empty — every ops surface file joins the scan", () => {
    expect([...OPS_PENDING.keys()]).toEqual([]);
  });

  // the walk reads every kernel source — ~20 s idle, past the 60 s default
  // on a parity worker sharing the box (TE-0817)
  it("finds no pack type/status/relation literal in kernel sources", { timeout: 120_000 }, () => {
    const hits: string[] = [];
    for (const file of files) {
      const rel = relName(file);
      const raw = readFileSync(file, "utf8");
      const text = stripComments(raw);
      const hidden = hiddenLiterals(raw, literals, file);
      const allowed = ALLOW[rel] ?? new Set<string>();
      for (const lit of literals) {
        if (allowed.has(lit)) continue;
        const hiddenHit = hidden.get(lit);
        if (namesLiteral(text, lit)) hits.push(`${rel} names "${lit}" in quoted text`);
        else if (hiddenHit) hits.push(`${rel}:${hiddenHit.line} names "${lit}" as a ${hiddenHit.form}`);
      }
    }
    expect(hits).toEqual([]);
  });
});

/**
 * Pack-path imports are guarded too (the SE-0038 rule): no non-test source
 * under the scan dirs may import a path under a `packs/` dir. Pack code
 * reaches the kernel through loadPack() — the loader resolves pack.yaml at
 * runtime, so no file is allowed to name a packs path in an import.
 */
const IMPORT_ALLOW = new Set<string>();

/** Import specifiers that name a path under a `packs/` dir — static, re-export, side-effect or dynamic. */
function packImports(src: string): string[] {
  const out: { at: number; spec: string }[] = [];
  const push = (m: RegExpMatchArray) => out.push({ at: m.index ?? 0, spec: m[1]! });
  for (const m of src.matchAll(/(?:import|export)\b[^;\n]*?\bfrom\s*["']([^"']+)["']/g)) push(m);
  for (const m of src.matchAll(/^import\s+["']([^"']+)["']/gm)) push(m);
  for (const m of src.matchAll(/import\s*\(\s*["']([^"']+)["']/g)) push(m);
  return out
    .sort((a, b) => a.at - b.at)
    .map((o) => o.spec)
    .filter((s) => /(?:^|\/)packs\//.test(s));
}

describe("kernel guard (TE-0272): no packs/ path imports in the kernel", () => {
  const files = sources();

  it("detects planted packs imports — every import form, comments skipped", () => {
    const dirty = stripComments(
      `import { x } from "../../packs/teamengage/x.js";
import type { Y } from "../../packs/teamengage/y.js";
export { z } from "../../packs/teamengage/y.js";
const m = await import("../../packs/teamengage/y.js");
import "../../packs/teamengage/side.js";
// import commented from "../../packs/teamengage/commented.js"`,
    );
    expect(packImports(dirty)).toEqual([
      "../../packs/teamengage/x.js",
      "../../packs/teamengage/y.js",
      "../../packs/teamengage/y.js",
      "../../packs/teamengage/y.js",
      "../../packs/teamengage/side.js",
    ]);
  });

  it("finds no packs/ import under the kernel folders", () => {
    const hits: string[] = [];
    for (const file of files) {
      const rel = relName(file);
      if (IMPORT_ALLOW.has(rel)) continue;
      for (const spec of packImports(stripComments(readFileSync(file, "utf8")))) {
        hits.push(`${rel} imports '${spec}'`);
      }
    }
    expect(hits).toEqual([]);
  });
});


/**
 * TE-0526: folder data is organization only. Index, validation and the
 * store's tree operations may read it; dispatch, selectors, guidelines,
 * roll-ups and gates may not. The property scan is deliberately narrow —
 * folder words in prose or filenames are fine, live folder state access is not.
 */
const FOLDER_READ_ALLOW = new Set([
  "src/core/index/index.ts",
  "src/core/index/folders.ts",
  "src/core/validate/validate.ts",
  "src/daemon/store/store.ts",
]);

describe("kernel guard (TE-0526): behavior surfaces never read folder state", () => {
  it("detects a planted folder-state read", () => {
    expect(/\.filing\b|\.folders\b/.test("item.filing?.folder")).toBe(true);
    expect(/\.filing\b|\.folders\b/.test("item.ready")).toBe(false);
  });

  it("finds no folder-state read outside the folder implementation files", () => {
    const hits: string[] = [];
    for (const file of sources()) {
      const rel = relName(file);
      if (FOLDER_READ_ALLOW.has(rel)) continue;
      const text = stripComments(readFileSync(file, "utf8"));
      if (/\.filing\b|\.folders\b/.test(text)) hits.push(`${rel} reads folder state`);
    }
    expect(hits).toEqual([]);
  });
});

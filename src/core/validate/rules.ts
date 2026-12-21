import type { Finding } from "./validate.js";
import type { Pack } from "../pack/load.js";
import { parseToType } from "../pack/index.js";
import { edgeRef } from "../model/refs.js";

/**
 * Pack-driven semantic validation (TE-0474 / K9-1). The kernel supplies
 * only the small rule mechanics here; the pack supplies the type names,
 * values and message text. A rule reports — it never rewrites a node.
 */

export interface ValidationNode {
  id: string;
  type: string;
  pack?: string;
  path: string;
  fields: Record<string, unknown>;
  /** the document body's `## ` sections — profile rules read heading + body */
  sections?: readonly { heading: string; body: string }[];
}

type Rule = NonNullable<Pack["types"][number]["validate"]>[number];

type Ctx = {
  node: ValidationNode;
  entry?: Record<string, unknown>;
  value?: unknown;
  key?: string;
  target?: string;
  detail?: string;
  first?: string;
  ref?: string;
  converted?: string;
  values?: string[];
  keys?: string[];
};

const isObject = (x: unknown): x is Record<string, unknown> =>
  x !== null && typeof x === "object" && !Array.isArray(x);

const entriesOf = (x: unknown): Record<string, unknown>[] =>
  Array.isArray(x) ? x.filter(isObject) : [];

const text = (x: unknown): string | undefined => (typeof x === "string" ? x : undefined);

const kebab = (s: string) =>
  s
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

const convert = (s: string, rule: Rule): string => (rule.convert === "kebab" ? kebab(s) : s);

function render(template: string, ctx: Ctx): string {
  const entryValue = ctx.entry?.id ?? ctx.value;
  const replacements: Record<string, string> = {
    node: ctx.node.id,
    type: ctx.node.type,
    field: ctx.key ?? "",
    key: ctx.key ?? "",
    value: ctx.value === undefined ? "" : String(ctx.value),
    entry: entryValue === undefined ? "" : String(entryValue),
    target: ctx.target ?? "",
    detail: ctx.detail ?? "",
    first: ctx.first ?? "",
    ref: ctx.ref ?? (ctx.value === undefined ? "" : String(ctx.value)),
    converted: ctx.converted ?? "",
    values: (ctx.values ?? []).join("|"),
    keys: (ctx.keys ?? []).join(", "),
  };
  return template.replace(/\{([a-z_]+)\}/g, (_m, name: string) => replacements[name] ?? "");
}

function whenHolds(rule: Rule, entry: Record<string, unknown>): boolean {
  const when = rule.when;
  if (!when) return true;
  const value = entry[when.member] ?? when.default;
  if (when.equals !== undefined) return value === when.equals;
  if (when.in !== undefined) return typeof value === "string" && when.in.includes(value);
  return false;
}

function blank(x: unknown): boolean {
  return x === undefined || x === null || (typeof x === "string" && x.trim() === "");
}

/** The capture-group count of a valid regex — the same probe the legacy ops validator used. */
function captureGroups(source: string): number {
  const re = new RegExp(`(?:${source})|()`);
  return (re.exec("")?.length ?? 2) - 2;
}

interface NodeBook {
  byType: Map<string, Map<string, ValidationNode>>;
}

function nodeBook(nodes: Iterable<ValidationNode>): NodeBook {
  const byType = new Map<string, Map<string, ValidationNode>>();
  for (const node of nodes) {
    const key = `${node.pack ?? ""}:${node.type}`;
    let bucket = byType.get(key);
    if (!bucket) byType.set(key, (bucket = new Map()));
    bucket.set(node.id, node);
  }
  return { byType };
}

function typeNodes(
  book: NodeBook,
  packName: string | undefined,
  spec: string,
): Map<string, ValidationNode> {
  const parsed = parseToType(spec);
  const packKey = parsed.pack ?? packName ?? "";
  return book.byType.get(`${packKey}:${parsed.type}`) ?? new Map();
}

function emit(
  out: Finding[],
  rule: Rule,
  node: ValidationNode,
  message: string,
  severity?: Finding["severity"],
): void {
  out.push({
    severity: severity ?? rule.severity ?? "error",
    kind: (rule.kind ?? `${node.pack ?? "pack"}_${node.type}`) as Finding["kind"],
    item: node.id,
    path: node.path,
    message,
  });
}

function scalarRule(rule: Rule, node: ValidationNode, book: NodeBook, out: Finding[]): void {
  const value = node.fields[rule.field ?? ""];
  if (value === undefined || value === null) return;
  const ctx: Ctx = { node, value, values: rule.values, keys: rule.keys };
  switch (rule.rule) {
    case "field_in":
      if (typeof value === "string" && !(rule.values ?? []).includes(value)) {
        emit(out, rule, node, render(rule.message, ctx));
      }
      return;
    case "field_ref": {
      if (typeof value !== "string" || !value.trim()) return;
      const wanted = convert(value, rule);
      // `types` admits a ref naming a node of any listed type (TE-0657) —
      // a unit's companion may be a machine or an App
      const specs = rule.types ?? (rule.type !== undefined ? [rule.type] : []);
      const known = specs.some((spec) => typeNodes(book, node.pack, spec).has(wanted));
      if (!known) {
        emit(out, rule, node, render(rule.message, { ...ctx, value, converted: wanted }));
      }
      return;
    }
    case "field_value_in_members": {
      if (typeof value !== "string" || !value.trim()) return;
      const members = new Set(
        entriesOf(node.fields[rule.list ?? ""])
          .map((entry) => entry[rule.list_member ?? ""])
          .filter((x): x is string => typeof x === "string"),
      );
      if (!members.has(value)) emit(out, rule, node, render(rule.message, ctx));
      return;
    }
    case "object_keys": {
      if (!isObject(value)) return;
      const allowed = new Set(rule.keys ?? []);
      for (const key of Object.keys(value)) {
        if (!allowed.has(key)) emit(out, rule, node, render(rule.message, { ...ctx, key }));
      }
      return;
    }
    case "object_value_forbidden_pattern": {
      if (!isObject(value)) return;
      const re = new RegExp(rule.pattern!, "i");
      for (const [key, entryValue] of Object.entries(value)) {
        // `member` scopes the scan to one subkey (TE-0657) — de.account
        // holds a reference, the sibling fields are not secrets
        if (rule.member !== undefined && key !== rule.member) continue;
        if (typeof entryValue === "string" && re.test(entryValue)) {
          emit(out, rule, node, render(rule.message, { ...ctx, key, value: entryValue }));
        }
      }
      return;
    }
    case "regex_capture_groups": {
      if (typeof value !== "string") return;
      try {
        const groups = captureGroups(value);
        if (groups !== rule.capture_groups) {
          emit(
            out,
            rule,
            node,
            render(rule.message, {
              ...ctx,
              detail: `must have exactly ${rule.capture_groups === 1 ? "one" : rule.capture_groups} capture group${rule.capture_groups === 1 ? "" : "s"} (has ${groups})`,
            }),
          );
        }
      } catch (e) {
        emit(
          out,
          rule,
          node,
          render(rule.message, {
            ...ctx,
            detail: `is not a valid regular expression: ${(e as Error).message}`,
          }),
        );
      }
      return;
    }
    case "ref_member": {
      const candidate = text(value);
      const ref = text(node.fields[rule.ref_field ?? ""]);
      if (!candidate || !ref) return;
      const targetNode = typeNodes(book, node.pack, rule.type!).get(convert(ref, rule));
      if (!targetNode) return; // the reference rule owns the missing-node finding
      const members = entriesOf(targetNode.fields[rule.list ?? ""])
        .map((entry) => entry[rule.list_member ?? ""])
        .filter((x): x is string => typeof x === "string");
      if (!members.includes(candidate)) {
        emit(out, rule, node, render(rule.message, { ...ctx, target: convert(ref, rule) }));
      }
      return;
    }
  }
}

function listRules(rule: Rule, node: ValidationNode, book: NodeBook, out: Finding[]): void {
  const list = entriesOf(node.fields[rule.field ?? ""]);
  if (!list.length) return;
  const member = rule.member ?? "";
  switch (rule.rule) {
    case "unique_member": {
      const seen = new Set<string>();
      for (const entry of list) {
        const value = entry[member];
        if (typeof value !== "string") continue;
        if (seen.has(value)) {
          emit(out, rule, node, render(rule.message, { node, entry, value }));
        }
        seen.add(value);
      }
      return;
    }
    case "required_member":
      for (const entry of list) {
        if (!whenHolds(rule, entry)) continue;
        if (blank(entry[member])) {
          emit(
            out,
            rule,
            node,
            render(rule.message, {
              node,
              entry,
              value: entry[rule.when?.member ?? ""] ?? rule.when?.default,
            }),
          );
        }
      }
      return;
    case "forbidden_member":
      for (const entry of list) {
        if (!whenHolds(rule, entry)) continue;
        if (entry[member] !== undefined) {
          emit(
            out,
            rule,
            node,
            render(rule.message, {
              node,
              entry,
              value: entry[rule.when?.member ?? ""] ?? rule.when?.default,
            }),
          );
        }
      }
      return;
    case "member_in":
      for (const entry of list) {
        const value = entry[member];
        if (typeof value === "string" && !(rule.values ?? []).includes(value)) {
          emit(out, rule, node, render(rule.message, { node, entry, value, values: rule.values }));
        }
      }
      return;
    case "member_ref":
      for (const entry of list) {
        const raw = entry[member];
        if (typeof raw !== "string" || !raw.trim()) continue;
        let candidate = raw;
        if (rule.delimiter !== undefined) {
          const cut = candidate.indexOf(rule.delimiter);
          if (cut !== -1) candidate = candidate.slice(0, cut);
        }
        const wanted = convert(candidate, rule);
        if (!typeNodes(book, node.pack, rule.type!).has(wanted)) {
          emit(out, rule, node, render(rule.message, { node, entry, value: wanted, target: raw }));
        }
      }
      return;
    case "edge_member":
      for (const entry of list) {
        const raw = entry[member];
        if (typeof raw !== "string" || !raw.trim()) continue;
        const delimiter = rule.delimiter!;
        const cut = raw.indexOf(delimiter);
        const machinePart = cut === -1 ? raw : raw.slice(0, cut);
        const appPart =
          cut === -1 ? undefined : raw.slice(cut + delimiter.length).trim() || undefined;
        const machineId = convert(machinePart, rule);
        const machine = typeNodes(book, node.pack, rule.type!).get(machineId);
        const base: Ctx = { node, entry, value: raw, target: machineId, ref: raw };
        if (!machine) {
          emit(out, rule, node, render(rule.machine_message!, { ...base, value: machineId }));
          continue;
        }
        const members = entriesOf(machine.fields[rule.list ?? ""])
          .map((x) => x[rule.list_member ?? ""])
          .filter((x): x is string => typeof x === "string");
        if (
          appPart !== undefined &&
          !members.some((x) => x.trim().toLowerCase() === appPart.trim().toLowerCase())
        ) {
          emit(out, rule, node, render(rule.app_message!, { ...base, value: appPart }));
        }
        if (
          appPart === undefined &&
          members.length > 0 &&
          whenHolds(rule, entry) &&
          rule.required_message !== undefined
        ) {
          emit(
            out,
            rule,
            node,
            render(rule.required_message, base),
            rule.required_severity ?? rule.severity ?? "warning",
          );
        }
      }
      return;
  }
}

type ProfileRuleSet = { required?: string[]; optional?: string[] };

/** The profile ids a node's profile field carries — strings only, trimmed. */
function profileFieldValues(value: unknown): string[] {
  const list = Array.isArray(value) ? value : [value];
  return list
    .filter((x): x is string => typeof x === "string" && x.trim() !== "")
    .map((x) => x.trim());
}

/**
 * TE-0847: the required headings the node's selected profiles union.
 * Common rules apply to any non-empty selection; a profile's rules apply
 * when its stored id matches a declared profile id case-insensitively.
 * The map key is the lowercased heading so two profiles sharing one
 * required heading still produce one check.
 */
function requiredProfileSections(
  type: Pack["types"][number],
  pack: Pack,
  selected: string[],
): Map<string, string> {
  const out = new Map<string, string>();
  const ps = type.profile_sections;
  if (ps === undefined || selected.length === 0) return out;
  const add = (rules: ProfileRuleSet | undefined) => {
    for (const heading of rules?.required ?? []) {
      const key = heading.toLowerCase();
      if (!out.has(key)) out.set(key, heading);
    }
  };
  add(ps.common);
  const declared = new Map((pack.profiles ?? []).map((p) => [p.id.toLowerCase(), p.id]));
  const rulesByProfile = new Map<string, ProfileRuleSet>();
  for (const [key, rules] of Object.entries(ps.profiles ?? {})) {
    const canonical = declared.get(key.toLowerCase()) ?? key;
    rulesByProfile.set(canonical.toLowerCase(), rules);
  }
  for (const value of selected) {
    const id = declared.get(value.toLowerCase());
    if (id === undefined) continue;
    add(rulesByProfile.get(id.toLowerCase()));
  }
  return out;
}

/**
 * Evaluate every type's declared validation rules over one node set.
 * `nodes` may be indexed kernel nodes or the same fields in a synchronous
 * document load — both paths run the identical rule mechanics.
 */
export function validationRuleFindings(
  packs: Iterable<Pack>,
  nodes: Iterable<ValidationNode>,
): Finding[] {
  const all = [...nodes];
  const book = nodeBook(all);
  const out: Finding[] = [];
  const specs = new Map<
    string,
    { pack: Pack; type: Pack["types"][number]; rules: Rule[] }
  >();
  for (const pack of packs) {
    for (const type of pack.types) {
      if (type.validate?.length || type.profile_sections !== undefined) {
        specs.set(`${pack.name}:${type.id}`, {
          pack,
          type,
          rules: type.validate ?? [],
        });
      }
    }
  }
  for (const node of all) {
    const spec = specs.get(`${node.pack ?? ""}:${node.type}`);
    if (!spec) continue;
    for (const rule of spec.rules) {
      if (
        rule.rule === "unique_node" ||
        rule.rule === "unique_field" ||
        rule.rule === "unique_target"
      )
        continue; // evaluated once per type below
      if (rule.field === undefined) continue;
      if (
        rule.rule === "field_in" ||
        rule.rule === "field_ref" ||
        rule.rule === "field_value_in_members" ||
        rule.rule === "object_keys" ||
        rule.rule === "object_value_forbidden_pattern" ||
        rule.rule === "regex_capture_groups" ||
        rule.rule === "ref_member"
      ) {
        scalarRule(rule, node, book, out);
      } else {
        listRules(rule, node, book, out);
      }
    }
  }

  // Node-id uniqueness is type-level rather than field-level: document
  // files may carry the same id. Report the later node and name the first
  // path, matching the long-standing ops validation message.
  const firstSeen = new Map<string, ValidationNode>();
  const reported = new Set<string>();
  for (const node of all) {
    const spec = specs.get(`${node.pack ?? ""}:${node.type}`);
    const rule = spec?.rules.find((r) => r.rule === "unique_node");
    if (!rule) continue;
    const key = `${node.pack ?? ""}:${node.type}:${node.id}`;
    const first = firstSeen.get(key);
    if (first && !reported.has(key)) {
      reported.add(key);
      emit(out, rule, node, render(rule.message, { node, first: first.path }));
    } else if (!first) {
      firstSeen.set(key, node);
    }
  }

  // Cross-node uniqueness rules (TE-0657), evaluated once per type like
  // unique_node. `when` reads the node's own fields — a status filter
  // keeps retired units out of the active-only checks.
  for (const [key, spec] of specs) {
    const typeRules = spec.rules.filter(
      (r) => r.rule === "unique_field" || r.rule === "unique_target",
    );
    if (!typeRules.length) continue;
    const sep = key.indexOf(":");
    const packName = key.slice(0, sep);
    const typeId = key.slice(sep + 1);
    const members = all.filter((n) => n.type === typeId && (n.pack ?? "") === packName);
    for (const rule of typeRules) {
      if (rule.field === undefined) continue;
      if (rule.rule === "unique_field") {
        // group by the value at field[.path][member] — two nodes of the
        // type carrying the same stored value collide
        const seen = new Map<string, ValidationNode>();
        for (const node of members) {
          if (rule.when && !whenHolds(rule, node.fields)) continue;
          const v = ruleFieldValue(node.fields, rule.field, rule.member);
          if (typeof v !== "string" || !v.trim()) continue;
          const first = seen.get(v);
          if (first) {
            emit(out, rule, node, render(rule.message, { node, value: v, first: first.id }));
          } else {
            seen.set(v, node);
          }
        }
      } else {
        // unique_target: group by the node the ref field resolves to,
        // counting only targets of `type` — an App companion shared by
        // two units is not a machine conflict
        const bucket = typeNodes(book, packName, rule.type ?? "");
        const seen = new Map<string, ValidationNode>();
        for (const node of members) {
          if (rule.when && !whenHolds(rule, node.fields)) continue;
          const raw = edgeRef(node.fields[rule.field]);
          if (typeof raw !== "string" || !raw.trim()) continue;
          const target = bucket.get(raw);
          if (!target) continue;
          const first = seen.get(target.id);
          if (first) {
            emit(out, rule, node, render(rule.message, { node, value: raw, target: target.id, first: first.id }));
          } else {
            seen.set(target.id, node);
          }
        }
      }
    }
  }

  // TE-0847: profile section rules — required headings union across the
  // selected profiles; absent or blank content is a finding, never a rewrite
  for (const node of all) {
    const spec = specs.get(`${node.pack ?? ""}:${node.type}`);
    if (spec === undefined) continue;
    const type = spec.type;
    if (type.profile_field === undefined || type.profile_sections === undefined) continue;
    const selected = profileFieldValues(node.fields[type.profile_field]);
    if (selected.length === 0) continue;
    for (const [key, heading] of requiredProfileSections(type, spec.pack, selected)) {
      const occurrences = (node.sections ?? []).filter(
        (s) => s.heading.trim().toLowerCase() === key,
      );
      if (occurrences.some((s) => s.body.trim() !== "")) continue;
      out.push({
        severity: "warning",
        kind: "missing_section",
        item: node.id,
        path: node.path,
        message: occurrences.length
          ? `${node.id} section '${heading}' is empty`
          : `${node.id} misses required section '${heading}'`,
      });
    }
  }
  return out;
}

/** The stored value a type-level rule reads: `field` walks a dotted
 *  object path, then `member` reads one subkey of the object it lands on. */
function ruleFieldValue(
  fields: Record<string, unknown>,
  field: string,
  member?: string,
): unknown {
  const segs = field.split(".");
  let v: unknown = fields[segs[0]!];
  for (const s of segs.slice(1)) v = isObject(v) ? v[s] : undefined;
  if (member !== undefined) v = isObject(v) ? v[member] : undefined;
  return v;
}

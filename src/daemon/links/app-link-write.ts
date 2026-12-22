import { readFile } from "node:fs/promises";
import { relative, resolve, sep } from "node:path";
import YAML from "yaml";
import {
  APP_LINK_FIELD,
  appLinksOf,
  appRefKey,
  formatAppRef,
  parseAppRef,
  tryParseAppRef,
} from "../../core/address/app-ref.js";
import { sameWorkspaceName } from "../../core/config/config.js";
import { editDocumentFrontmatter } from "../../core/files/documents.js";
import type { IndexedItem } from "../../core/index/index.js";
import { ConflictError, NotFoundError, ValidationError } from "../../core/model/errors.js";
import { AppPublication, type AppPublicationGrant } from "../../core/model/workspace.js";
import { appDocumentTypeIds } from "../../core/ops/apps.js";
import { parseToType, type Pack } from "../../core/pack/index.js";
import { APPS_PACK } from "../../core/pack/load.js";
import {
  resolveAppName,
  type AppNameEntry,
  type AppNameLink,
  type AppNameResolution,
} from "../../core/route/app-resolution.js";
import type { WorkspaceRuntime } from "../server/context.js";
import { writeFileAtomic } from "../store/atomic.js";
import { appNode } from "./app-access.js";

/** The human's `te apps link` input after the CLI and route coercion. */
export interface AppLinkWriteInput {
  consumerApp: string;
  target: string;
  name?: string;
  purpose?: string;
  publishSections?: string[];
  publishFields?: string[];
  dryRun?: boolean;
}

export interface AppLinkWriteSideResult {
  workspace: string;
  app_id: string;
  file: string;
  changed: boolean;
  diff?: string;
}

export interface AppLinkWriteResult {
  target: string;
  name: string;
  dry_run: boolean;
  consumer: AppLinkWriteSideResult;
  producer: AppLinkWriteSideResult & {
    requested: boolean;
    published: boolean;
  };
  publish_command?: string;
}

/** Test seam for the two-file transaction. Production uses the atomic writer. */
export const appLinkWriteDeps = {
  readFile: async (path: string): Promise<string> => readFile(path, "utf8"),
  writeFile: writeFileAtomic,
};

type YamlMap = YAML.YAMLMap<unknown, unknown>;

type AppSide = {
  wsr: WorkspaceRuntime;
  workspace: string;
  node: IndexedItem;
  pack: Pack;
  path: string;
  file: string;
};

type LinkPlan = {
  localName: string;
  qualifiedTarget: string;
  purpose?: string;
  addUse: boolean;
  addLink?: Record<string, unknown>;
  updatePurposeAt?: number;
};

type PublicationEdit =
  | { kind: "none" }
  | { kind: "add"; grant: Record<string, unknown> }
  | { kind: "update"; index: number; grant: AppPublicationGrant; fields: string[]; sections: string[] };

type PublicationPlan = {
  shape: "missing" | "object" | "array" | "invalid";
  publishedBefore: boolean;
  publishedAfter: boolean;
  edit: PublicationEdit;
};

type PreparedSide = {
  side: AppSide;
  before: string;
  after: string;
  changed: boolean;
  diff: string;
};

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const namesOf = (value: string | string[] | undefined): string[] =>
  value === undefined ? [] : Array.isArray(value) ? value : [value];

function pairOf(map: YamlMap, key: string) {
  return map.items.find((pair) => YAML.isScalar(pair.key) && pair.key.value === key);
}

function topPair(document: YAML.Document, key: string) {
  if (!YAML.isMap(document.contents)) return undefined;
  return pairOf(document.contents, key);
}

function copyNodeComments(from: unknown, to: unknown): void {
  if (!YAML.isNode(from) || !YAML.isNode(to)) return;
  if (from.comment !== undefined) to.comment = from.comment;
  if (from.commentBefore !== undefined) to.commentBefore = from.commentBefore;
  if (from.spaceBefore !== undefined) to.spaceBefore = from.spaceBefore;
}

function replacePairValue(
  document: YAML.Document,
  pair: { value: unknown },
  value: unknown,
  flow = false,
): void {
  const node = document.createNode(value);
  if (flow && YAML.isSeq(node)) node.flow = true;
  copyNodeComments(pair.value, node);
  pair.value = node;
}

function setMapValue(
  document: YAML.Document,
  map: YamlMap,
  key: string,
  value: unknown,
  flow = false,
): void {
  const pair = pairOf(map, key);
  if (pair) {
    replacePairValue(document, pair, value, flow);
    return;
  }
  const node = document.createNode(value);
  if (flow && YAML.isSeq(node)) node.flow = true;
  map.add({ key, value: node });
}

function addSeqValue(document: YAML.Document, seq: YAML.YAMLSeq<unknown>, value: unknown): void {
  seq.add(document.createNode(value));
}

function workspaceFile(root: string, path: string): string {
  return relative(root, path).split(sep).join("/");
}

function appSide(
  wsr: WorkspaceRuntime,
  workspace: string,
  input: string,
  role: string,
): AppSide {
  const node = appNode(wsr.store.idx, input);
  if (!node) throw new NotFoundError(`${role} App '${input}' not found in workspace '${workspace}'`);
  const pack = wsr.store.idx.loadedPacks().find((p) => p.name === APPS_PACK);
  if (!pack) throw new ValidationError(`workspace '${workspace}' has no Apps pack`);
  const path = resolve(wsr.ws.plansDir, node.path);
  return { wsr, workspace, node, pack, path, file: workspaceFile(wsr.ws.root, path) };
}

/** The App-link relation field, derived from the pack rather than named as a literal. */
function appUsesField(pack: Pack): string {
  const types = appDocumentTypeIds(pack);
  const relation = (pack.relations ?? []).find((r) => {
    if (!r.resolve) return false;
    const targets = (r.to ?? []).map(parseToType);
    const targetsApp =
      targets.some((t) => types.has(t.type) && (t.pack === undefined || t.pack === APPS_PACK)) ||
      (targets.length === 0 && types.size > 0);
    return targetsApp && pack.types.some((t) => types.has(t.id) && t.fields?.includes(r.field));
  });
  if (!relation) throw new ValidationError("the Apps pack declares no App uses relation");
  return relation.field;
}

function appNodesOf(wsr: WorkspaceRuntime, pack: Pack): IndexedItem[] {
  const types = appDocumentTypeIds(pack);
  return [...wsr.store.idx.items.values(), ...wsr.store.idx.duplicateNodes].filter(
    (node) => types.has(node.meta.type) && wsr.store.idx.packOf(node) === pack,
  );
}

function localAppWithName(side: AppSide, name: string): IndexedItem | undefined {
  return appNodesOf(side.wsr, side.pack).find((node) => {
    const meta = node.meta as Record<string, unknown>;
    if (sameName(node.meta.id, name)) return true;
    if (typeof meta.repo === "string" && sameName(meta.repo, name)) return true;
    const aliases = meta.aliases;
    return Array.isArray(aliases) && aliases.some((a) => typeof a === "string" && sameName(a, name));
  });
}

function entriesOf(wsr: WorkspaceRuntime, workspace: string): AppNameEntry[] {
  const pack = wsr.store.idx.loadedPacks().find((p) => p.name === APPS_PACK);
  if (!pack) return [];
  return appNodesOf(wsr, pack).map((node) => {
    const meta = node.meta as Record<string, unknown>;
    const aliases = Array.isArray(meta.aliases)
      ? meta.aliases.filter((a): a is string => typeof a === "string")
      : [];
    return {
      workspace,
      id: node.meta.id,
      aliases,
      ...(typeof meta.repo === "string" ? { repo: meta.repo } : {}),
    };
  });
}

function declaredLinksOf(wsr: WorkspaceRuntime, pack: Pack): AppNameLink[] {
  return appNodesOf(wsr, pack).flatMap((node) =>
    appLinksOf(node.meta).map((link) => {
      const aliases = (link as unknown as Record<string, unknown>).aliases;
      return {
        name: link.name,
        target: link.target,
        ...(Array.isArray(aliases)
          ? { aliases: aliases.filter((a): a is string => typeof a === "string") }
          : {}),
      };
    }),
  );
}

function resolutionScope(
  workspaces: Map<string, WorkspaceRuntime>,
  consumerWorkspace: string,
  consumer: WorkspaceRuntime,
  consumerPack: Pack,
): { workspace: string; entries: AppNameEntry[]; links: AppNameLink[] } {
  return {
    workspace: consumerWorkspace,
    entries: [...workspaces.entries()].flatMap(([name, wsr]) => entriesOf(wsr, name)),
    links: declaredLinksOf(consumer, consumerPack),
  };
}

function resolutionOrThrow(
  resolution: AppNameResolution,
  input: string,
): Extract<AppNameResolution, { status: "resolved" }> {
  if (resolution.status === "ambiguous") {
    throw new ValidationError(`App '${input}' is ambiguous — pick one of ${resolution.choices.join(", ")}`);
  }
  if (resolution.status === "not_found") throw new NotFoundError(resolution.message);
  return resolution;
}

function stringListField(raw: unknown, field: string, side: AppSide): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.some((v) => typeof v !== "string")) {
    throw new ValidationError(
      `${side.workspace}:${side.node.meta.id} field '${field}' must be a list of strings before it can be edited`,
    );
  }
  return raw as string[];
}

function normalizedTargetKey(target: string): string {
  const parsed = tryParseAppRef(target);
  return parsed ? appRefKey(parsed) : target.trim().toLowerCase();
}

function consumerPlan(
  consumer: AppSide,
  producer: AppSide,
  input: AppLinkWriteInput,
  qualifiedTarget: string,
): LinkPlan {
  const targetKey = appRefKey(parseAppRef(qualifiedTarget));
  const producerId = producer.node.meta.id;
  const localName = (input.name ?? producerId).trim();
  if (!localName) throw new ValidationError("the local link name is empty");
  const purpose = input.purpose?.trim() ? input.purpose.trim() : undefined;

  const local = localAppWithName(consumer, localName);
  if (local) {
    throw new ValidationError(
      `local name '${localName}' is already the local App '${local.meta.id}' in workspace '${consumer.workspace}'`,
    );
  }

  const rawLinks = (consumer.node.meta as Record<string, unknown>)[APP_LINK_FIELD];
  if (rawLinks !== undefined && !Array.isArray(rawLinks)) {
    throw new ValidationError(
      `${consumer.workspace}:${consumer.node.meta.id} field '${APP_LINK_FIELD}' must be a list before it can be edited`,
    );
  }
  const links: Array<Record<string, unknown> & { name: string; target: string; index: number }> = (
    (rawLinks as unknown[] | undefined) ?? []
  ).map((entry, index) => {
    const rec = entry as Record<string, unknown>;
    if (
      !entry ||
      typeof entry !== "object" ||
      Array.isArray(entry) ||
      typeof rec.name !== "string" ||
      typeof rec.target !== "string"
    ) {
      throw new ValidationError(
        `${consumer.workspace}:${consumer.node.meta.id} has a malformed links entry at position ${index + 1}`,
      );
    }
    return { ...rec, name: rec.name, target: rec.target, index };
  });
  const linkNames = (l: Record<string, unknown> & { name: string }): string[] => {
    const aliases = Array.isArray(l.aliases)
      ? l.aliases.filter((a): a is string => typeof a === "string")
      : [];
    return [l.name, ...aliases];
  };
  const sameLocal = links.filter((l) => linkNames(l).some((n) => sameName(n, localName)));
  const conflicting = sameLocal.find((l) => normalizedTargetKey(l.target) !== targetKey);
  if (conflicting) {
    throw new ValidationError(
      `local name '${localName}' already points to '${conflicting.target}'`,
    );
  }
  const existing = sameLocal.find((l) => sameName(l.name, localName));

  const usesField = appUsesField(consumer.pack);
  const uses = stringListField(
    (consumer.node.meta as Record<string, unknown>)[usesField],
    usesField,
    consumer,
  );
  const addUse = !uses.some((u) => sameName(u, localName));

  let addLink: Record<string, unknown> | undefined;
  let updatePurposeAt: number | undefined;
  if (!existing) {
    addLink = {
      name: localName,
      target: qualifiedTarget,
      ...(purpose !== undefined ? { purpose } : {}),
    };
  } else if (purpose !== undefined && existing.purpose !== purpose) {
    updatePurposeAt = existing.index;
  }
  return { localName, qualifiedTarget, purpose, addUse, addLink, updatePurposeAt };
}

function applyConsumerPlan(document: YAML.Document, plan: LinkPlan, usesField: string): void {
  if (plan.addUse) {
    const pair = topPair(document, usesField);
    if (!pair) {
      if (!YAML.isMap(document.contents)) throw new ValidationError("frontmatter root must be a mapping");
      setMapValue(document, document.contents, usesField, [plan.localName]);
    } else if (YAML.isSeq(pair.value)) {
      addSeqValue(document, pair.value, plan.localName);
    } else {
      setMapValue(document, document.contents as YamlMap, usesField, [plan.localName], true);
    }
  }
  const linksPair = () => topPair(document, APP_LINK_FIELD);
  if (plan.addLink) {
    const pair = linksPair();
    if (!pair) {
      if (!YAML.isMap(document.contents)) throw new ValidationError("frontmatter root must be a mapping");
      setMapValue(document, document.contents, APP_LINK_FIELD, [plan.addLink]);
    } else if (YAML.isSeq(pair.value)) {
      addSeqValue(document, pair.value, plan.addLink);
    } else {
      setMapValue(document, document.contents as YamlMap, APP_LINK_FIELD, [plan.addLink], true);
    }
  } else if (plan.updatePurposeAt !== undefined && plan.purpose !== undefined) {
    const pair = linksPair();
    const node = pair && YAML.isSeq(pair.value) ? pair.value.items[plan.updatePurposeAt] : undefined;
    if (!node || !YAML.isMap(node)) {
      throw new ValidationError("the links entry changed shape while the write was planned");
    }
    node.set("purpose", plan.purpose);
  }
}

function canonicalNames(requested: string[] | undefined, existing: string[], wrong: string): string[] {
  const out: string[] = [];
  for (const raw of requested ?? []) {
    const value = raw.trim();
    if (!value) continue;
    const hit = existing.find((e) => sameName(e, value));
    if (!hit) throw new NotFoundError(`${wrong} '${value}'`);
    if (!out.some((x) => sameName(x, hit))) out.push(hit);
  }
  return out;
}

function publicationPlan(
  producer: AppSide,
  consumerWorkspace: string,
  sections: string[],
  fields: string[],
  requested: boolean,
): PublicationPlan {
  const raw = (producer.node.meta as Record<string, unknown>).publishes;
  const shape =
    raw === undefined
      ? "missing"
      : Array.isArray(raw)
        ? "array"
        : raw && typeof raw === "object"
          ? "object"
          : "invalid";
  const parsed = raw === undefined ? undefined : AppPublication.safeParse(raw);
  const valid = raw === undefined || parsed?.success === true;
  if (!valid && requested) {
    throw new ValidationError(
      `${producer.workspace}:${producer.node.meta.id} field 'publishes' is malformed; fix it before te apps link edits it`,
    );
  }
  const grants: AppPublicationGrant[] =
    valid && parsed?.success
      ? Array.isArray(parsed.data)
        ? parsed.data
        : [parsed.data]
      : [];
  const indexed = grants.map((grant, index) => ({ grant, index }));
  const reaches = indexed.filter(({ grant }) =>
    namesOf(grant.to).some((to) => to === "*" || sameWorkspaceName(to, consumerWorkspace)),
  );
  const coveredSections = reaches.flatMap(({ grant }) => namesOf(grant.sections));
  const coveredFields = reaches.flatMap(({ grant }) => namesOf(grant.fields));
  const publishedBefore = coveredSections.length + coveredFields.length > 0;
  const missingSections = sections.filter((s) => !coveredSections.some((e) => sameName(e, s)));
  const missingFields = fields.filter((f) => !coveredFields.some((e) => sameName(e, f)));

  let edit: PublicationEdit = { kind: "none" };
  if (requested && (missingSections.length || missingFields.length)) {
    const explicit = reaches.find(({ grant }) => {
      const targets = namesOf(grant.to).map((to) => to.trim());
      return targets.length > 0 && targets.every((to) => sameWorkspaceName(to, consumerWorkspace));
    });
    if (explicit) {
      edit = {
        kind: "update",
        index: explicit.index,
        grant: explicit.grant,
        fields: missingFields,
        sections: missingSections,
      };
    } else {
      edit = {
        kind: "add",
        grant: {
          to: [consumerWorkspace],
          ...(missingFields.length ? { fields: missingFields } : {}),
          ...(missingSections.length ? { sections: missingSections } : {}),
        },
      };
    }
  }
  return {
    shape: valid ? shape : "invalid",
    publishedBefore,
    publishedAfter:
      publishedBefore || (requested && sections.length + fields.length > 0),
    edit,
  };
}

function applyPublicationEdit(
  document: YAML.Document,
  plan: PublicationPlan,
): void {
  if (plan.edit.kind === "none") return;
  if (!YAML.isMap(document.contents)) throw new ValidationError("frontmatter root must be a mapping");
  const root = document.contents;
  const pair = topPair(document, "publishes");
  if (plan.edit.kind === "add") {
    if (!pair) {
      setMapValue(document, root, "publishes", [plan.edit.grant]);
      return;
    }
    if (YAML.isSeq(pair.value) && plan.shape === "array") {
      addSeqValue(document, pair.value, plan.edit.grant);
      return;
    }
    if (YAML.isMap(pair.value) && plan.shape === "object") {
      const seq = document.createNode([]) as unknown as YAML.YAMLSeq<unknown>;
      seq.items.push(pair.value);
      addSeqValue(document, seq, plan.edit.grant);
      pair.value = seq;
      return;
    }
    throw new ValidationError("the publishes field changed shape while the write was planned");
  }

  let grantNode: unknown;
  if (plan.shape === "object" && pair && YAML.isMap(pair.value)) grantNode = pair.value;
  else if (plan.shape === "array" && pair && YAML.isSeq(pair.value)) {
    grantNode = pair.value.items[plan.edit.index];
  }
  if (!grantNode || !YAML.isMap(grantNode)) {
    throw new ValidationError("the publishes grant changed shape while the write was planned");
  }
  const additions: [string, string[]][] = [
    ["fields", plan.edit.fields],
    ["sections", plan.edit.sections],
  ];
  for (const [field, added] of additions) {
    if (!added.length) continue;
    const existingValues = namesOf(plan.edit.grant[field as "fields" | "sections"]);
    const merged = [...existingValues, ...added];
    const fieldPair = pairOf(grantNode, field);
    if (!fieldPair) {
      grantNode.add({ key: field, value: document.createNode(merged) });
    } else if (YAML.isSeq(fieldPair.value)) {
      for (const value of added) addSeqValue(document, fieldPair.value, value);
    } else {
      replacePairValue(document, fieldPair, merged, true);
    }
  }
}

function lineDiff(before: string, after: string, file: string): string {
  if (before === after) return "";
  const a = before.split("\n");
  const b = after.split("\n");
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const context = 3;
  const first = Math.max(0, start - context);
  const lastA = Math.min(a.length, endA + context);
  const lastB = Math.min(b.length, endB + context);
  const lines = [
    `--- a/${file}`,
    `+++ b/${file}`,
    `@@ -${first + 1},${lastA - first} +${first + 1},${lastB - first} @@`,
  ];
  for (let i = first; i < start && i < lastA; i++) lines.push(` ${a[i]}`);
  for (let i = start; i < endA; i++) lines.push(`-${a[i]}`);
  for (let i = start; i < endB; i++) lines.push(`+${b[i]}`);
  for (let i = Math.max(endA, start); i < lastA; i++) {
    if (i >= first + (start - first)) lines.push(` ${a[i]}`);
  }
  return lines.join("\n");
}

function shellWord(value: string): string {
  if (/^[A-Za-z0-9_./:-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

function publishCommand(
  input: AppLinkWriteInput,
  consumer: AppSide,
  producer: AppSide,
  target: string,
  localName: string,
): string {
  const words = ["te", "apps", "link", consumer.node.meta.id, target];
  if (input.name !== undefined) words.push("--name", localName);
  const purpose = input.purpose?.trim();
  if (purpose) words.push("--purpose", purpose);
  const purposeSection = producer.node.sections.find((s) => sameName(s.heading, "Purpose"));
  const section = purposeSection ?? producer.node.sections[0];
  if (section) words.push("--publish", section.heading.trim());
  else {
    const field = [...(producer.node.stored_fields ?? new Set<string>())].find(
      (f) => f === "title",
    ) ?? [...(producer.node.stored_fields ?? new Set<string>())].find((f) => f !== "publishes");
    if (field) words.push("--publish-fields", field);
  }
  words.push("--ws", consumer.workspace);
  return words.map(shellWord).join(" ");
}

async function prepareConsumer(
  side: AppSide,
  producer: AppSide,
  input: AppLinkWriteInput,
  qualifiedTarget: string,
): Promise<PreparedSide & { plan: LinkPlan }> {
  const before = await appLinkWriteDeps.readFile(side.path);
  const plan = consumerPlan(side, producer, input, qualifiedTarget);
  const usesField = appUsesField(side.pack);
  const edited = editDocumentFrontmatter(
    before,
    (document) => applyConsumerPlan(document, plan, usesField),
    side.path,
  );
  return {
    side,
    plan,
    before,
    after: edited.text,
    changed: edited.changed,
    diff: lineDiff(before, edited.text, side.file),
  };
}

async function prepareProducer(
  side: AppSide,
  consumerWorkspace: string,
  sections: string[],
  fields: string[],
  requested: boolean,
): Promise<PreparedSide & { plan: PublicationPlan }> {
  const before = await appLinkWriteDeps.readFile(side.path);
  const plan = publicationPlan(side, consumerWorkspace, sections, fields, requested);
  const edited = editDocumentFrontmatter(
    before,
    (document) => applyPublicationEdit(document, plan),
    side.path,
  );
  return {
    side,
    plan,
    before,
    after: edited.text,
    changed: edited.changed,
    diff: lineDiff(before, edited.text, side.file),
  };
}

async function reload(side: AppSide): Promise<void> {
  await side.wsr.store.reloadDocument(side.path);
}

/**
 * Write one consumer App link and, when requested, one producer publication
 * grant. Both file edits are planned and validated before the first write;
 * a failed producer write restores the consumer bytes before the error returns.
 */
export async function writeAppLink(args: {
  consumer: WorkspaceRuntime;
  consumerWorkspace: string;
  producer: WorkspaceRuntime;
  producerWorkspace: string;
  workspaces: Map<string, WorkspaceRuntime>;
  input: AppLinkWriteInput;
}): Promise<AppLinkWriteResult> {
  const { consumerWorkspace, producerWorkspace, input } = args;
  if (sameWorkspaceName(consumerWorkspace, producerWorkspace)) {
    throw new ValidationError(
      `target workspace '${producerWorkspace}' is the consumer workspace; name an App in another workspace`,
    );
  }
  parseAppRef(input.target);
  const consumerPack = args.consumer.store.idx.loadedPacks().find((p) => p.name === APPS_PACK);
  if (!consumerPack) throw new ValidationError(`workspace '${consumerWorkspace}' has no Apps pack`);
  const scope = resolutionScope(args.workspaces, consumerWorkspace, args.consumer, consumerPack);
  const consumerResolution = resolutionOrThrow(
    resolveAppName(input.consumerApp, scope),
    input.consumerApp,
  );
  if (!sameWorkspaceName(consumerResolution.workspace, consumerWorkspace)) {
    throw new ValidationError(
      `consumer App '${input.consumerApp}' resolves to '${consumerResolution.ref}', not to an App of workspace '${consumerWorkspace}'`,
    );
  }
  const targetResolution = resolutionOrThrow(resolveAppName(input.target, scope), input.target);
  if (!sameWorkspaceName(targetResolution.workspace, producerWorkspace)) {
    throw new ValidationError(
      `target '${input.target}' resolves to '${targetResolution.ref}', not to workspace '${producerWorkspace}'`,
    );
  }
  const consumer = appSide(args.consumer, consumerWorkspace, consumerResolution.id, "consumer");
  const producer = appSide(args.producer, producerWorkspace, targetResolution.id, "producer");
  const producerId = producer.node.meta.id;
  const qualifiedTarget = formatAppRef({ workspace: producerWorkspace, app: producerId });

  const sections = canonicalNames(
    input.publishSections,
    producer.node.sections.map((s) => s.heading.trim()),
    `producer App '${qualifiedTarget}' has no section`,
  );
  const storedFields = [...(producer.node.stored_fields ?? new Set<string>())].filter(
    (f) => f !== "publishes",
  );
  const fields = canonicalNames(
    input.publishFields,
    storedFields,
    `producer App '${qualifiedTarget}' has no field`,
  );
  const publishRequested = sections.length + fields.length > 0;

  const preparedConsumer = await prepareConsumer(consumer, producer, input, qualifiedTarget);
  const preparedProducer = await prepareProducer(
    producer,
    consumerWorkspace,
    sections,
    fields,
    publishRequested,
  );

  const resultFor = (prepared: PreparedSide): AppLinkWriteSideResult => ({
    workspace: prepared.side.workspace,
    app_id: prepared.side.node.meta.id,
    file: prepared.side.file,
    changed: prepared.changed,
    ...(prepared.changed ? { diff: prepared.diff } : {}),
  });

  if (input.dryRun) {
    return {
      target: qualifiedTarget,
      name: preparedConsumer.plan.localName,
      dry_run: true,
      consumer: resultFor(preparedConsumer),
      producer: {
        ...resultFor(preparedProducer),
        requested: publishRequested,
        published: preparedProducer.plan.publishedAfter,
      },
      ...(!publishRequested && !preparedProducer.plan.publishedBefore
        ? {
            publish_command: publishCommand(
              input,
              consumer,
              producer,
              qualifiedTarget,
              preparedConsumer.plan.localName,
            ),
          }
        : {}),
    };
  }

  let consumerWritten = false;
  let writeStage: "consumer" | "producer" = "consumer";
  try {
    if (preparedConsumer.changed) {
      await appLinkWriteDeps.writeFile(consumer.path, preparedConsumer.after);
      consumerWritten = true;
    }
    writeStage = "producer";
    if (preparedProducer.changed) {
      await appLinkWriteDeps.writeFile(producer.path, preparedProducer.after);
    }
  } catch (e) {
    if (writeStage === "consumer") {
      throw new ConflictError(`consumer write failed before the producer write — ${(e as Error).message}`);
    }
    if (consumerWritten) {
      try {
        await appLinkWriteDeps.writeFile(consumer.path, preparedConsumer.before);
        await reload(consumer);
      } catch (restoreError) {
        throw new ConflictError(
          `producer write failed and the consumer restore failed too: ${(restoreError as Error).message}; producer error: ${(e as Error).message}`,
        );
      }
    }
    throw new ConflictError(
      consumerWritten
        ? `producer write failed; the consumer document was restored — ${(e as Error).message}`
        : `producer write failed; the consumer document was not written — ${(e as Error).message}`,
    );
  }

  if (consumerWritten || preparedConsumer.changed) await reload(consumer);
  if (preparedProducer.changed) await reload(producer);

  return {
    target: qualifiedTarget,
    name: preparedConsumer.plan.localName,
    dry_run: false,
    consumer: resultFor(preparedConsumer),
    producer: {
      ...resultFor(preparedProducer),
      requested: publishRequested,
      published: preparedProducer.plan.publishedAfter,
    },
    ...(!publishRequested && !preparedProducer.plan.publishedBefore
      ? {
          publish_command: publishCommand(
            input,
            consumer,
            producer,
            qualifiedTarget,
            preparedConsumer.plan.localName,
          ),
        }
      : {}),
  };
}

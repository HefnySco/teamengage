import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { Pack } from "../pack/load.js";
import { parseToType } from "../pack/load.js";

/** Generated folder ids: lowercase `f-` plus ten letters/digits. They never consume item numbers. */
export const FOLDER_ID_RE = /^f-[a-z0-9]{10}$/;

/** One virtual folder node, stored as one small YAML document. */
export const FolderNode = z
  .object({
    id: z.string().regex(FOLDER_ID_RE),
    name: z.string().min(1),
    pack: z.string().min(1),
    set: z.string().min(1),
    parent: z.string().regex(FOLDER_ID_RE).optional(),
    fields: z.record(z.unknown()).default({}),
    created: z.string().optional(),
    updated: z.string().optional(),
  })
  .strict();
export type FolderNode = z.infer<typeof FolderNode>;
type FolderSetSpec = NonNullable<Pack["folder_sets"]>[number];

/** The workspace-wide key of one folder set: `<pack>:<set>`. */
export function folderSetKey(pack: string, set: string): string {
  return `${pack}:${set}`;
}

/** A fresh collision-resistant folder id. It never matches an item id. */
export function newFolderId(): string {
  return `f-${randomBytes(8).toString("hex").slice(0, 10)}`;
}

/** The key a pack type carries inside `accepts`, qualified by the pack it names. */
export function folderTypeKey(ownPack: string, acceptsEntry: string): string {
  const q = parseToType(acceptsEntry);
  return `${q.pack ?? ownPack}:${q.type}`;
}

/** True when a folder set accepts this node type. `nodePack` is always explicit. */
export function folderSetAccepts(set: FolderSetSpec, ownPack: string, nodePack: string, type: string): boolean {
  return set.accepts.some((entry: string) => folderTypeKey(ownPack, entry) === `${nodePack}:${type}`);
}

/** The folder set accepting one node type, or undefined when no loaded set accepts it. */
export function acceptingFolderSet(
  packs: Map<string | undefined, Pack> | Pack[],
  nodePack: string,
  type: string,
): { packName: string; pack: Pack; set: FolderSetSpec; key: string } | undefined {
  const entries = Array.isArray(packs) ? packs.map((p) => [p.name, p] as const) : [...packs.entries()].map(([n, p]) => [n ?? p.name, p] as const);
  for (const [packName, pack] of entries) {
    for (const set of pack.folder_sets ?? []) {
      if (folderSetAccepts(set, pack.name, nodePack, type)) {
        return { packName, pack, set, key: folderSetKey(pack.name, set.id) };
      }
    }
  }
  return undefined;
}

/** Resolve a folder-set reference — `pack:set`, or a bare set id when exactly one loaded set has it. */
export function resolveFolderSet(
  packs: Map<string | undefined, Pack> | Pack[],
  ref: string,
): { packName: string; pack: Pack; set: FolderSetSpec; key: string } | undefined {
  const entries = Array.isArray(packs) ? packs.map((p) => [p.name, p] as const) : [...packs.entries()].map(([n, p]) => [n ?? p.name, p] as const);
  const matches: { packName: string; pack: Pack; set: FolderSetSpec; key: string }[] = [];
  const q = parseToType(ref);
  for (const [packName, pack] of entries) {
    if (q.pack !== undefined && q.pack !== pack.name) continue;
    const set = (pack.folder_sets ?? []).find((s) => s.id === q.type);
    if (set) matches.push({ packName, pack, set, key: folderSetKey(pack.name, set.id) });
  }
  return matches.length === 1 ? matches[0] : undefined;
}

/** Case-insensitive sibling-name key inside one folder set. */
export function folderNameKey(name: string): string {
  return name.trim().toLowerCase();
}

/** Validate one folder field value against the pack-declared descriptive kind. */
export function folderFieldValid(kind: string, value: unknown): boolean {
  switch (kind) {
    case "text":
    case "color":
    case "icon":
      return typeof value === "string";
    case "tag":
      return Array.isArray(value) && value.every((v) => typeof v === "string");
    case "order":
      return typeof value === "number" && Number.isFinite(value);
    default:
      return false;
  }
}

/** Would putting `folder` under `parent` create a cycle? */
export function folderCycle(folders: Map<string, FolderNode>, folder: string, parent: string | undefined): boolean {
  for (let cur = parent, seen = new Set<string>(); cur !== undefined;) {
    if (cur === folder || seen.has(cur)) return true;
    seen.add(cur);
    cur = folders.get(cur)?.parent;
  }
  return false;
}

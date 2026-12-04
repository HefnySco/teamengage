/** Folder references in markdown text (TE-0530 / F5). */

export interface FolderRefNode {
  id: string;
  name: string;
  parent?: string;
}

/** Inline reference form: `folder:` plus the stable folder id. Case is accepted and normalized. */
export const FOLDER_REF_RE = /\bfolder:(f-[a-z0-9]{10})\b/gi;

/** Remove fenced and inline code before scanning — code is literal text, never a reference. */
function withoutCode(text: string): string {
  const lines = String(text).replace(/\r\n/g, "\n").split("\n");
  let fence: string | undefined;
  const outside: string[] = [];
  for (const line of lines) {
    const mark = /^\s*(```|~~~)/.exec(line)?.[1];
    if (mark !== undefined) {
      fence = fence === undefined ? mark : fence === mark ? undefined : fence;
      continue;
    }
    if (fence !== undefined) continue;
    outside.push(line.replace(/`[^`]*`/g, " "));
  }
  return outside.join("\n");
}

/** The distinct folder ids referenced by markdown text, in first-use order. */
export function folderRefsInText(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const m of withoutCode(text).matchAll(FOLDER_REF_RE)) {
    const id = m[1].toLowerCase();
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/** Resolve every folder id to its current slash-separated path inside its set. */
export function folderPathMap(nodes: Iterable<FolderRefNode>): Map<string, string> {
  const byId = new Map<string, FolderRefNode>();
  for (const node of nodes) byId.set(node.id.toLowerCase(), node);
  const cache = new Map<string, string>();
  const resolve = (node: FolderRefNode, seen: Set<string>): string => {
    const id = node.id.toLowerCase();
    const hit = cache.get(id);
    if (hit !== undefined) return hit;
    if (node.parent === undefined || seen.has(id)) {
      cache.set(id, node.name);
      return node.name;
    }
    const parent = byId.get(node.parent.toLowerCase());
    const path = parent === undefined ? node.name : `${resolve(parent, new Set([...seen, id]))}/${node.name}`;
    cache.set(id, path);
    return path;
  };
  for (const node of byId.values()) resolve(node, new Set());
  return cache;
}

/** The current path of one folder id, or undefined when the folder is missing. */
export function folderPath(id: string, nodes: Iterable<FolderRefNode>): string | undefined {
  return folderPathMap(nodes).get(id.toLowerCase());
}

const escapeLinkLabel = (text: string): string =>
  text.replace(/\\/g, "\\\\").replace(/\[/g, "\\[").replace(/\]/g, "\\]");

/**
 * Render raw folder references as markdown links: the label is the current
 * path and the target keeps the stable `folder:<id>` address. Existing links
 * and code stay untouched, so a rendered document can be rendered again.
 */
export function renderFolderRefsMarkdown(text: string, nodes: Iterable<FolderRefNode>): string {
  const paths = folderPathMap(nodes);
  const protectedParts: string[] = [];
  const protect = (part: string): string => {
    protectedParts.push(part);
    return `\uE100${protectedParts.length - 1}\uE100`;
  };
  let work = String(text).replace(/(```[\s\S]*?```|~~~[\s\S]*?~~~)/g, (m) => protect(m));
  work = work.replace(/`[^`]*`/g, (m) => protect(m));
  work = work.replace(/\[[^\]]*\]\([^)\s]+\)/g, (m) => protect(m));
  work = work.replace(FOLDER_REF_RE, (m, id: string) => {
    const clean = id.toLowerCase();
    const path = paths.get(clean);
    return path === undefined ? m : `[${escapeLinkLabel(path)}](folder:${clean})`;
  });
  return work.replace(/\uE100(\d+)\uE100/g, (_m, i: string) => protectedParts[Number(i)]);
}

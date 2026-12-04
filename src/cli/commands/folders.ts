import { daemonApi } from "../client.js";
import { folderPathMap, renderFolderRefsMarkdown } from "../../core/files/folder-refs.js";

/** TE-0527: `te folders` — human folder tree management over the daemon API. */

const flag = (args: string[], n: string) => args.includes(n);
const opt = (args: string[], n: string) => {
  const i = args.indexOf(n);
  return i === -1 ? undefined : args[i + 1];
};
const wsQ = (args: string[]) => {
  const w = opt(args, "--ws");
  return w ? `ws=${encodeURIComponent(w)}` : "";
};
const withWs = (path: string, args: string[]) => {
  const q = wsQ(args);
  return q ? `${path}?${q}` : path;
};

/** Drop global flags and their values; command flags stay in place. */
function words(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--ws") {
      i += 1;
      continue;
    }
    if (args[i] === "--json") continue;
    out.push(args[i]);
  }
  return out;
}

interface ItemRow {
  id: string;
  title: string;
  type: string;
  status: string;
}

interface FolderRow {
  id: string;
  name: string;
  parent?: string;
  items: ItemRow[];
}

interface FolderSetRow {
  key: string;
  pack?: string;
  set?: string;
  show?: string[];
  folders: FolderRow[];
  root_items: ItemRow[];
}

interface FolderListReply {
  sets: FolderSetRow[];
}

const itemLine = (it: ItemRow, indent: string) => `${indent}${it.id} "${it.title}"`;

/** Render one flat folder set as a tree. Root items print last under `(root)`. */
function renderSet(set: FolderSetRow): string[] {
  const { folders: nodes, root_items: rootItems } = set;
  const lines = [`set ${set.key}`];
  const byParent = new Map<string | undefined, FolderRow[]>();
  for (const f of nodes) {
    const key = f.parent;
    byParent.set(key, [...(byParent.get(key) ?? []), f]);
  }
  const seen = new Set<string>();
  const renderFolder = (f: FolderRow, depth: number) => {
    if (seen.has(f.id)) return;
    seen.add(f.id);
    const indent = "  ".repeat(depth);
    lines.push(`${indent}${f.id} ${f.name}`);
    for (const child of byParent.get(f.id) ?? []) renderFolder(child, depth + 1);
    for (const it of f.items) lines.push(itemLine(it, `${"  ".repeat(depth + 1)}`));
  };
  for (const f of byParent.get(undefined) ?? []) renderFolder(f, 0);
  // a parent reference broken by hand edits must not hide the folder
  for (const f of nodes) if (!seen.has(f.id)) renderFolder(f, 0);
  if (rootItems.length) {
    lines.push("(root)");
    for (const it of rootItems) lines.push(itemLine(it, "  "));
  }
  if (lines.length === 1) lines.push("(empty)");
  return lines;
}

/** Render one docs-visible folder set as markdown. Root items sit under the set heading. */
function renderSetMarkdown(set: FolderSetRow): string[] {
  const { folders: nodes, root_items: rootItems } = set;
  const paths = folderPathMap(nodes);
  const refs = (text: string) => renderFolderRefsMarkdown(text, nodes);
  const lines = [`# ${set.key}`];
  const docItemLine = (it: ItemRow) => `- ${it.id} — ${refs(it.title)}`;
  if (rootItems.length) {
    lines.push("");
    for (const it of rootItems) lines.push(docItemLine(it));
  }
  const byParent = new Map<string | undefined, FolderRow[]>();
  for (const f of nodes) byParent.set(f.parent, [...(byParent.get(f.parent) ?? []), f]);
  const seen = new Set<string>();
  const renderFolder = (f: FolderRow) => {
    if (seen.has(f.id)) return;
    seen.add(f.id);
    lines.push("", `## ${refs(paths.get(f.id.toLowerCase()) ?? f.name)}`);
    for (const it of f.items) lines.push(docItemLine(it));
    for (const child of byParent.get(f.id) ?? []) renderFolder(child);
  };
  for (const f of byParent.get(undefined) ?? []) renderFolder(f);
  // a parent reference broken by hand edits must not hide the folder
  for (const f of nodes) if (!seen.has(f.id)) renderFolder(f);
  if (lines.length === 1) lines.push("", "(empty)");
  return lines;
}

const usage = () =>
  "usage: te folders list <set> | --md <set> | mkdir <set> <name> [--in <folder>] | rename <folder> <name> | mv <item-or-folder>... --to <folder|root> | rm <folder>";

export async function foldersCmd(args: string[], home?: string): Promise<number> {
  const w = words(args);
  const sub = w[0];
  const json = flag(args, "--json");
  const write = async (path: string, body: unknown): Promise<unknown> =>
    await daemonApi("POST", withWs(path, args), body, home);
  const print = (data: unknown, text: string[]) => {
    if (json) process.stdout.write(JSON.stringify(data, null, 2) + "\n");
    else for (const line of text) process.stdout.write(line + "\n");
    return 0;
  };

  if (sub === "list" && w[1]) {
    const q = [`set=${encodeURIComponent(w[1])}`, wsQ(args)].filter(Boolean).join("&");
    const data = (await daemonApi("GET", `/api/folders?${q}`, undefined, home)) as FolderListReply;
    return print(data, data.sets.flatMap(renderSet));
  }

  if (sub === "--md" && w[1]) {
    const q = [`set=${encodeURIComponent(w[1])}`, wsQ(args)].filter(Boolean).join("&");
    const data = (await daemonApi("GET", `/api/folders?${q}`, undefined, home)) as FolderListReply;
    const set = data.sets[0];
    if (!set?.show?.some((x) => x.toLowerCase() === "docs")) {
      process.stderr.write(`folder set '${w[1]}' does not list docs in show\n`);
      return 2;
    }
    for (const line of renderSetMarkdown(set)) process.stdout.write(line + "\n");
    return 0;
  }

  if (sub === "mkdir" && w[1] && w.length >= 3) {
    const at = w.indexOf("--in");
    const parent = at === -1 ? undefined : w[at + 1];
    const end = at === -1 ? w.length : at;
    const name = w.slice(2, end).join(" ").trim();
    if (!name || (at !== -1 && !parent)) {
      process.stderr.write(`${usage()}\n`);
      return 2;
    }
    const data = (await write("/api/folders/mkdir", {
      set: w[1],
      name,
      ...(parent ? { parent } : {}),
    })) as { id: string; name: string };
    return print(data, [`folder ${data.id} "${data.name}"`]);
  }

  if (sub === "rename" && w[1] && w.length >= 3) {
    const name = w.slice(2).join(" ").trim();
    const data = (await write("/api/folders/rename", { id: w[1], name })) as { id: string; name: string };
    return print(data, [`folder ${data.id} "${data.name}"`]);
  }

  if (sub === "mv") {
    const at = w.indexOf("--to");
    const ids = at === -1 ? [] : w.slice(1, at).filter((x) => x !== "mv");
    const to = at === -1 ? undefined : w[at + 1];
    if (!ids.length || !to) {
      process.stderr.write(`${usage()}\n`);
      return 2;
    }
    const data = (await write("/api/folders/mv", { ids, to })) as {
      moved: Array<{ id: string; kind: string; to: string }>;
    };
    return print(data, data.moved.map((m) => `moved ${m.id} → ${m.to}`));
  }

  if (sub === "rm" && w[1]) {
    const data = (await write("/api/folders/rm", { id: w[1] })) as { id: string };
    return print(data, [`removed folder ${data.id}`]);
  }

  process.stderr.write(`${usage()}\n`);
  return 2;
}

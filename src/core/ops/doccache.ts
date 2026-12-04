import { readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { documentGlobDir } from "../files/documents.js";

/**
 * mtime+size cache for the ops document loaders (TE-0549): findings()
 * calls loadMachines/loadEnvs/loadPlaybooks on every inbox request, and
 * an unchanged document tree must not pay the YAML parse again. The
 * signature stats every regular file under a directory — sibling files
 * the loader also reads (machines/*.machine.local) count even when the
 * document glob does not match them. Callers must not mutate a cached
 * result.
 */

interface DocCacheEntry {
  sig: string;
  /** the pack object the load ran against — a pack.yaml edit surfaces as a new object */
  pack: unknown;
  value: unknown;
}

const docCache = new Map<string, DocCacheEntry>();

/** Sorted `path:mtimeMs:size` entries for every regular file under `dir`. */
export function directorySignature(root: string, dir: string): string {
  const parts: string[] = [];
  const walk = (d: string): void => {
    let entries;
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      return; // a missing or unreadable dir lists nothing
    }
    for (const e of entries) {
      if (e.name.startsWith(".")) continue;
      const p = join(d, e.name);
      if (e.isDirectory()) {
        walk(p);
      } else if (e.isFile()) {
        const rel = relative(root, p).split(sep).join("/");
        try {
          const st = statSync(p);
          parts.push(`${rel}:${st.mtimeMs}:${st.size}`);
        } catch {
          parts.push(`${rel}:gone`);
        }
      }
    }
  };
  walk(dir);
  return parts.sort().join("|");
}

/** The signature of every file a document glob's tree holds. */
export function documentTreeSignature(root: string, glob: string): string {
  if (!glob) return "";
  return directorySignature(root, documentGlobDir(root, glob));
}

/**
 * Run `load` once per (key, pack, signature): an unchanged tree loaded
 * against the same pack object returns the cached value — no file reads,
 * no YAML. A file add, edit or delete changes the signature; a changed
 * pack resolves to a new pack object and reloads too.
 */
export function cachedDocuments<T>(key: string, pack: unknown, sig: string, load: () => T): T {
  const hit = docCache.get(key);
  if (hit !== undefined && hit.sig === sig && hit.pack === pack) return hit.value as T;
  const value = load();
  docCache.set(key, { sig, pack, value });
  return value;
}

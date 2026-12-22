import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { formatAppRef, tryParseAppRef, type AppRevisionPin } from "../../core/address/app-ref.js";
import type { Index, IndexedItem } from "../../core/index/index.js";
import { sameWorkspaceName } from "../../core/config/config.js";
import { parsePackDocFile } from "../../core/files/markdown.js";
import { git, showFile } from "../../resources/git/git.js";
import {
  appNode,
  grantMatches,
  nameList,
  producerWorkspaceClosed,
  projection,
  projectionBody,
  publicationGrants,
  publishedParts,
  selectedFields,
  selectedSections,
  type AppReadFailure,
  type AppReadProjection,
} from "./app-access.js";
import type { AppDirectory, AppDirectoryEntry, AppDirectorySource } from "./app-directory.js";

/**
 * TE-0865 / E6-08: live and pinned contract revisions on App links
 * (docs/FEDERATED-APPS.md §5). One contract revision is one revision of the
 * producer's `apps/<id>.app.md` document, named exactly by its declared
 * `version` plus the content `sha256` the document contract derives — a
 * branch name or a bare version string is never immutable proof (the E2
 * rule, TE-0854). The producer's revision list is derived, never stored:
 * the git history of the document file maps each content hash to the commit
 * that holds it, and the working tree answers for the current content. A
 * release (a build record's artifact hash) is a different identity — it
 * never enters this list, and this list never verifies one.
 *
 * A pinned read is a git object read on the producer side. TE-0875: the
 * pinned bytes follow the same open/private rule as a live read — an open
 * workspace exposes every stored part of them except links and publishes,
 * while a private workspace filters them through the producer's CURRENT
 * publication grant, so a revoked or narrowed grant applies to old
 * revisions too. A pin that no content answers — unknown, removed or
 * inaccessible — is an explicit gap; the latest revision is never silently
 * substituted.
 */

/** The revision identity of one document content — what a pin names and what a read reports. */
export interface AppRevisionIdentity {
  /** the document's declared version — absent for an unversioned source */
  version?: unknown;
  /** the content hash — the exact identity of the bytes */
  sha256?: string;
  /** producer-side provenance: the commit holding this content, when git-tracked */
  commit?: string;
  /** where the bytes came from — the working tree or a git object */
  origin?: "worktree" | "commit";
}

/** One entry of the derived revision list, newest first. */
export interface AppRevisionEntry {
  sha256: string;
  version?: unknown;
  commit?: string;
  origin: "worktree" | "commit";
}

export type PinnedAppReadFailureCode = "REVISION_UNAVAILABLE" | AppReadFailure["code"];

export type PinnedAppRead =
  | { ok: true; projection: AppReadProjection; revision: AppRevisionIdentity }
  | { ok: false; code: PinnedAppReadFailureCode; message: string };

/**
 * The latest visible revision of one live indexed App node — cheap, sync, no
 * git. The version counts only when the document itself stores it: the index
 * schema defaults `version` to 1, and a default is not a declared revision
 * (the same rule the live read applies to published facts). `versionVisible`
 * is the current grant's answer for the `version` field; without it the
 * identity keeps its content hash but no producer version number. The sha256
 * is derived, never stored, so it always comes from the raw meta.
 */
export function indexedRevisionOf(item: IndexedItem, versionVisible: boolean): AppRevisionIdentity {
  const meta = item.meta as unknown as Record<string, unknown>;
  const stored = item.stored_fields;
  const versionDeclared = stored ? stored.has("version") : meta.version !== undefined;
  return {
    ...(versionDeclared && versionVisible && meta.version !== undefined ? { version: meta.version } : {}),
    ...(typeof meta.sha256 === "string" ? { sha256: meta.sha256 } : {}),
  };
}

const sha256Of = (text: string): string => createHash("sha256").update(text).digest("hex");

/** The declared version of one document text — undefined when absent or unparseable. */
function versionOfText(text: string): unknown {
  try {
    return parsePackDocFile(text, "app revision").meta.version;
  } catch {
    return undefined;
  }
}

/** How far back the history scan reaches — a pin beyond it reports the truncation. */
const REVISION_SCAN_COMMITS = 200;

export interface RevisionScan {
  entries: AppRevisionEntry[];
  /** the history holds more commits than the scan read — old pins may be missed */
  truncated: boolean;
  /** the document file is tracked by a git repository here */
  gitTracked: boolean;
  /** the scan could not read anything — no worktree file, no history */
  empty: boolean;
}

/* The scan result is immutable for one input tuple — the key carries the
   working-tree content hash and the HEAD commit, so a stale answer is
   impossible by construction. Bounded; the oldest entries drop first. */
const scanCache = new Map<string, RevisionScan>();
const SCAN_CACHE_CAP = 100;

const cacheStore = (key: string, scan: RevisionScan): void => {
  if (scanCache.size >= SCAN_CACHE_CAP) {
    const first = scanCache.keys().next();
    if (!first.done) scanCache.delete(first.value);
  }
  scanCache.set(key, scan);
};

/** A missing path in one old commit is an empty answer, not a scan error; a timeout or any other failure is one. */
function gitShowIsMissingPath(error: unknown): boolean {
  const stderr = String((error as { stderr?: unknown })?.stderr ?? "").toLowerCase();
  return stderr.includes("does not exist in") || stderr.includes("exists on disk, but not in");
}

/**
 * The derived revision list of one document file, newest first: the working
 * tree content first (when the file exists), then each distinct content the
 * git history holds, mapped to the newest commit that holds it. A file no
 * repository tracks contributes only its working-tree entry — provenance
 * (`commit`) is a git fact and stays absent without one.
 */
export async function scanAppRevisions(absFile: string): Promise<RevisionScan> {
  let worktree: string | undefined;
  try {
    worktree = await readFile(absFile, "utf8");
  } catch {
    worktree = undefined;
  }
  const worktreeSha = worktree === undefined ? "missing" : sha256Of(worktree);

  let repoTop = "";
  let head = "";
  if (worktree !== undefined) {
    try {
      repoTop = (await git(dirname(absFile), ["rev-parse", "--show-toplevel"])).trim();
      head = (await git(repoTop, ["rev-parse", "--verify", "-q", "HEAD"])).trim();
    } catch {
      repoTop = "";
      head = "";
    }
  }

  const key = `${repoTop}|${absFile}|${head}|${worktreeSha}`;
  const hit = scanCache.get(key);
  if (hit) return hit;

  const entries: AppRevisionEntry[] = [];
  let truncated = false;
  let gitTracked = false;
  let gitError = false;

  if (worktree !== undefined) {
    const version = versionOfText(worktree);
    entries.push({
      sha256: worktreeSha,
      ...(version !== undefined ? { version } : {}),
      origin: "worktree",
    });
  }

  if (repoTop && worktree !== undefined) {
    const rel = relative(repoTop, absFile);
    const inside = rel !== "" && !rel.startsWith("..") && !rel.startsWith("/");
    if (inside) {
      let commits: string[] = [];
      try {
        const out = await git(repoTop, [
          "log",
          "--format=%H",
          `--max-count=${REVISION_SCAN_COMMITS + 1}`,
          "--follow",
          "--",
          rel,
        ]);
        commits = out
          .split("\n")
          .map((l) => l.trim())
          .filter(Boolean);
      } catch {
        gitError = true;
        commits = [];
      }
      if (commits.length > REVISION_SCAN_COMMITS) {
        truncated = true;
        commits = commits.slice(0, REVISION_SCAN_COMMITS);
      }
      gitTracked = commits.length > 0;
      const seen = new Set(entries.map((e) => e.sha256));
      for (const commit of commits) {
        let bytes: string;
        try {
          bytes = await showFile(repoTop, commit, rel);
        } catch (error) {
          if (!gitShowIsMissingPath(error)) gitError = true;
          continue; // a rename boundary has no answer; a transient git failure must not enter the cache
        }
        const sha = sha256Of(bytes);
        if (seen.has(sha)) continue; // one entry per content — the newest commit already named it
        seen.add(sha);
        const version = versionOfText(bytes);
        entries.push({ sha256: sha, ...(version !== undefined ? { version } : {}), commit, origin: "commit" });
      }
    }
  }

  const scan: RevisionScan = {
    entries,
    truncated,
    gitTracked,
    empty: entries.length === 0,
  };
  if (!gitError) cacheStore(key, scan);
  return scan;
}

/** One content lookup in the derived list — both values of the pin must agree. */
function matchPin(scan: RevisionScan, pin: AppRevisionPin): AppRevisionEntry | undefined {
  return scan.entries.find((e) => e.sha256 === pin.sha256.toLowerCase() && e.version === pin.version);
}

const revisionOf = (entry: AppRevisionEntry, versionVisible = true): AppRevisionIdentity => ({
  ...(versionVisible && entry.version !== undefined ? { version: entry.version } : {}),
  sha256: entry.sha256,
  ...(entry.commit !== undefined ? { commit: entry.commit } : {}),
  origin: entry.origin,
});

/** The live indexed metadata, filtered to the fields the document itself stores. */
function currentMetaOf(item: IndexedItem): Record<string, unknown> {
  const meta = item.meta as unknown as Record<string, unknown>;
  const stored = item.stored_fields;
  return stored ? Object.fromEntries(Object.entries(meta).filter(([k]) => stored.has(k))) : meta;
}

/** True when one matching grant publishes the `version` field, in any case spelling. */
const grantsIncludeVersion = (grants: ReturnType<typeof publicationGrants>): boolean =>
  grants.flatMap((g) => nameList(g.fields)).some((f) => f.toLowerCase() === "version");

/**
 * The producer owner sees every stored field. TE-0875: a foreign consumer in
 * an open workspace sees `version` like every other stored field; only a
 * private workspace narrows the answer to what a matching grant names.
 */
function versionPublishedToConsumer(
  item: IndexedItem,
  index: Index,
  producerWorkspace: string,
  consumerWorkspace: string,
): boolean {
  if (sameWorkspaceName(producerWorkspace, consumerWorkspace)) return true;
  if (!producerWorkspaceClosed(index)) return true;
  const grants = publicationGrants(currentMetaOf(item)).filter((g) =>
    grantMatches(g, consumerWorkspace),
  );
  return grantsIncludeVersion(grants);
}

/**
 * Read one App document at its pinned revision. The pin resolves against the
 * derived revision list of the producer's own file; the bytes come from the
 * working tree or from a git object, never from the consumer's tree. The
 * pinned projection follows the live read's open/private rule: an open
 * producer workspace exposes every stored part of the pinned bytes except
 * links and publishes, and a private one filters them through the producer's
 * CURRENT grant — the live indexed metadata decides what is published at
 * all, so a revoked or narrowed grant applies to old revisions too.
 */
export async function readPinnedAppRevision(args: {
  pin: AppRevisionPin;
  entry: AppDirectoryEntry;
  item: IndexedItem;
  index: Index;
  consumerWorkspace: string;
}): Promise<PinnedAppRead> {
  const { pin, entry, item, index, consumerWorkspace } = args;
  const fail = (code: PinnedAppReadFailureCode, message: string): PinnedAppRead => ({
    ok: false,
    code,
    message,
  });

  const absFile = join(index.plansDir, item.path);
  let scan: RevisionScan;
  try {
    scan = await scanAppRevisions(absFile);
  } catch {
    return fail("UNAVAILABLE", "app source unavailable");
  }

  const revisionText = `revision ${pin.version} (sha256 ${pin.sha256.slice(0, 12)}…)`;
  if (scan.empty) {
    return fail(
      "REVISION_UNAVAILABLE",
      `the pinned ${revisionText} is unavailable — the document cannot be read at all`,
    );
  }
  const matched = matchPin(scan, pin);
  if (!matched) {
    const detail = !scan.gitTracked
      ? "the source is not git-tracked, so only the current content can answer"
      : scan.truncated
        ? `it is not in the scanned history (the scan reaches ${REVISION_SCAN_COMMITS} commits back)`
        : "no recorded commit and not the current content hold it";
    return fail(
      "REVISION_UNAVAILABLE",
      `the pinned ${revisionText} is unavailable — ${detail}; the latest revision is never a substitute`,
    );
  }

  let bytes: string;
  if (matched.origin === "worktree") {
    try {
      bytes = await readFile(absFile, "utf8");
    } catch {
      return fail("UNAVAILABLE", "app source unavailable");
    }
  } else {
    try {
      const repoTop = (await git(dirname(absFile), ["rev-parse", "--show-toplevel"])).trim();
      bytes = await showFile(repoTop, matched.commit!, relative(repoTop, absFile));
    } catch {
      return fail(
        "REVISION_UNAVAILABLE",
        `the pinned ${revisionText} is unavailable — the commit that held it no longer answers`,
      );
    }
  }
  if (sha256Of(bytes) !== matched.sha256) {
    return fail(
      "REVISION_UNAVAILABLE",
      `the pinned ${revisionText} is unavailable — the bytes it names no longer verify`,
    );
  }

  // the pinned document through the producer's own document parser — the
  // raw frontmatter keys are its stored fields, the sections keep document order
  let meta: Record<string, unknown>;
  let sections: { heading: string; body: string }[];
  try {
    const doc = parsePackDocFile(bytes, `${entry.qualified}@${pin.version}`, "markdown");
    meta = doc.meta;
    sections = doc.sections;
  } catch {
    return fail(
      "REVISION_UNAVAILABLE",
      `the pinned ${revisionText} is unavailable — the pinned bytes do not parse`,
    );
  }

  // the owner reading its own workspace sees the full pinned document —
  // the same rule the live read applies, publication metadata excepted
  if (sameWorkspaceName(entry.workspace, consumerWorkspace)) {
    const full = projection(
      entry,
      selectedFields(
        meta,
        Object.keys(meta).filter((k) => k.toLowerCase() !== "publishes"),
      ),
      sections.map((s) => ({ heading: s.heading, body: projectionBody(s.body) })),
    );
    return { ok: true, projection: full, revision: revisionOf(matched) };
  }

  // foreign read: TE-0875 applies the same open/private rule a live read
  // follows. In an open workspace the pinned projection holds every stored
  // part of the pinned bytes except links and publishes, and the CURRENT
  // grants only mark the stable parts — a grant is never the gate there.
  const liveMeta = currentMetaOf(item);
  const grants = publicationGrants(liveMeta).filter((g) => grantMatches(g, consumerWorkspace));
  if (!producerWorkspaceClosed(index)) {
    const open = projection(
      entry,
      selectedFields(
        meta,
        Object.keys(meta).filter((k) => !["links", "publishes"].includes(k.toLowerCase())),
      ),
      sections.map((s) => ({ heading: s.heading, body: projectionBody(s.body) })),
    );
    open.workspaceOpen = true;
    const published = publishedParts(meta, { sections }, grants);
    if (published) open.published = published;
    return { ok: true, projection: open, revision: revisionOf(matched) };
  }

  // a private workspace: the producer's CURRENT grant decides — permission
  // first, then the same field and section selection a live read would apply
  if (!grants.length) {
    return fail(
      "FORBIDDEN",
      `app '${entry.qualified}' is not published to workspace '${consumerWorkspace}'`,
    );
  }
  const fields = selectedFields(meta, grants.flatMap((g) => nameList(g.fields)));
  const picked = selectedSections(
    { sections },
    grants.flatMap((g) => nameList(g.sections)),
  );
  return {
    ok: true,
    projection: projection(entry, fields, picked),
    revision: revisionOf(matched, grantsIncludeVersion(grants)),
  };
}

/**
 * Read one entry of the derived revision list through the same permission and
 * byte-verification path a declared pin uses (TE-0867). The entry already
 * names exact content, but only an integer version can form a pin — an
 * unversioned revision is an explicit gap here too, never a silent live read.
 */
export async function readListedAppRevision(args: {
  revision: AppRevisionEntry;
  entry: AppDirectoryEntry;
  item: IndexedItem;
  index: Index;
  consumerWorkspace: string;
}): Promise<PinnedAppRead> {
  const version = args.revision.version;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) {
    return {
      ok: false,
      code: "REVISION_UNAVAILABLE",
      message:
        "the revision is unversioned — a comparison can name its content hash, but no pin can resolve it",
    };
  }
  return readPinnedAppRevision({
    pin: { version, sha256: args.revision.sha256 },
    entry: args.entry,
    item: args.item,
    index: args.index,
    consumerWorkspace: args.consumerWorkspace,
  });
}

/**
 * The pre-resolved revision input of one link — the pinned read and the
 * latest identity are I/O (git objects, live indexes), so the caller
 * resolves them asynchronously and the composition itself stays pure data.
 */
export interface LinkRevisionInput {
  pinned?: PinnedAppRead;
  latest?: AppRevisionIdentity;
}

/**
 * Resolve everything one link composition needs about revisions: the latest
 * visible revision identity — cheap, sync, no git — and, for a pinned link,
 * the pinned read itself. Every failure degrades to absence: the composition
 * renders the explicit gap, so the caller never has to catch here.
 */
export async function resolveLinkRevisionInput(args: {
  target: string;
  pin?: AppRevisionPin;
  consumerWorkspace: string;
  directory?: AppDirectory;
  sources: readonly AppDirectorySource[];
}): Promise<LinkRevisionInput> {
  const parsed = tryParseAppRef(args.target);
  if (!parsed) return {};
  const source =
    args.directory?.sourceFor(parsed.workspace) ??
    args.sources.find((s) => sameWorkspaceName(s.workspace, parsed.workspace));
  if (!source) return {};
  let index: Index;
  try {
    index = source.index();
  } catch {
    return {};
  }
  const item = appNode(index, parsed.app);
  if (!item) return {};
  const meta = item.meta as unknown as Record<string, unknown>;
  const entry: AppDirectoryEntry = args.directory?.get(formatAppRef(parsed)) ?? {
    workspace: source.workspace,
    id: item.meta.id,
    qualified: `${source.workspace}:${item.meta.id}`,
    aliases: nameList(meta.aliases),
  };
  const latest = indexedRevisionOf(
    item,
    versionPublishedToConsumer(item, index, entry.workspace, args.consumerWorkspace),
  );
  if (!args.pin) return { latest };
  const pinned = await readPinnedAppRevision({
    pin: args.pin,
    entry,
    item,
    index,
    consumerWorkspace: args.consumerWorkspace,
  });
  return { latest, pinned };
}

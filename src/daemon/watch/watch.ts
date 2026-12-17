import { watch, type FSWatcher } from "chokidar";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, relative, sep } from "node:path";
import { createHash } from "node:crypto";
import { git, showFile } from "../../resources/git/git.js";
import { appendLog, parseItemFile, serializeMarkdown } from "../../core/files/markdown.js";
import { ConflictMarkersError, TeError } from "../../core/model/errors.js";
import { validate, type Finding } from "../../core/validate/validate.js";
import { writeFileAtomic } from "../store/atomic.js";
import { resourceRoots } from "../../core/config/config.js";
import { documentGlobDir } from "../../core/files/documents.js";
import { taskFolderOf } from "../../core/pack/load.js";
import { WATCHER_READY } from "../pack.js";
import type { PlansStore } from "../store/store.js";

/**
 * File watcher (DESIGN §6.2 "Human edits"). The daemon's own writes are
 * suppressed via content-hash tracking; a human edit is accepted as a write
 * by `human` (version bumped, event recorded, re-indexed). Files that fail
 * to parse — including git conflict markers — are marked invalid in the
 * index and surfaced as findings; the daemon never rewrites them.
 */

export interface WatchEvent {
  kind: "human_edit" | "resynced" | "invalid" | "removed" | "claim_change" | "watch_error" | "documents";
  path: string;
  item?: string;
  message?: string;
}

/** One chokidar 'error' the watcher survived — surfaced once per path. */
export interface WatchPathError {
  path: string;
  code?: string;
  message: string;
}

/** The `path` of the one entry a full watch limit gets (TE-0812). */
export const WATCH_LIMIT_PATH = "(file-watch limit)";

/**
 * Record a chokidar error in `seen`; returns the new entry, or undefined
 * when it was reported before. One entry per path (TE-0755) — but a full
 * watch limit (ENOSPC, EMFILE) fails every later path the same way, so it
 * gets one entry in all and names the limit to raise (TE-0812).
 */
export function recordWatchError(
  seen: Map<string, WatchPathError>,
  err: unknown,
): WatchPathError | undefined {
  const e = err as NodeJS.ErrnoException;
  const limit = e?.code === "ENOSPC" || e?.code === "EMFILE";
  const path = limit
    ? WATCH_LIMIT_PATH
    : typeof e?.path === "string" && e.path
      ? e.path
      : "(unknown path)";
  if (seen.has(path)) return undefined;
  const entry: WatchPathError = {
    path,
    ...(typeof e?.code === "string" ? { code: e.code } : {}),
    message: limit
      ? "no free file watches — some file changes are not seen; raise fs.inotify.max_user_watches (or max_user_instances), then restart the daemon"
      : (e?.message ?? String(err)),
  };
  seen.set(path, entry);
  return entry;
}

export interface PlansWatcherOpts {
  debounceMs?: number;
  onEvent?: (e: WatchEvent) => void;
  /** stale_after for claim staleness findings. */
  staleAfterMs?: number;
}

const DELETED = "#deleted"; // sentinel — never a valid sha256 hex

/**
 * TE-0755: true when `p` is a symlink whose target resolves inside the
 * already-watched `rootReal` — following it would watch the same tree
 * twice (or recurse without bound). An unresolvable link (ELOOP) returns
 * false so chokidar stats it and reports the error instead. lstat is
 * used because chokidar's `ignored` stats follow symlinks.
 */
export function symlinkResolvesIntoWatchedRoot(p: string, rootReal: string): boolean {
  try {
    if (!lstatSync(p).isSymbolicLink()) return false;
  } catch {
    return false;
  }
  try {
    const target = realpathSync(p);
    return target === rootReal || target.startsWith(rootReal + sep);
  } catch {
    return false;
  }
}

export class PlansWatcher {
  private watcher!: FSWatcher;
  private ownWrites = new Map<string, string>(); // path → content hash | DELETED
  private pending = new Map<string, NodeJS.Timeout>();
  private closed = false;
  private repoRoot: string | null | undefined;
  // chokidar 'error' paths already reported — one log line and one inbox
  // finding per path, so a symlink loop cannot flood the journal
  private watchErrors = new Map<string, WatchPathError>();

  constructor(
    private store: PlansStore,
    private opts: PlansWatcherOpts = {},
  ) {}

  /**
   * Call after the store writes a file so its own change event is ignored.
   * content=null marks a daemon-side delete (suppresses the unlink event).
   */
  markOwnWrite(path: string, content: string | null): void {
    this.ownWrites.set(
      path,
      content === null ? DELETED : createHash("sha256").update(content).digest("hex"),
    );
  }

  async start(): Promise<void> {
    const plans = this.store.ws.plansDir;
    // the store tells us about its own writes so we never re-detect them
    this.store.onFileWrite = (p, c) => this.markOwnWrite(p, c);
    const plansReal = realpathSync(plans);
    // TE-0824: in standard mode a pack type's `files:` glob resolves
    // against the task folder — outside the plans dir — so document
    // changes (an App edit regenerates the workspace opener skill) need
    // their own watch roots. Overlay mode is covered by OverlayTracker's
    // whole-root watch; dirs inside the plans dir are already watched.
    const watchRoots = [plans];
    let depth = 3;
    if (this.store.ws.config.mode !== "overlay") {
      const taskFolder = taskFolderOf(plans);
      const extra = new Set<string>();
      for (const pack of this.store.idx.loadedPacks()) {
        for (const type of pack.types) {
          if (type.files === undefined) continue;
          depth = Math.max(depth, type.files.split("/").length);
          const dir = documentGlobDir(taskFolder, type.files);
          if (dir !== plans && !dir.startsWith(plans + sep) && existsSync(dir)) extra.add(dir);
        }
      }
      watchRoots.push(...extra);
    }
    this.watcher = watch(watchRoots, {
      ignoreInitial: true,
      awaitWriteFinish: { stabilityThreshold: 200, pollInterval: 50 },
      ignored: (p) =>
        /(^|\/)\.git(\/|$)/.test(p) ||
        /(^|\/)node_modules(\/|$)/.test(p) ||
        p.includes("/events/") ||
        p.includes("/worktrees/") ||
        basename(p).endsWith(".tmp") ||
        symlinkResolvesIntoWatchedRoot(p, plansReal),
      depth,
    });
    const onChange = (path: string) => this.debounce(path);
    this.watcher.on("add", onChange);
    this.watcher.on("change", onChange);
    // TE-0755: without an 'error' listener Node treats chokidar's error
    // event (ELOOP from a symlink loop, EACCES, …) as unhandled and the
    // whole daemon exits. Record the path once, keep watching the rest.
    this.watcher.on("error", (err) => this.onWatchError(err));
    this.watcher.on("unlink", (path) => {
      // only a delete mark suppresses unlink — and a content-hash mark is
      // kept, not consumed: an atomic rename can surface as unlink+add for
      // one write, and the add still needs the mark for suppression
      const mark = this.ownWrites.get(path);
      if (mark === DELETED) {
        this.ownWrites.delete(path);
        return; // the store deleted it
      }
      if (this.isItemFile(path)) {
        this.store.enqueue(async () => {
          this.store.idx.removeFile(path);
          this.emit({ kind: "removed", path });
        }).catch(() => {});
      }
      // TE-0816: a pack document file inside the plans dir (a standard-mode
      // task folder, an ops job record) loses its node the same way
      if (this.isDocFile(path)) {
        this.store.reloadDocument(path)
          .then(() => this.emit({ kind: "documents", path, message: "document removed" }))
          .catch(() => {});
      }
      // TE-0824: workspace.yaml decides the packs and the task folder the
      // opener skill renders from — a change re-renders it (the daemon
      // restart that a packs: edit needs anyway reloads everything)
      if (this.isWorkspaceYaml(path)) {
        this.emit({ kind: "documents", path, message: "workspace config removed" });
      }
      if (this.isClaimFile(path)) {
        this.store.enqueue(async () => {
          const item = basename(path, ".yaml");
          // re-check inside the write queue: an atomic rename-over also
          // surfaces as unlink — the file exists again and the claim stays
          const text = await readFile(path, "utf8").catch(() => null);
          if (text !== null) {
            try {
              const { parseClaimFile } = await import("../../core/claims/claims.js");
              this.store.idx.setClaim(parseClaimFile(text, path));
            } catch {
              this.store.idx.setClaim(null, item);
            }
          } else {
            this.store.idx.setClaim(null, item);
          }
          this.emit({ kind: "claim_change", path, item });
        }).catch(() => {});
      }
    });
    await new Promise<void>((res) => this.watcher.on(WATCHER_READY, res));
  }

  private isItemFile(p: string) {
    return p.endsWith(".md") && p.includes("/items/");
  }

  private isClaimFile(p: string) {
    return p.endsWith(".yaml") && p.includes("/claims/") && basename(p) !== "workspace.yaml";
  }

  private isDecisionFile(p: string) {
    return p.endsWith(".md") && p.includes("/decisions/");
  }

  /** TE-0816: a path a loaded pack's `files:` glob claims — re-indexed on change, never rewritten. */
  private isDocFile(p: string) {
    return this.store.idx.docTypeForPath(p) !== undefined;
  }

  /** TE-0824: the plans dir's own workspace.yaml — a config change, not an item/doc file. */
  private isWorkspaceYaml(p: string) {
    return basename(p) === "workspace.yaml" && dirname(p) === this.store.ws.plansDir;
  }

  private debounce(path: string): void {
    if (this.closed) return;
    if (
      !this.isItemFile(path) &&
      !this.isClaimFile(path) &&
      !this.isDecisionFile(path) &&
      !this.isDocFile(path) &&
      !this.isWorkspaceYaml(path)
    )
      return;
    const t = this.pending.get(path);
    if (t) clearTimeout(t);
    this.pending.set(
      path,
      setTimeout(() => {
        this.pending.delete(path);
        void this.handle(path).catch(() => {});
      }, this.opts.debounceMs ?? 300),
    );
  }

  private async handle(path: string): Promise<void> {
    // TE-0824: workspace.yaml — emit a documents event so the opener-skill
    // sync re-renders; the file itself is never re-indexed or rewritten
    if (this.isWorkspaceYaml(path)) {
      this.ownWrites.delete(path);
      this.emit({ kind: "documents", path, message: "workspace config changed" });
      return;
    }
    // claim files: read and classify INSIDE the write queue. A text read
    // outside it can predate a daemon write already queued ahead of this
    // job — applying the stale parse after that write would regress the
    // index (TE-0361: a rebound claim flipped back to its dead holder and
    // the resumed session's next call got FORBIDDEN)
    if (this.isClaimFile(path)) {
      await this.store.enqueue(async () => {
        const text = await readFile(path, "utf8").catch(() => null);
        if (text === null) return;
        const mark = this.ownWrites.get(path);
        const hash = createHash("sha256").update(text).digest("hex");
        const own = mark !== undefined && mark !== DELETED && mark === hash;
        if (!own && mark !== undefined) this.ownWrites.delete(path);
        try {
          const { parseClaimFile } = await import("../../core/claims/claims.js");
          this.store.idx.setClaim(parseClaimFile(text, path));
          if (!own) {
            this.emit({ kind: "claim_change", path, item: basename(path, ".yaml") });
          }
        } catch (e) {
          if (!own) this.emit({ kind: "invalid", path, message: (e as Error).message });
        }
      });
      return;
    }
    // TE-0816: a pack document file — re-read or drop inside the write
    // queue. The bytes are never rewritten (no version bump, no human
    // edit), so a daemon write that already re-indexed itself and a human
    // edit are both taken as-is; a stale own-write mark is dropped because
    // doc reloads are idempotent — a duplicate event costs one re-parse.
    if (this.isDocFile(path)) {
      this.ownWrites.delete(path);
      this.store
        .reloadDocument(path)
        .then(() => this.emit({ kind: "documents", path, message: "document reloaded" }))
        .catch(() => {});
      return;
    }
    const text = await readFile(path, "utf8").catch(() => null);
    if (text === null) return;
    // suppress the daemon's own writes (content-identical). A DELETED mark is
    // stale here — the file exists, so process it; a pending unlink (if any)
    // is ordered after this change anyway.
    // a matching mark is kept, not consumed: one write can produce more than
    // one add/change event, and a consumed mark turns the duplicate into a
    // false human edit. Only real new content clears it.
    const mark = this.ownWrites.get(path);
    const hash = createHash("sha256").update(text).digest("hex");
    if (mark !== undefined && mark !== DELETED && mark === hash) {
      // still the daemon's own content — the idempotent re-index covers an
      // unlink that ran removeFile/setClaim(null) on the same write
      if (this.isItemFile(path)) {
        await this.store.enqueue(async () => {
          await this.store.idx.upsertFile(path);
        });
      }
      return;
    }
    if (mark !== undefined) this.ownWrites.delete(path);
    if (!this.isItemFile(path)) return; // decisions: index already scans on demand

    await this.store.enqueue(async () => {
      // re-read inside the write queue: a daemon write queued ahead of this
      // job may have moved the file since the read outside it
      const fresh = await readFile(path, "utf8").catch(() => null);
      if (fresh === null) return;
      // git ops (stash/pull/checkout) restore files to their HEAD content —
      // that's repo state moving, not a human edit: re-index, never rewrite
      const root = await this.plansRepoRoot();
      if (root) {
        const rel = relative(root, path).split(sep).join("/");
        const committed = await showFile(root, "HEAD", rel).catch(() => null);
        if (committed !== null && committed === fresh) {
          await this.store.idx.upsertFile(path);
          const relPlans = relative(this.store.ws.plansDir, path);
          const item = [...this.store.idx.items.values()].find(
            (i) => i.path === relPlans,
          )?.meta.id;
          this.emit({ kind: "resynced", path, item });
          return;
        }
      }
      try {
        const doc = parseItemFile(fresh, path);
        // human edit accepted: bump version, write back as actor human —
        // every bump carries a ## Log line so no version rises silently
        doc.meta.version += 1;
        doc.meta.updated = this.store.clock.iso();
        appendLog(doc, `- ${doc.meta.updated} human edited the file`, {
          node: doc.meta.id,
          at: doc.meta.updated,
          actor: { session: "human", machine: this.store.machine },
        });
        const out = serializeMarkdown(doc);
        await writeFileAtomic(path, out);
        this.markOwnWrite(path, out);
        await this.store.idx.upsertFile(path);
        this.emit({ kind: "human_edit", path, item: doc.meta.id });
      } catch (e) {
        if (e instanceof ConflictMarkersError) {
          this.store.idx.invalidFiles.set(path, e.message);
          this.emit({ kind: "invalid", path, message: "conflict markers — not rewriting" });
        } else if (e instanceof TeError) {
          this.store.idx.invalidFiles.set(path, e.message);
          this.emit({ kind: "invalid", path, message: e.message });
        } else {
          throw e;
        }
      }
    });
  }

  /** Plans repo root (cached; null when the plans dir isn't a git repo). */
  private async plansRepoRoot(): Promise<string | null> {
    if (this.repoRoot !== undefined) return this.repoRoot;
    try {
      this.repoRoot = (
        await git(this.store.ws.plansDir, ["rev-parse", "--show-toplevel"])
      ).trim();
    } catch {
      this.repoRoot = null;
    }
    return this.repoRoot;
  }

  /** Current findings for the inbox (validator + invalid files). */
  findings(): Finding[] {
    return validate(this.store.idx, {
      now: this.store.clock.now(),
      staleAfterMs: this.opts.staleAfterMs,
      roots: resourceRoots(this.store.ws),
    });
  }

  /** Watcher errors survived so far — one entry per bad path. */
  errors(): WatchPathError[] {
    return [...this.watchErrors.values()];
  }

  private onWatchError(err: unknown): void {
    if (this.closed) return;
    const entry = recordWatchError(this.watchErrors, err);
    if (!entry) return;
    process.stderr.write(
      `teamengaged: watch error ${entry.path}: ${entry.code ?? "?"} ${entry.message}\n`,
    );
    this.emit({ kind: "watch_error", path: entry.path, message: entry.message });
  }

  private emit(e: WatchEvent): void {
    this.opts.onEvent?.(e);
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const t of this.pending.values()) clearTimeout(t);
    await this.watcher?.close();
  }
}

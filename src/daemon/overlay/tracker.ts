import { watch, type FSWatcher } from "chokidar";
import { realpathSync } from "node:fs";
import { basename, dirname } from "node:path";
import {
  isForeignTaskDir,
  scanTaskTree,
  overlayReport,
  type OverlayFinding,
} from "../../core/files/source.js";
import { WATCHER_READY } from "../pack.js";
import {
  recordWatchError,
  symlinkResolvesIntoWatchedRoot,
  type WatchPathError,
} from "../watch/watch.js";
import type { PlansStore } from "../store/store.js";

/**
 * Overlay-mode task-file tracker. Watches the task folder (outside the plans
 * dir) and, on any `.md` add/change/move/delete — the human's edits or a
 * `git pull` — rescans the whole tree once (debounced): moved files update
 * their item's `source`, everything else becomes an inbox finding. A full
 * rescan is a few hundred small reads; it is simpler and more robust than
 * pairing unlink/add events into moves.
 */

export interface OverlayEvent {
  kind: "sources_moved" | "overlay_findings" | "watch_error" | "documents";
  items?: string[];
  message: string;
}

export class OverlayTracker {
  private watcher?: FSWatcher;
  private timer?: NodeJS.Timeout;
  private running: Promise<void> = Promise.resolve();
  private current: OverlayFinding[] = [];
  private closed = false;
  // TE-0816: pack document files (App, skill, …) that changed since the
  // last flush — re-indexed through the store queue, bytes never rewritten
  private docDirty = new Set<string>();
  // chokidar 'error' paths already reported — one log line and one inbox
  // finding per path, so a symlink loop cannot flood the journal
  private watchErrors = new Map<string, WatchPathError>();

  constructor(
    private store: PlansStore,
    private opts: { debounceMs?: number; onEvent?: (e: OverlayEvent) => void } = {},
  ) {}

  async start(): Promise<void> {
    const root = this.store.ws.root;
    await this.rescan();
    const rootReal = realpathSync(root);
    this.watcher = watch(root, {
      ignoreInitial: true,
      awaitWriteFinish: { stabilityThreshold: 200, pollInterval: 50 },
      // dot-dirs (plans dir, .git) are never task files; non-.md files are
      // irrelevant but directories must pass so chokidar descends into
      // them — TE-0816: a pack `files:` glob can name other extensions
      // (yaml playbooks), so a non-.md file a document type claims stays
      // watched too
      ignored: (p, stats) =>
        p !== root &&
        (basename(p).startsWith(".") ||
          isForeignTaskDir(root, dirname(p), basename(p)) ||
          (stats?.isFile() === true &&
            !p.toLowerCase().endsWith(".md") &&
            this.store.idx.docTypeForPath(p) === undefined) ||
          symlinkResolvesIntoWatchedRoot(p, rootReal)),
    });
    const kick = (p: string) => {
      if (this.store.idx.docTypeForPath(p) !== undefined) this.docDirty.add(p);
      this.schedule();
    };
    for (const ev of ["add", "change", "unlink", "unlinkDir"] as const) this.watcher.on(ev, kick);
    // TE-0755: without an 'error' listener a chokidar error (ELOOP from a
    // symlink loop, EACCES, …) is unhandled and kills the daemon. Record
    // the path once, keep watching the rest of the task folder.
    this.watcher.on("error", (err) => this.onWatchError(err));
    await new Promise<void>((res) => this.watcher!.on(WATCHER_READY, () => res()));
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
    this.opts.onEvent?.({ kind: "watch_error", message: entry.message });
  }

  /** Overlay findings from the last scan (inbox / `te validate`). */
  findings(): OverlayFinding[] {
    return this.current;
  }

  private schedule(): void {
    if (this.closed) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.rescan().catch(() => {});
      void this.flushDocuments();
    }, this.opts.debounceMs ?? 500);
  }

  /**
   * TE-0816: re-index the document files that changed since the last
   * flush — upsertFile on a live path, removeFile on a gone one, all
   * inside the store's write queue. A path that fails stays an
   * invalidFiles finding out of indexDocFile, never a watcher crash.
   */
  private async flushDocuments(): Promise<void> {
    if (!this.docDirty.size) return;
    const paths = [...this.docDirty];
    this.docDirty.clear();
    const reloaded: string[] = [];
    for (const p of paths) {
      try {
        await this.store.reloadDocument(p);
        reloaded.push(p);
      } catch (e) {
        process.stderr.write(
          `teamengaged: document reload ${p}: ${(e as Error).message}\n`,
        );
      }
    }
    if (reloaded.length) {
      this.opts.onEvent?.({
        kind: "documents",
        message: `documents reloaded: ${reloaded.length} file(s)`,
      });
    }
  }

  /** Scan the tree, apply moves, refresh findings. Calls never overlap. */
  rescan(): Promise<void> {
    const next = this.running.then(() => this.doRescan());
    this.running = next.catch(() => {});
    return next;
  }

  private async doRescan(): Promise<void> {
    // a pack type's `files:` glob names document files in the task folder
    // (persons, projects, assets — the way .app.md/.rule.md are skipped in
    // scanTaskTree, but read from the loaded packs so pack-local types are
    // covered without a hardcoded list)
    const docGlobs = this.store.idx
      .loadedPacks()
      .flatMap((p) => p.types)
      .map((t) => t.files)
      .filter((g): g is string => g !== undefined);
    const scan = await scanTaskTree(this.store.ws.root, [...this.store.ws.config.ignore, ...docGlobs]);
    const items = [...this.store.idx.items.values()].map((i) => ({
      id: i.meta.id,
      title: i.meta.title,
      source: i.meta.source,
      simple_source: i.meta.simple_source,
    }));
    const { moves, findings } = overlayReport(scan, items);
    // TE-0348: a file tagged with an id this workspace does not know can
    // still be held by an item (its `te:` line kept a pre-rename id —
    // the id-collision repair committed the item, not the tag). The
    // finding names that item instead of guessing a missing pull.
    const holder = new Map<string, string>();
    for (const i of items) {
      if (i.source) holder.set(i.source, i.id);
      if (i.simple_source) holder.set(i.simple_source, i.id);
    }
    for (const f of findings) {
      if (f.kind !== "unknown_tag" || !f.path) continue;
      const heldBy = holder.get(f.path);
      if (!heldBy) continue;
      f.item = heldBy;
      f.message = f.message.replace(/ — pull the plans first\?$/, "");
      f.message += ` — ${heldBy} holds this file now`;
    }
    if (moves.length) {
      const moved = await this.store.setSources(moves);
      if (moved.length) {
        this.opts.onEvent?.({
          kind: "sources_moved",
          items: moved,
          message: `task file moved: ${moved.join(", ")}`,
        });
      }
    }
    const before = JSON.stringify(this.current);
    this.current = findings;
    if (JSON.stringify(findings) !== before) {
      this.opts.onEvent?.({ kind: "overlay_findings", message: `${findings.length} overlay finding(s)` });
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    await this.watcher?.close();
    await this.running;
  }
}

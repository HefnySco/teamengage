import { existsSync, realpathSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { Index } from "../../core/index/index.js";
import {
  expandTilde,
  loadRegistry,
  projectEntries,
  resolveWorkspace,
} from "../../core/config/config.js";
import { parseItemRef } from "../../core/address/refs.js";
import type { Status } from "../../core/model/item.js";
import type { LoadedWorkspace } from "../../core/config/config.js";
import type { Finding } from "../../core/validate/validate.js";
import { taskFolderOf } from "../../core/pack/load.js";
import { documentTreeSignature } from "../../core/ops/doccache.js";
import type { Links } from "../api/ops.js";
import { AppAccess } from "./app-access.js";
import { AppDirectory, type AppDirectorySource } from "./app-directory.js";
import { appLinkHealthFindings, appLinkHealthSignature } from "./app-health.js";

/**
 * A registered workspace's live index, keyed by realpath(plansDir) so a
 * `links:` entry that names it reuses the index instead of paying a
 * second full scan (TE-0757). The getter returns the store's current
 * Index, so a reindex is seen without a reload.
 */
export interface KnownWorkspaceIndex {
  /** the workspace's registry name — the directory's owner spelling */
  name: string;
  index: () => Index;
  /** reload the owning store after a filesystem outage — absent in read-only tests */
  reload?: () => Promise<void>;
}

/**
 * One workspace the directory can name. The handle owns availability: when
 * the source root or plans dir cannot be read its index getter throws, so a
 * read never serves the old bytes as the current contract. When the source
 * returns, `sync()` loads it again before the getter answers. A registered
 * workspace keeps its live store index while the store is healthy; after an
 * outage its store reloads. If that reload cannot run, a fresh read-only
 * index bridges the gap until the live index proves that the store moved.
 */
class TrackedWorkspaceSource implements AppDirectorySource {
  /** AppDirectorySource.index — unavailable sources fail here, never silently. */
  readonly index = (): Index => this.currentIndex();

  private standalone?: Index;
  private inputSignature = "";
  private documentGlobs?: string[];
  private monitorDocumentInputs = false;
  private down: boolean;
  private fallback = false;
  private sharedAtDown?: { index?: Index; revision: number };
  private syncing?: Promise<boolean>;

  constructor(
    readonly workspace: string,
    private readonly root: string | undefined,
    private plansDir: string | undefined,
    private readonly shared: (() => Index) | undefined,
    private readonly sharedReload: (() => Promise<void>) | undefined,
    private readonly home: string | undefined,
    available: boolean,
  ) {
    this.down = !available;
  }

  /** Re-check the source root and reload a returned or changed index. */
  async sync(): Promise<boolean> {
    if (!this.syncing) {
      this.syncing = this.syncOnce().finally(() => {
        this.syncing = undefined;
      });
    }
    return this.syncing;
  }

  private async syncOnce(): Promise<boolean> {
    let plansDir = this.plansDir;
    try {
      if (this.root !== undefined) {
        plansDir = resolveWorkspace(this.root, { home: this.home }).plansDir;
      }
      if (plansDir === undefined || !existsSync(join(plansDir, "workspace.yaml"))) {
        throw new Error("workspace source unavailable");
      }
    } catch {
      this.markDown();
      return false;
    }
    this.plansDir = plansDir;

    const wasDown = this.down;
    const needsInitialLoad = this.standalone === undefined && this.shared === undefined;
    const signature =
      this.standalone !== undefined || this.monitorDocumentInputs
        ? this.documentSignature(plansDir)
        : "";
    const documentsMoved =
      this.standalone !== undefined &&
      (this.fallback || this.shared === undefined) &&
      signature !== this.inputSignature;
    const sharedDocumentsMoved =
      this.shared !== undefined && this.monitorDocumentInputs && signature !== this.inputSignature;
    if ((wasDown || sharedDocumentsMoved) && this.sharedReload !== undefined) {
      try {
        await this.sharedReload();
        const live = this.shared?.();
        if (live !== undefined) this.captureDocumentGlobs(live);
        this.standalone = undefined;
        this.inputSignature = signature;
        this.fallback = false;
        this.down = false;
        this.monitorDocumentInputs = true;
        return true;
      } catch {
        /* the read-only scan below is the bounded fallback */
      }
    }
    if (wasDown || needsInitialLoad || documentsMoved || sharedDocumentsMoved) {
      try {
        let scanned: Index | undefined;
        let scannedSignature = "";
        if (signature === "" && !this.monitorDocumentInputs) {
          scanned = await Index.load(plansDir);
          this.captureDocumentGlobs(scanned);
          scannedSignature = this.documentSignature(plansDir);
        } else {
          let before = signature;
          for (let attempt = 0; attempt < 2; attempt++) {
            const next = await Index.load(plansDir);
            this.captureDocumentGlobs(next);
            scannedSignature = this.documentSignature(plansDir);
            if (scannedSignature === before) {
              scanned = next;
              break;
            }
            before = scannedSignature;
          }
        }
        if (scanned === undefined) throw new Error("workspace source changed during scan");
        this.standalone = scanned;
        this.inputSignature = scannedSignature;
      } catch {
        this.markDown();
        return false;
      }
      // a registered source uses the fresh scan until its live store proves
      // that the watcher caught up; a links-only source has no live store
      this.fallback = this.shared !== undefined;
    }
    this.down = false;
    return true;
  }

  private currentIndex(): Index {
    // The getter probes synchronously too: a read must not serve the old
    // in-memory index as current in the gap before the next health pass.
    if (
      this.plansDir !== undefined &&
      !existsSync(join(this.plansDir, "workspace.yaml"))
    ) {
      this.markDown();
    }
    if (this.down) throw new Error("workspace source unavailable");
    if (
      this.monitorDocumentInputs &&
      this.plansDir !== undefined &&
      this.documentSignature(this.plansDir) !== this.inputSignature
    ) {
      void this.sync().catch(() => {});
      throw new Error("workspace source unavailable");
    }
    if (this.fallback && this.standalone !== undefined) {
      const standalone = this.standalone;
      if (this.shared !== undefined) {
        try {
          const live = this.shared();
          const before = this.sharedAtDown;
          if (
            before === undefined ||
            live !== before.index ||
            live.revision !== before.revision
          ) {
            this.captureDocumentGlobs(live);
            this.fallback = false;
            this.standalone = undefined;
            return live;
          }
        } catch {
          /* the fresh standalone scan still answers while the live store is down */
        }
      }
      return standalone;
    }
    if (this.shared !== undefined) return this.shared();
    if (this.standalone !== undefined) return this.standalone;
    throw new Error("workspace source unavailable");
  }

  private markDown(): void {
    this.monitorDocumentInputs = true;
    if (!this.down && this.shared !== undefined) {
      try {
        const index = this.shared();
        this.captureDocumentGlobs(index);
        this.sharedAtDown = { index, revision: index.revision };
      } catch {
        this.sharedAtDown = { index: undefined, revision: -1 };
      }
    }
    this.down = true;
    this.fallback = false;
  }

  private captureDocumentGlobs(index: Index): void {
    const globs = new Set<string>();
    for (const pack of index.loadedPacks()) {
      for (const type of pack.types) {
        if (type.files !== undefined) globs.add(type.files);
      }
    }
    this.documentGlobs = [...globs];
  }

  /**
   * The document inputs an App read can depend on. A missing directory scans
   * as empty; when a file later appears the signature moves and sync reloads.
   * workspace.yaml is included because it selects the packs and task root.
   */
  private documentSignature(plansDir: string): string {
    const root = taskFolderOf(plansDir);
    const parts: string[] = [];
    try {
      const st = statSync(join(plansDir, "workspace.yaml"));
      parts.push(`workspace.yaml:${st.mtimeMs}:${st.size}`);
    } catch {
      parts.push("workspace.yaml:gone");
    }
    for (const files of this.documentGlobs ?? []) {
      parts.push(`${files}:${documentTreeSignature(root, files)}`);
    }
    return parts.sort().join(";");
  }
}

/**
 * Cross-workspace links (DESIGN §4.1, DM-0007): linked workspaces are loaded
 * read-only so `ws:ID` refs resolve in index, brief, graph and validator.
 * A missing linked workspace is a finding, not a crash.
 *
 * TE-0859 / E6-02: `appDirectory` is the derived directory of visible Apps
 * across the registered workspace indexes — internal until E6-06 gates it.
 */
export class LinkedWorkspaces implements Links {
  private indexes = new Map<string, () => Index>();
  private linkMissing = new Map<string, boolean>();
  private linkSources = new Map<string, TrackedWorkspaceSource>();
  private trackedSources: TrackedWorkspaceSource[] = [];
  private refreshing?: Promise<void>;

  constructor(
    readonly appDirectory: AppDirectory = new AppDirectory([]),
    private readonly appSources: readonly AppDirectorySource[] = [],
  ) {}

  static async load(
    ws: LoadedWorkspace,
    home?: string,
    /** TE-0757: indexes of workspaces this daemon already loaded, keyed by
     *  realpath(plansDir) — a link that names a registered workspace reuses
     *  its live index instead of paying a second full scan at start */
    known?: ReadonlyMap<string, KnownWorkspaceIndex>,
  ): Promise<LinkedWorkspaces> {
    const sources: TrackedWorkspaceSource[] = [];
    const byWorkspace = new Map<string, TrackedWorkspaceSource>();
    const byPlans = new Map<string, TrackedWorkspaceSource>();
    const byRoot = new Map<string, TrackedWorkspaceSource>();
    const rootKey = (root: string) => resolve(expandTilde(root, home));
    const addSource = (source: TrackedWorkspaceSource): TrackedWorkspaceSource => {
      sources.push(source);
      byWorkspace.set(source.workspace.trim().toLowerCase(), source);
      return source;
    };

    // the daemon's loaded workspaces are live indexes; the map key is their
    // real plans dir, so the same key also supplies the availability probe
    for (const [plansDir, knownIndex] of known?.entries() ?? []) {
      if (byWorkspace.has(knownIndex.name.trim().toLowerCase())) continue;
      const source = addSource(
        new TrackedWorkspaceSource(
          knownIndex.name,
          undefined,
          plansDir,
          knownIndex.index,
          knownIndex.reload,
          home,
          true,
        ),
      );
      byPlans.set(plansDir, source);
    }

    // a registered workspace that failed to load at daemon start is still a
    // source the directory knows by name: unavailable now, reloadable later
    try {
      for (const [name, entry] of projectEntries(loadRegistry(home))) {
        if (byWorkspace.has(name.trim().toLowerCase())) continue;
        const key = rootKey(entry.root);
        if (byRoot.has(key)) continue;
        const source = addSource(
          new TrackedWorkspaceSource(name, entry.root, undefined, undefined, undefined, home, false),
        );
        byRoot.set(key, source);
      }
    } catch {
      /* a broken registry is the daemon load path's finding, not a links crash */
    }

    const lw = new LinkedWorkspaces(new AppDirectory(sources), sources);
    lw.trackedSources = sources;

    for (const [name, root] of Object.entries(ws.config.links)) {
      let source: TrackedWorkspaceSource | undefined;
      let linked: LoadedWorkspace | undefined;
      try {
        linked = resolveWorkspace(root, { home });
      } catch {
        linked = undefined;
      }
      if (linked !== undefined) {
        try {
          source = byPlans.get(realpathSync(linked.plansDir));
        } catch {
          source = undefined;
        }
      }
      const key = rootKey(root);
      source ??= byRoot.get(key);
      if (source === undefined) {
        source = addSource(
          new TrackedWorkspaceSource(
            name,
            root,
            linked?.plansDir,
            undefined,
            undefined,
            home,
            false,
          ),
        );
        byRoot.set(key, source);
        if (linked !== undefined) {
          try {
            byPlans.set(realpathSync(linked.plansDir), source);
          } catch {
            /* the next sync probes the root again */
          }
        }
      }
      lw.linkSources.set(name, source);
      lw.indexes.set(name, source.index);
      lw.linkMissing.set(name, true);
    }

    // direct links keep the boot-time contract: they load before the daemon
    // answers, exactly as the read-only linked indexes always did
    const direct = [...new Set(lw.linkSources.values())];
    await Promise.all(
      direct.map(async (source) => {
        const ok = await source.sync();
        for (const [name, linkedSource] of lw.linkSources) {
          if (linkedSource === source) lw.linkMissing.set(name, !ok);
        }
      }),
    );
    return lw;
  }

  /** `ws:ID` → that item's status in the linked workspace. */
  statusOf(ref: string): Status | undefined {
    try {
      const parsed = parseItemRef(ref);
      if (!parsed.workspace) return undefined;
      return this.indexes.get(parsed.workspace)?.()?.get(parsed.id)?.meta.status;
    } catch {
      return undefined;
    }
  }

  index(name: string): Index | undefined {
    try {
      return this.indexes.get(name)?.();
    } catch {
      return undefined;
    }
  }

  missing(): string[] {
    return [...this.linkMissing.entries()]
      .filter(([, missing]) => missing)
      .map(([name]) => name);
  }

  /**
   * TE-0868: reconcile every source the directory can name. A missing root
   * turns its getter into UNAVAILABLE; a returned root is loaded again here;
   * a standalone source also reloads when its document inputs move. The call
   * is serialized because findings() can overlap with a web or MCP request.
   */
  refresh(): Promise<void> {
    if (!this.refreshing) {
      this.refreshing = this.reconcile().finally(() => {
        this.refreshing = undefined;
      });
    }
    return this.refreshing;
  }

  private async reconcile(): Promise<void> {
    const unique = [...new Set(this.trackedSources)];
    const results = new Map<TrackedWorkspaceSource, boolean>();
    await Promise.all(
      unique.map(async (source) => {
        results.set(source, await source.sync());
      }),
    );
    for (const [name, source] of this.linkSources) {
      this.linkMissing.set(name, results.get(source) !== true);
    }
  }

  /** TE-0868: the consumer's declared App links checked against the live directory. */
  appHealth(index: Index, workspace: string): Finding[] {
    return appLinkHealthFindings(
      index,
      this.appDirectory,
      new AppAccess(this.appSources, this.appDirectory),
      workspace,
    );
  }

  /** TE-0868: the foreign-index signature the findings cache must watch. */
  appHealthSignature(index: Index): string {
    return appLinkHealthSignature(index, this.appDirectory);
  }
}

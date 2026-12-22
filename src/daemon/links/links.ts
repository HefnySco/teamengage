import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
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
import { documentGlobDir } from "../../core/files/documents.js";
import { globToRegExp } from "../../core/files/source.js";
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
 * The file inputs a source's document index depends on: metadata that moves
 * when bytes change, plus the document-file paths the live index must cover.
 */
interface DocumentInputScan {
  signature: string;
  /** document-file paths relative to the plans dir, with `/` separators */
  paths: Set<string>;
}

/**
 * One workspace the directory can name. The handle owns availability: when
 * the source root or plans dir cannot be read its index getter throws, so a
 * read never serves the old bytes as the current contract. When the source
 * returns, `sync()` loads it again before the getter answers. A registered
 * workspace keeps its live store index while the store is healthy; after an
 * outage its store reloads. If that reload cannot run, a fresh read-only
 * index bridges the gap until a later store reload succeeds.
 *
 * TE-0868: a rename away and back can leave a store watcher dead or make it
 * drop document nodes although every file returns with the same times and
 * sizes. The source therefore does not wait until it sees the outage: every
 * health pass and read compares the live inputs with a primed metadata scan,
 * and also checks that each document file still has a node in the live index.
 */
class TrackedWorkspaceSource implements AppDirectorySource {
  /** AppDirectorySource.index — unavailable sources fail here, never silently. */
  readonly index = (): Index => this.currentIndex();

  private standalone?: Index;
  private inputSignature?: string;
  private documentGlobs?: string[];
  private monitorDocumentInputs = false;
  private down: boolean;
  private fallback = false;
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
    // Prime a registered source at load. The scan stats names and sizes only;
    // it does not pay the second full index scan TE-0757 avoids.
    if (available && shared !== undefined && plansDir !== undefined) {
      this.monitorDocumentInputs = true;
      try {
        this.captureDocumentGlobs(shared());
        this.primeDocumentInputs(plansDir);
      } catch {
        /* the first sync scans the source instead of trusting the live index */
      }
    }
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
    const inputs =
      this.standalone !== undefined || this.monitorDocumentInputs
        ? this.scanDocumentInputs(plansDir)
        : undefined;
    const signature = inputs?.signature ?? "";
    const hasInputBaseline = this.inputSignature !== undefined;
    const inputBaselineMissing = this.monitorDocumentInputs && !hasInputBaseline;
    const documentsMoved =
      inputs !== undefined &&
      hasInputBaseline &&
      this.standalone !== undefined &&
      (this.fallback || this.shared === undefined) &&
      signature !== this.inputSignature;
    const sharedDocumentsMoved =
      inputs !== undefined &&
      hasInputBaseline &&
      this.shared !== undefined &&
      signature !== this.inputSignature;
    // A short rename can make the watcher drop a document node while the
    // files come back byte-identical. Metadata cannot see that case; the
    // path coverage check can.
    const sharedIndexMissingDocuments =
      inputs !== undefined &&
      this.shared !== undefined &&
      !this.fallback &&
      this.sharedMissesDocuments(inputs.paths);
    const sharedNeedsReload = sharedDocumentsMoved || sharedIndexMissingDocuments;
    if ((wasDown || sharedNeedsReload || this.fallback) && this.sharedReload !== undefined) {
      try {
        await this.sharedReload();
        const live = this.shared?.();
        if (live !== undefined) this.captureDocumentGlobs(live);
        const reloadedInputs = this.scanDocumentInputs(plansDir);
        if (
          live !== undefined &&
          reloadedInputs.signature === signature &&
          this.documentPathsCovered(reloadedInputs.paths, live)
        ) {
          this.standalone = undefined;
          this.inputSignature = reloadedInputs.signature;
          this.fallback = false;
          this.down = false;
          this.monitorDocumentInputs = true;
          return true;
        }
        // The tree moved while the store reloaded, or the reload itself
        // missed a document. Do not trust it: the read-only scan below
        // repeats until it gets a stable signature.
      } catch {
        /* the read-only scan below is the bounded fallback */
      }
    }
    if (
      wasDown ||
      needsInitialLoad ||
      documentsMoved ||
      sharedNeedsReload ||
      inputBaselineMissing
    ) {
      try {
        let scanned: Index | undefined;
        let scannedInputs: DocumentInputScan | undefined;
        if (inputs === undefined) {
          scanned = await Index.load(plansDir);
          this.captureDocumentGlobs(scanned);
          scannedInputs = this.scanDocumentInputs(plansDir);
        } else {
          let before = signature;
          for (let attempt = 0; attempt < 2; attempt++) {
            const next = await Index.load(plansDir);
            this.captureDocumentGlobs(next);
            const after = this.scanDocumentInputs(plansDir);
            scannedInputs = after;
            if (after.signature === before) {
              scanned = next;
              break;
            }
            before = after.signature;
          }
        }
        if (scanned === undefined || scannedInputs === undefined) {
          throw new Error("workspace source changed during scan");
        }
        this.standalone = scanned;
        this.inputSignature = scannedInputs.signature;
        this.monitorDocumentInputs = true;
      } catch {
        this.markDown();
        return false;
      }
      // a registered source uses the fresh scan until a later store reload
      // succeeds; a links-only source has no live store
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
    const inputs =
      this.monitorDocumentInputs && this.plansDir !== undefined
        ? this.scanDocumentInputs(this.plansDir)
        : undefined;
    if (inputs !== undefined && inputs.signature !== this.inputSignature) {
      void this.sync().catch(() => {});
      throw new Error("workspace source unavailable");
    }
    if (inputs !== undefined && !this.fallback && this.sharedMissesDocuments(inputs.paths)) {
      void this.sync().catch(() => {});
      throw new Error("workspace source unavailable");
    }
    if (this.fallback && this.standalone !== undefined) {
      // The fallback exists only when no store reload ran or that reload
      // failed. A later watcher revision is not proof that the live index
      // caught these bytes, so only a successful reload may end the fallback.
      return this.standalone;
    }
    if (this.shared !== undefined) return this.shared();
    if (this.standalone !== undefined) return this.standalone;
    throw new Error("workspace source unavailable");
  }

  private markDown(): void {
    this.monitorDocumentInputs = true;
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

  /** Prime the metadata scan later reads compare against. */
  private primeDocumentInputs(plansDir: string): DocumentInputScan {
    const scan = this.scanDocumentInputs(plansDir);
    this.inputSignature = scan.signature;
    this.monitorDocumentInputs = true;
    return scan;
  }

  /**
   * True when the shared live index has no node for a document file present
   * on disk. Only this direction is compared: merged superglobal documents
   * can legitimately produce nodes for files outside this workspace, while
   * a missing disk file already moves the metadata signature.
   */
  private sharedMissesDocuments(paths: Set<string>): boolean {
    if (this.shared === undefined || this.plansDir === undefined || !paths.size) return false;
    try {
      return !this.documentPathsCovered(paths, this.shared());
    } catch {
      return false;
    }
  }

  /** Every document file in `paths` has a live or invalid-file entry in `index`. */
  private documentPathsCovered(paths: Set<string>, index: Index): boolean {
    const plansDir = this.plansDir;
    if (plansDir === undefined) return true;
    const relOf = (path: string): string => {
      const abs = isAbsolute(path) ? path : resolve(plansDir, path);
      return relative(plansDir, abs).split(sep).join("/");
    };
    const covered = new Set<string>();
    const add = (path: string): void => {
      try {
        const abs = isAbsolute(path) ? path : resolve(plansDir, path);
        if (index.docTypeForPath(abs) !== undefined) covered.add(relOf(path));
      } catch {
        /* a path the index cannot classify simply does not cover the scan */
      }
    };
    for (const it of [...index.items.values(), ...index.duplicateNodes]) {
      if (it.path && !it.path.startsWith("workspace.yaml#")) add(it.path);
    }
    // An unparsable document has no node, but invalidFiles is its current
    // index entry; without it every health pass would reload the same file.
    for (const path of index.invalidFiles.keys()) add(path);
    for (const path of paths) {
      if (!covered.has(path)) return false;
    }
    return true;
  }

  /**
   * The document inputs an App read can depend on. A missing directory scans
   * as empty; when a file later appears the signature moves and sync reloads.
   * workspace.yaml is included because it selects the packs and task root.
   * The walk mirrors documentTreeSignature's metadata exactly, and also
   * returns the paths that match the declared document globs.
   */
  private scanDocumentInputs(plansDir: string): DocumentInputScan {
    const root = taskFolderOf(plansDir);
    const parts: string[] = [];
    const paths = new Set<string>();
    try {
      const st = statSync(join(plansDir, "workspace.yaml"));
      parts.push(`workspace.yaml:${st.mtimeMs}:${st.size}`);
    } catch {
      parts.push("workspace.yaml:gone");
    }
    for (const files of this.documentGlobs ?? []) {
      const treeParts: string[] = [];
      const re = globToRegExp(files);
      const walk = (dir: string): void => {
        let entries;
        try {
          entries = readdirSync(dir, { withFileTypes: true });
        } catch {
          return; // a missing or unreadable dir lists nothing
        }
        for (const entry of entries) {
          if (entry.name.startsWith(".")) continue;
          const p = join(dir, entry.name);
          if (entry.isDirectory()) {
            walk(p);
          } else if (entry.isFile()) {
            const relTask = relative(root, p).split(sep).join("/");
            try {
              const st = statSync(p);
              treeParts.push(`${relTask}:${st.mtimeMs}:${st.size}`);
            } catch {
              treeParts.push(`${relTask}:gone`);
            }
            if (re.test(relTask)) {
              paths.add(relative(plansDir, p).split(sep).join("/"));
            }
          }
        }
      };
      walk(documentGlobDir(root, files));
      parts.push(`${files}:${treeParts.sort().join("|")}`);
    }
    return { signature: parts.sort().join(";"), paths };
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

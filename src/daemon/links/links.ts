import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { Index, type IndexedItem } from "../../core/index/index.js";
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

/** One document file's metadata fingerprint. */
interface DocumentInputFile {
  mtimeMs: number;
  size: number;
}

/**
 * The file inputs a source's document index depends on: metadata that moves
 * when bytes change, plus the document-file paths the live index must cover.
 * Only document types that declare a derived content hash are scanned: a
 * type without one can never prove its currency, so watching it turns
 * normal work in a healthy workspace into a false outage. Sibling files of
 * the glob directories are not inputs either — the federated read path
 * serves self-contained documents, and a dead watcher is still caught by a
 * document move or the path-coverage check.
 */
interface DocumentInputScan {
  signature: string;
  workspaceSignature: string;
  documentSignature: string;
  /** document-file paths relative to the plans dir, with `/` separators */
  paths: Set<string>;
  files: Map<string, DocumentInputFile>;
}

/** One watcher turn: debounce plus write-stability time, with a bounded poll interval. */
const SHARED_INDEX_CATCH_UP_MS = 750;
const SHARED_INDEX_CATCH_UP_POLL_MS = 50;
/** The health-pass id of the current async operation — reads outside it never reuse its scan. */
const inputScanPassContext = new AsyncLocalStorage<number>();

/** Hash a file only when it stayed still for the read; otherwise the hash proves nothing. */
function stableFileSha256(path: string): string | undefined {
  try {
    const before = statSync(path);
    const text = readFileSync(path, "utf8");
    const after = statSync(path);
    if (before.mtimeMs !== after.mtimeMs || before.size !== after.size) return undefined;
    return createHash("sha256").update(text).digest("hex");
  } catch {
    return undefined;
  }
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
 * A document-only move is still not an outage when the live index proves it
 * holds exactly those file bytes; only an unproven move reloads the store.
 */
class TrackedWorkspaceSource implements AppDirectorySource {
  /** AppDirectorySource.index — unavailable sources fail here, never silently. */
  readonly index = (): Index => this.currentIndex();

  private standalone?: Index;
  private inputSignature?: string;
  private inputScan?: DocumentInputScan;
  private inputScanPasses = new Set<number>();
  private inputScanCache?: { passId: number; plansDir: string; scan: DocumentInputScan };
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
    let sharedDocumentsMoved = false;
    if (
      inputs !== undefined &&
      hasInputBaseline &&
      this.shared !== undefined &&
      signature !== this.inputSignature
    ) {
      // A normal edit is not an outage when the live index already holds
      // exactly these bytes. Prove that per changed document and adopt the
      // scan as the new baseline; anything unproven still reloads.
      if (!this.fallback && this.sharedIndexHasCurrentDocuments(inputs)) {
        this.adoptDocumentInputs(inputs);
      } else if (
        !this.fallback &&
        this.sharedReload !== undefined &&
        this.inputMoveCanProve(inputs)
      ) {
        // The scan can see the write before chokidar's write-stability delay
        // publishes it to the store. Give the live watcher one bounded turn
        // to prove those bytes before paying a full store reload.
        const caughtUp = await this.sharedIndexCaughtUp(plansDir, inputs);
        if (caughtUp !== undefined) {
          this.adoptDocumentInputs(caughtUp);
        } else {
          sharedDocumentsMoved = true;
        }
      } else {
        sharedDocumentsMoved = true;
      }
    }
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
        const reloadedInputs = this.scanDocumentInputs(plansDir, true);
        if (
          live !== undefined &&
          reloadedInputs.signature === signature &&
          this.documentPathsCovered(reloadedInputs.paths, live)
        ) {
          this.standalone = undefined;
          this.adoptDocumentInputs(reloadedInputs);
          this.fallback = false;
          this.down = false;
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
          scannedInputs = this.scanDocumentInputs(plansDir, true);
        } else {
          let before = signature;
          for (let attempt = 0; attempt < 2; attempt++) {
            const next = await Index.load(plansDir);
            this.captureDocumentGlobs(next);
            const after = this.scanDocumentInputs(plansDir, true);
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
        this.adoptDocumentInputs(scannedInputs);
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
      if (
        !this.fallback &&
        this.shared !== undefined &&
        this.sharedIndexHasCurrentDocuments(inputs)
      ) {
        this.adoptDocumentInputs(inputs);
      } else {
        void this.sync().catch(() => {});
        throw new Error("workspace source unavailable");
      }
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
    this.inputScanCache = undefined;
    const globs = new Set<string>();
    for (const pack of index.loadedPacks()) {
      for (const type of pack.types) {
        // Only a type whose document form derives a content hash can prove
        // its currency against the live index. Watching any other type makes
        // its normal edits look like outages the proof cannot answer.
        if (type.files !== undefined && type.document?.sha256 !== undefined)
          globs.add(type.files);
      }
    }
    this.documentGlobs = [...globs];
  }

  /** Prime the metadata scan later reads compare against. */
  private primeDocumentInputs(plansDir: string): DocumentInputScan {
    const scan = this.scanDocumentInputs(plansDir, true);
    this.adoptDocumentInputs(scan);
    return scan;
  }

  /** Accept a scan as the source's current input baseline. */
  private adoptDocumentInputs(scan: DocumentInputScan): void {
    this.inputScan = scan;
    this.inputSignature = scan.signature;
    this.monitorDocumentInputs = true;
  }

  /**
   * True when the shared live index already holds the exact bytes of every
   * document whose metadata moved. Adds and content edits prove through the
   * document's derived content hash; removes prove through the absence of
   * that file's node. A workspace config move cannot prove currency and
   * stays on the reload path; document types without a derived content hash
   * are never scanned, so every scanned document carries one.
   */
  private sharedIndexHasCurrentDocuments(inputs: DocumentInputScan): boolean {
    const previous = this.inputScan;
    if (this.shared === undefined || this.plansDir === undefined || previous === undefined) {
      return false;
    }
    if (!this.inputMoveCanProve(inputs)) return false;
    let live: Index;
    try {
      live = this.shared();
    } catch {
      return false;
    }
    if (!this.documentPathsCovered(inputs.paths, live)) return false;
    const changed = [...inputs.paths].filter((path) => {
      const before = previous.files.get(path);
      const now = inputs.files.get(path);
      return (
        before === undefined ||
        now === undefined ||
        before.mtimeMs !== now.mtimeMs ||
        before.size !== now.size
      );
    });
    const removed = [...previous.paths].filter((path) => !inputs.paths.has(path));
    if (!changed.length && !removed.length) return false;
    return (
      changed.every((path) => this.liveDocumentMatchesBytes(live, path)) &&
      removed.every((path) => this.liveDocumentRemoved(live, path))
    );
  }

  /** A document-only move is the one shape the per-document currency proof can answer. */
  private inputMoveCanProve(inputs: DocumentInputScan): boolean {
    const previous = this.inputScan;
    return (
      previous !== undefined &&
      inputs.workspaceSignature === previous.workspaceSignature &&
      inputs.documentSignature !== previous.documentSignature
    );
  }

  /**
   * Poll briefly for the shared watcher to publish the scan's document bytes.
   * The wait is bounded; a dead watcher or a genuinely missed update still
   * falls through to the reload path.
   */
  private async sharedIndexCaughtUp(
    plansDir: string,
    initial: DocumentInputScan,
  ): Promise<DocumentInputScan | undefined> {
    const deadline = performance.now() + SHARED_INDEX_CATCH_UP_MS;
    let inputs = initial;
    for (;;) {
      // A read outside this sync can prove and adopt the same scan while the
      // watcher turn is still being polled. That adoption is already the
      // currency proof; do not mistake it for no change and reload anyway.
      if (!this.fallback && inputs.signature === this.inputSignature) return inputs;
      if (this.sharedIndexHasCurrentDocuments(inputs)) return inputs;
      if (performance.now() >= deadline) return undefined;
      await new Promise((resolve) => setTimeout(resolve, SHARED_INDEX_CATCH_UP_POLL_MS));
      inputs = this.scanDocumentInputs(plansDir, true);
    }
  }

  /** The indexed document node backed by exactly this file path. */
  private documentNodeForPath(index: Index, path: string): IndexedItem | undefined {
    if (this.plansDir === undefined) return undefined;
    const abs = isAbsolute(path) ? path : resolve(this.plansDir, path);
    const rel = relative(this.plansDir, abs).split(sep).join("/");
    return [...index.items.values(), ...index.duplicateNodes].find(
      (it) => it.path.split(sep).join("/") === rel,
    );
  }

  /** The live index no longer carries a document entry backed by exactly this file path. */
  private liveDocumentRemoved(index: Index, path: string): boolean {
    if (this.plansDir === undefined) return false;
    const abs = isAbsolute(path) ? path : resolve(this.plansDir, path);
    if (index.docTypeForPath(abs)?.type.document?.sha256 === undefined) return false;
    if (this.documentNodeForPath(index, path) !== undefined) return false;
    const rel = relative(this.plansDir, abs).split(sep).join("/");
    for (const invalidPath of index.invalidFiles.keys()) {
      const invalidAbs = isAbsolute(invalidPath)
        ? invalidPath
        : resolve(this.plansDir, invalidPath);
      const invalidRel = relative(this.plansDir, invalidAbs).split(sep).join("/");
      if (invalidRel === rel) return false;
    }
    return true;
  }

  /** The live node for `path` carries the same content hash as the file on disk. */
  private liveDocumentMatchesBytes(index: Index, path: string): boolean {
    if (this.plansDir === undefined) return false;
    const abs = isAbsolute(path) ? path : resolve(this.plansDir, path);
    const hashField = index.docTypeForPath(abs)?.type.document?.sha256;
    if (typeof hashField !== "string" || !hashField) return false;
    const item = this.documentNodeForPath(index, path);
    if (item === undefined) return false;
    const indexed = (item.meta as unknown as Record<string, unknown>)[hashField];
    if (typeof indexed !== "string") return false;
    const actual = stableFileSha256(abs);
    return actual !== undefined && indexed.toLowerCase() === actual;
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

  /** Start one bounded input-scan pass; repeated reads in it share one scan. */
  beginInputScanPass(passId: number): void {
    this.inputScanPasses.add(passId);
  }

  /** End one input-scan pass; the next pass must stat the tree again. */
  endInputScanPass(passId: number): void {
    this.inputScanPasses.delete(passId);
    if (this.inputScanPasses.size === 0) this.inputScanCache = undefined;
  }

  /**
   * The document inputs an App read can depend on. A missing directory scans
   * as empty; when a file later appears the signature moves and sync reloads.
   * workspace.yaml is included because it selects the packs and task root.
   * The walk mirrors documentTreeSignature's metadata exactly, and also
   * returns the paths that match the declared document globs.
   */
  private scanDocumentInputs(plansDir: string, fresh = false): DocumentInputScan {
    // Cache only inside an explicit pass. A time-based cache can serve a scan
    // taken before the caller's write; a read outside every pass stats fresh.
    const contextPass = inputScanPassContext.getStore();
    const passId =
      contextPass !== undefined && this.inputScanPasses.has(contextPass) ? contextPass : undefined;
    const hit = this.inputScanCache;
    if (
      !fresh &&
      passId !== undefined &&
      hit !== undefined &&
      hit.passId === passId &&
      hit.plansDir === plansDir
    ) {
      return hit.scan;
    }
    const scan = this.readDocumentInputs(plansDir);
    this.inputScanCache = passId === undefined ? undefined : { passId, plansDir, scan };
    return scan;
  }

  /**
   * Read the document input tree. Matched document files keep per-path
   * metadata for the currency proof. Files the globs do not match are not
   * inputs: no scanned document form reads them, and an edit there says
   * nothing about the live index.
   */
  private readDocumentInputs(plansDir: string): DocumentInputScan {
    const root = taskFolderOf(plansDir);
    const paths = new Set<string>();
    const files = new Map<string, DocumentInputFile>();
    const documentParts: string[] = [];
    let workspaceSignature: string;
    try {
      const st = statSync(join(plansDir, "workspace.yaml"));
      workspaceSignature = `workspace.yaml:${st.mtimeMs}:${st.size}`;
    } catch {
      workspaceSignature = "workspace.yaml:gone";
    }
    for (const glob of this.documentGlobs ?? []) {
      const re = globToRegExp(glob);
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
            let stamp: string;
            let stat: DocumentInputFile | undefined;
            try {
              const st = statSync(p);
              stat = { mtimeMs: st.mtimeMs, size: st.size };
              stamp = `${relTask}:${st.mtimeMs}:${st.size}`;
            } catch {
              stamp = `${relTask}:gone`;
            }
            if (re.test(relTask)) {
              documentParts.push(stamp);
              if (stat !== undefined) {
                const relPlans = relative(plansDir, p).split(sep).join("/");
                paths.add(relPlans);
                files.set(relPlans, stat);
              }
            }
          }
        }
      };
      walk(documentGlobDir(root, glob));
    }
    const documentSignature = documentParts.sort().join("|");
    const globSignature = (this.documentGlobs ?? []).slice().sort().join("&");
    return {
      signature: [
        `globs:${globSignature}`,
        workspaceSignature,
        `docs:${documentSignature}`,
      ].join(";"),
      workspaceSignature,
      documentSignature,
      paths,
      files,
    };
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
  private inputScanPassSeq = 0;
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

  private beginInputScanPass(): number {
    const passId = ++this.inputScanPassSeq;
    for (const source of new Set(this.trackedSources)) source.beginInputScanPass(passId);
    return passId;
  }

  private endInputScanPass(passId: number): void {
    for (const source of new Set(this.trackedSources)) source.endInputScanPass(passId);
  }

  /** Run one health pass behind one input-scan snapshot per source. */
  async withHealthPass<T>(run: () => Promise<T>): Promise<T> {
    const passId = this.beginInputScanPass();
    try {
      return await inputScanPassContext.run(passId, run);
    } finally {
      this.endInputScanPass(passId);
    }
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

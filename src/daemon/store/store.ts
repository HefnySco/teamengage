import { copyFile, mkdir, readFile, stat, unlink } from "node:fs/promises";
import YAML, { type Document as YamlDocument } from "yaml";
import { existsSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Index, type IndexedItem } from "../../core/index/index.js";
import { ChangeLog, itemSnapshotSignature } from "../../core/index/changes.js";
import {
  acceptingFolderSet,
  folderCycle,
  folderFieldValid,
  folderNameKey,
  folderSetKey,
  newFolderId,
  resolveFolderSet,
  type FolderNode,
} from "../../core/index/folders.js";
import { EventLog, eventFileName } from "../../core/events/log.js";
import { SYSTEM_CLOCK, type Clock } from "../../core/clock/clock.js";
import { MailStore, type MailVia, type Message } from "./mail.js";
import {
  parseItemFile,
  parseDocFile,
  parseMarkdown,
  serializeMarkdown,
  setFrontmatterScalar,
  appendLog,
  appendToSection,
  emitFrontmatter,
  parseArtifacts,
  renderChecks,
} from "../../core/files/markdown.js";
import {
  appendRecord,
  provenanceFields,
  renderRecordLine,
  streamOfSection,
  streamSpec,
  moveRecordText,
  MOVE_STREAM,
  type RecordCtx,
} from "../../core/files/records.js";
import {
  withTeTag,
  withoutTeTag,
  toSourcePath,
  appendNote,
  appendSection,
  setTouches,
  removeNote,
  resolveSource,
  setTitleLine,
  setDependsLine,
  setParentLine,
  setFeatureLine,
  setRelatesLine,
  setFoundByLine,
  replaceSection,
  removeSection,
  sectionBody,
  PROTECTED_SECTIONS,
} from "../../core/files/source.js";
import { normalizeDomain, normalizeDomains, type DomainDef } from "../../core/domains/domains.js";

/** keywords: trimmed, lowercase, unique. */
const normalizeKeywords = (k: string[]) => [...new Set(k.map((w) => w.trim().toLowerCase()).filter(Boolean))];

/** File types `attach` allows under `.artifacts/` (documents and mockups only). */
const ARTIFACT_TYPES = new Set(["png", "jpg", "webp", "gif", "svg", "pdf", "html", "md", "txt", "json", "csv"]);

/** TE-0845: the purposes `attach` accepts for an artifact link. */
const ARTIFACT_PURPOSES = new Set(["reference", "revision", "approval", "source"]);

/** TE-0845: an indented `key: value` link-metadata line under an artifact entry. */
const ARTIFACT_LINK_META = /^[ \t]+(?:purpose|revision|source|viewers)[ \t]*:/i;

/**
 * TE-0845: remove one `## Artifacts` entry — the `- <path> — <caption>`
 * line plus the indented `key: value` metadata block under it (the file on
 * disk and every other link stay). Same last-section/fence rules as
 * removeSectionLines; undefined when no entry names `want`.
 */
function removeArtifactLink(text: string, want: string): string | undefined {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  let inFence = false;
  let at = -1;
  const headings: number[] = [];
  lines.forEach((l, i) => {
    if (/^\s*(```|~~~)/.test(l)) inFence = !inFence;
    if (inFence) return;
    if (/^##\s/.test(l)) headings.push(i);
    if (/^##\s+artifacts\s*$/i.test(l)) at = i;
  });
  if (at === -1) return undefined;
  const next = headings.find((h) => h > at) ?? lines.length;
  let end = next;
  while (end - 1 > at && lines[end - 1].trim() === "") end--;
  const isEntry = (l: string) => /^-\s+(\S+)\s+[—–]/.exec(l.trim())?.[1] === want;
  const body = lines.slice(at + 1, end);
  const idx = body.findIndex(isEntry);
  if (idx === -1) return undefined;
  // the entry line plus its contiguous indented key: value block
  let drop = idx + 1;
  while (drop < body.length && ARTIFACT_LINK_META.test(body[drop])) drop++;
  const kept = [...body.slice(0, idx), ...body.slice(drop)];
  const after = lines.slice(next);
  return [
    ...lines.slice(0, at + 1),
    ...(kept.length ? ["", ...kept] : []),
    ...(after.length ? ["", ...after] : [""]),
  ].join(eol);
}
import {
  DISCUSSION_SECTIONS,
  filePrefix,
  nextTaskNumber,
  renderSimpleFile,
  renderTaskFile,
  taskFileName,
} from "../../core/files/template.js";
import { claimToYaml } from "../../core/claims/claims.js";
import { transition, type Action, type Actor, type AppLinkVerdict, type Effect } from "../../core/state/machine.js";
import { initialStatusOf, loadPack, typeSpec } from "../../core/pack/load.js";
import { PACK } from "../../core/model/item.js";
import {
  DEFAULT_TYPE,
  DISCUSSION_TYPE,
  DRAFT_STATUS,
  FEATURE_TYPE,
  UNBLOCK_DONE,
  UNBLOCK_EARLY,
  DEPENDS_FIELD,
  TOUCHES_FIELD,
  isContainerType,
  type MachineField,
  type PromoState,
  type SeqField,
  type UnblocksOn,
} from "../pack.js";
import { DecisionMeta, type Check, type Event, type ItemMeta, type Question, type Status, VerifyFile, type VerifyResult } from "../../core/model/index.js";
import { parseDuration } from "../../core/model/workspace.js";
import type { Claim } from "../../core/model/claim.js";
import { ConflictError, ForbiddenError, InvalidTransitionError, NotFoundError, ValidationError } from "../../core/model/errors.js";
import { parseItemRef } from "../../core/address/refs.js";
import { teCommand } from "../../core/address/te-command.js";
import type { Session } from "../../core/model/session.js";
import { git, mergeInProgress, isRepo } from "../../resources/git/git.js";
import { writeFileAtomic } from "./atomic.js";
import type { LoadedWorkspace } from "../../core/config/config.js";

/**
 * Plans store (DESIGN §6.1, §6.2): the only code allowed to change plan files.
 * A single in-process queue serializes every mutation on this machine; each
 * mutation = CAS check → transition → atomic write → event → one git commit
 * in the plans repo. Never pushes (principle 7).
 */

export interface MutationSpec {
  /** Mutate the parsed doc. Return new meta (version bumped by the store),
   *  log lines, event stubs, effects, and optional aux file writes/deletes. */
  run: (doc: { meta: ItemMeta; sections: { heading: string; body: string }[]; path: string }) => {
    meta: ItemMeta;
    logLines?: string[];
    events?: Array<Omit<Event, SeqField | MachineField>>;
    effects?: Effect[];
    writes?: Array<{ rel: string; content: string }>;
    deletes?: string[];
  };
  /** Commit message suffix, e.g. `GL-0013 claimed by a@m#1`. */
  message: string;
}

export interface PerformResult {
  meta: ItemMeta;
  effects: Effect[];
  /** Effects the daemon executes outside the plans repo (merge, worktrees…). */
  external: Effect[];
  events: Event[];
  /** TE-0818: side-effect notes the action's reply carries — e.g. the
   *  agent skill-link sync a workspace skill's status change ran. The
   *  transition already committed; these never refuse it. */
  notes?: string[];
}

export class PlansStore {
  private tail: Promise<unknown> = Promise.resolve();
  /** true while a queued job runs — init inside the queue must not await performs */
  private inQueue = false;
  private index!: Index;
  private events!: EventLog;
  private mail!: MailStore;
  private ready = false;
  /**
   * Called for each committed event (SSE fan-out; meta is the item's new meta).
   * `delta` is the workspace change the write produced (LC1): the version
   * after it and every item id that moved — undefined for events fired
   * outside the write queue.
   */
  onEvent?: (ev: Event, meta?: ItemMeta, delta?: { version: number; ids: string[] }) => void;
  /**
   * LC1 (TE-0566): the workspace version log — survives reindex() so a
   * pull's delta still answers `?since=` against the same numbering.
   */
  readonly changes = new ChangeLog();
  /** events queued inside a write job, flushed with the job's delta */
  private pendingEvents: { ev: Event; meta?: ItemMeta }[] = [];
  /**
   * Called after every file the store writes or deletes (absolute path;
   * content=null for deletes) — the watcher subscribes so daemon writes
   * aren't re-detected as human edits.
   */
  onFileWrite?: (absPath: string, content: string | null) => void;
  /**
   * Called after each commit the daemon writes to the plans repo — the
   * daemon wires it to the sync:auto push so every commit is published
   * promptly (DE-0299). Fired from inside the write queue; the listener
   * must only schedule work, never await git itself.
   */
  onCommit?: () => void;

  constructor(
    readonly ws: LoadedWorkspace,
    readonly machine: string,
    /** one clock per process — every record timestamp and TransitionCtx.now comes from it (TE-0310) */
    readonly clock: Clock = SYSTEM_CLOCK,
  ) {}

  async init(): Promise<void> {
    this.index = await Index.load(
      this.ws.plansDir,
      undefined,
      undefined,
      undefined,
      this.clock,
      this.changes,
      this.ws.superGlobal ? "superglobal" : "project",
    );
    this.index.setReviewUnblocks(this.ws.config.review_unblocks);
    // the is:stuck search flag reads the same numbers the web's isStuck does
    this.index.maxAttempts = this.ws.config.max_attempts;
    this.index.staleAfterMs = parseDuration(this.ws.config.stale_after);
    this.events = new EventLog(join(this.ws.plansDir, "events"), this.machine, this.clock);
    this.mail = new MailStore(this.ws.plansDir, this.machine);
    this.ready = true;
    // TE-0299: a direct init (daemon start, tests) awaits the sweep so the
    // index it hands back is settled; init inside the write queue cannot
    // await its own performs, so it fires and forgets there
    const migrateStart = performance.now();
    const migrated = this.promoteSourceDrafts().catch((err: Error) =>
      process.stderr.write(`teamengaged: lifecycle migration failed: ${err.message}\n`),
    );
    if (!this.inQueue) await migrated;
    // TE-0757: the start log reports the migration sweep as its own step
    this.migrateMs = Math.round(performance.now() - migrateStart);
  }

  /** TE-0757: ms the lifecycle migration sweep took at init — the daemon
   *  prints it as a start step next to the index load sections */
  migrateMs?: number;

  /**
   * TE-0299 — the one-time lifecycle migration: a stored node whose type
   * declares a lifecycle that its stored status is not in, still sitting
   * at the status field's default (the pre-upgrade start for every node),
   * moves to the type's initial through the pack's source_ready row — one
   * event and one log line each, so a restart finds none and moves
   * nothing. Other out-of-set statuses are flagged at index load instead.
   */
  private async promoteSourceDrafts(): Promise<void> {
    const start = PACK.fields.status?.default;
    const daemon: Actor = { kind: "daemon", session: "daemon", machine: this.machine };
    for (const it of [...this.index.items.values()]) {
      const lifecycle = typeSpec(PACK, it.meta.type)?.statuses;
      if (!lifecycle || lifecycle.includes(it.meta.status)) continue;
      if (it.meta.status !== start) continue;
      // re-read each attempt — another queued write may have moved the item
      for (let attempt = 0; attempt < 3; attempt++) {
        const cur = this.index.get(it.meta.id);
        if (!cur || cur.meta.status !== start) break;
        try {
          await this.perform(it.meta.id, cur.meta.version, daemon, { type: "source_ready" });
          break;
        } catch (e) {
          if (!(e instanceof ConflictError) || attempt === 2) {
            process.stderr.write(
              `teamengaged: lifecycle migration skipped ${it.meta.id}: ${(e as Error).message}\n`,
            );
            break;
          }
        }
      }
    }
  }

  /** The per-machine message store beside the event log (TE-0285/T1). */
  get mailStore(): MailStore {
    return this.mail;
  }

  /** Append one event outside a transition — for ops that write state directly (GL-0355). */
  logEvent(e: Omit<Event, SeqField | MachineField>): Promise<Event> {
    return this.events.append(e);
  }

  /**
   * TE-0285 (T1): queue a message record for an item — the mail file and the
   * event join one commit, like a transition's writes. Called from ops.tell;
   * the ops layer resolves the holder session and the sender line.
   */
  tellMessage(
    m: { item: string; session?: string; text: string; priority: "normal" | "urgent"; from: string },
    actor: Actor,
  ): Promise<Message> {
    return this.enqueue(async () => {
      await this.assertReady();
      const msg = await this.mail.send({ ...m, sent_at: this.clock.iso() });
      const ev = await this.events.append({
        ts: msg.sent_at,
        actor: actor.session,
        item: m.item,
        action: "tell",
        note: `${msg.id} ${msg.priority}${msg.session ? ` → ${msg.session}` : ""} — ${m.text.slice(0, 120)}`,
      });
      this.queueEvent(ev);
      await this.commitPaths(
        [this.mail.relFile(), join("events", this.machine, eventFileName(ev.ts))],
        `te: tell ${m.item} ${msg.id} by ${actor.session}`,
      );
      return msg;
    });
  }

  /**
   * TE-0285 (T1): hand the calling session its messages — every queued
   * record whose item the session currently holds, and every delivered
   * record whose delivered_to session lost the claim (delivery follows the
   * live claim, so the new holder picks it up again) — and mark them
   * delivered with the caller's `via`. One mail-file append per record,
   * one event, one commit.
   */
  deliverMessages(session: Session, via: MailVia): Promise<Message[]> {
    return this.enqueue(async () => {
      await this.assertReady();
      const held = new Set(
        [...this.index.claims.values()]
          .filter((c) => c.holder === session.id && !c.conflicted)
          .map((c) => c.item),
      );
      const now = this.clock.iso();
      const out: Message[] = [];
      for (const m of await this.mail.list()) {
        const staleDelivery = m.state === "delivered" && m.delivered_to !== session.id;
        if ((m.state !== "queued" && !staleDelivery) || !held.has(m.item)) continue;
        const d = await this.mail.update(m.id, {
          state: "delivered",
          delivered_via: via,
          delivered_at: now,
          delivered_to: session.id,
        });
        if (d) out.push(d);
      }
      if (out.length) {
        const ev = await this.events.append({
          ts: now,
          actor: session.id,
          session: session.id,
          action: "mail",
          note: `${out.map((m) => m.id).join(", ")} delivered via ${via}`,
        });
        this.queueEvent(ev);
        await this.commitPaths(
          [this.mail.relFile(), join("events", this.machine, eventFileName(ev.ts))],
          `te: mail delivered to ${session.id}`,
        );
      }
      return out;
    });
  }

  /**
   * TE-0285 (T1): the target session answers a delivered message. The
   * session the message was delivered to may ack it — and so may the item's
   * current holder, because a delivered record can outlive the session that
   * picked it up (delivery follows the live claim).
   */
  ackMessage(mid: string, session: Session, reply: string): Promise<Message> {
    return this.enqueue(async () => {
      await this.assertReady();
      const cur = await this.mail.get(mid);
      if (!cur) throw new NotFoundError(`message ${mid} not found`);
      if (cur.state === "queued") {
        throw new ValidationError(`message ${mid} was never delivered to a session`);
      }
      const claim = this.index.claims.get(cur.item);
      const isCurrentHolder = claim?.holder === session.id && !claim.conflicted;
      if (cur.delivered_to !== session.id && !isCurrentHolder) {
        throw new ForbiddenError(`message ${mid} was delivered to ${cur.delivered_to} — only that session answers it`);
      }
      if (cur.state === "acked") return cur; // idempotent re-ack
      const now = this.clock.iso();
      const msg = (await this.mail.update(mid, {
        state: "acked",
        ack_text: reply,
        acked_at: now,
      }))!;
      const ev = await this.events.append({
        ts: now,
        actor: session.id,
        session: session.id,
        item: cur.item,
        action: "ack",
        note: `${mid} — ${reply.slice(0, 120)}`,
      });
      this.queueEvent(ev);
      await this.commitPaths(
        [this.mail.relFile(), join("events", this.machine, eventFileName(ev.ts))],
        `te: ack ${mid} by ${session.id}`,
      );
      return msg;
    });
  }

  /** Re-read every plan file from disk (after a pull changed many at once). */
  reindex(): Promise<void> {
    return (async () => {
      const prev = this.index as Index | undefined;
      this.index = await Index.load(
        this.ws.plansDir,
        undefined,
        undefined,
        undefined,
        this.clock,
        this.changes,
        this.ws.superGlobal ? "superglobal" : "project",
      );
      this.index.setReviewUnblocks(this.ws.config.review_unblocks);
      this.index.maxAttempts = this.ws.config.max_attempts;
      this.index.staleAfterMs = parseDuration(this.ws.config.stale_after);
      // LC1: the fresh index seeded its change signatures silently at load
      // — diff it against the index it replaced so a pull's changes land
      // in the same delta stream `?since=` reads
      const changed: string[] = [];
      const removed: string[] = [];
      for (const [id, it] of this.index.items) {
        const old = prev?.items.get(id);
        if (!old || itemSnapshotSignature(old) !== itemSnapshotSignature(it)) changed.push(id);
      }
      for (const id of prev?.items.keys() ?? []) {
        if (!this.index.items.has(id)) removed.push(id);
      }
      this.changes.commit({ changed, removed });
      // TE-0299: drafts arriving through a pull get the same one-time move
      const migrated = this.promoteSourceDrafts().catch((err: Error) =>
        process.stderr.write(`teamengaged: lifecycle migration failed: ${err.message}\n`),
      );
      if (!this.inQueue) await migrated;
    })();
  }

  get idx(): Index {
    return this.index;
  }

  /** Serialize all writes through one queue. */
  enqueue<T>(job: () => Promise<T>): Promise<T> {
    const wrapped = async () => {
      this.inQueue = true;
      const versionBefore = this.changes.current;
      try {
        return await job();
      } finally {
        this.inQueue = false;
        this.flushEvents(versionBefore);
      }
    };
    const run = this.tail.then(wrapped, wrapped);
    this.tail = run.catch(() => {});
    return run;
  }

  /**
   * LC1: queue an event for the SSE fan-out. Events fire when the write
   * queue job ends, not where they are appended — the delta they carry
   * ({version, ids}) only exists once the job's index updates derive.
   */
  private queueEvent(ev: Event, meta?: ItemMeta): void {
    this.pendingEvents.push({ ev, meta });
  }

  /** Fire the queued events with the delta the job produced (LC1). */
  private flushEvents(versionBefore: number): void {
    const pending = this.pendingEvents.splice(0);
    if (!pending.length) return;
    const d = this.changes.since(versionBefore);
    const delta = {
      version: this.changes.current,
      ids: d.full ? [] : [...new Set([...d.changed, ...d.removed])],
    };
    for (const p of pending) this.onEvent?.(p.ev, p.meta, delta);
  }

  /**
   * TE-0816: a pack document file (App, skill, rule, machine, playbook, …)
   * changed or went away on disk — re-read it, or drop its node, inside
   * the write queue. The file's own bytes are never rewritten here: a
   * human edit is taken as-is, and a daemon write already re-indexed
   * itself, so neither produces a false human edit.
   */
  reloadDocument(path: string): Promise<void> {
    return this.enqueue(async () => {
      if (existsSync(path)) await this.index.upsertFile(path);
      else this.index.removeFile(path);
    });
  }

  private async assertReady(): Promise<void> {
    if (!this.ready) await this.init();
  }

  private async plansRepoHealthy(): Promise<void> {
    if (!(await isRepo(this.ws.plansDir))) return; // plans dir may not be a repo yet
    if (await mergeInProgress(this.ws.plansDir)) {
      throw new ConflictError("plans repo has a merge in progress — resolve it first");
    }
    const bad = await git(this.ws.plansDir, ["status", "--porcelain"]);
    if (/^(UU|AA|DD|U.|.U) /m.test(bad)) {
      throw new ConflictError("plans repo has unresolved git conflicts — resolve them first");
    }
  }

  /**
   * Is this node a pack document file (TE-0452)? — its own pack's type
   * declares the `files:` glob that named it. A document node's open
   * frontmatter parses through parseDocFile, never the item schema.
   */
  private isDocNode(it: IndexedItem): boolean {
    const pack = this.index.packOf(it) ?? PACK;
    return typeSpec(pack, it.meta.type)?.files !== undefined;
  }

  /**
   * TE-0844: the writable document file behind a pack document node —
   * where its `## Artifacts` section lives — or undefined for item nodes
   * (their section lives in the item file). Refuses the nodes that have
   * no markdown document to hold the section: collection nodes
   * (workspace.yaml), whole-file YAML documents and status_line documents
   * (the file persists only its status line), plus a merged machine whose
   * only copy is the shared superglobal base.
   */
  private documentArtifactFile(it: IndexedItem, verb: string): string | undefined {
    if (it.stored_fields === undefined) return undefined;
    const ty = typeSpec(this.index.packOf(it) ?? PACK, it.meta.type);
    if (ty?.files === undefined) {
      throw new ValidationError(`${verb}: ${it.meta.id} is a collection node — it has no document file`);
    }
    if (ty.document?.form === "yaml") {
      throw new ValidationError(`${verb}: ${it.meta.id} is a whole-file YAML document — no ## Artifacts section`);
    }
    if (ty.document?.status_line === true) {
      throw new ForbiddenError(`${verb}: ${it.meta.id} persists only its status line — artifacts are not writable there`);
    }
    const abs = join(this.ws.plansDir, it.path);
    if (!existsSync(abs)) {
      throw new ForbiddenError(
        `${verb}: ${it.meta.id}'s document lives in the shared superglobal workspace — no local file to write`,
      );
    }
    return abs;
  }

  /**
   * Write one item file atomically; bumps version and `updated`. `recCtx`
   * carries the write's provenance: every log line and every section write
   * whose heading is a declared record stream lands through the kernel
   * append path (TE-0387 / K4) — a record with at/actor/basis, never a
   * bare line.
   */
  private async writeItemDoc(
    path: string,
    text: string,
    meta: ItemMeta,
    logLines: string[],
    sectionWrites: Array<{ heading: string; text: string }> = [],
    recCtx: RecordCtx = {},
  ): Promise<string> {
    // TE-0452: a pack document node's open frontmatter never parses through
    // the item schema — the doc codec keeps every stored key. TE-0819: a
    // document's stored frontmatter carries no id (the node id is derived),
    // so the doc check falls back to the path's `files:` glob
    const it = typeof meta.id === "string" ? this.index.get(meta.id) : undefined;
    const docType = it === undefined ? this.index.docTypeForPath(path) : undefined;
    const isDoc = it !== undefined ? this.isDocNode(it) : docType !== undefined;
    // TE-0817: a status_line document's file persists only its status
    // line — every other write path (annotate, setters, section writes)
    // would rewrite bytes the type promises to keep, so it refuses here;
    // the lifecycle transition in perform() is the one allowed writer
    const statusLineType =
      (it !== undefined
        ? typeSpec(this.index.packOf(it) ?? PACK, it.meta.type)
        : docType?.type
      )?.document?.status_line === true;
    if (statusLineType) {
      throw new ForbiddenError(
        `${path} persists only its status line — a lifecycle transition is the only writer`,
      );
    }
    const doc = isDoc ? parseDocFile(text, path) : parseItemFile(text, path);
    doc.meta = meta;
    // TE-0452: record streams resolve on the node's own pack — a node of a
    // second pack carries the streams its pack declares, the bound pack
    // stays the fallback
    const ctx = {
      ...recCtx,
      pack: recCtx.pack ?? (it !== undefined ? this.index.packOf(it) : docType?.pack),
    };
    for (const l of logLines) appendLog(doc, l, ctx);
    for (const s of sectionWrites) {
      const stream = streamOfSection(s.heading, ctx.pack);
      if (stream) appendRecord(doc, stream.id, s.text, ctx);
      else appendToSection(doc, s.heading, s.text);
    }
    const out = serializeMarkdown(doc);
    await writeFileAtomic(path, out);
    this.onFileWrite?.(path, out);
    return out;
  }

  /**
   * Apply a state-machine action to an item (CAS-checked). `ctx.guard` runs
   * inside the write queue, after the version check and before the transition
   * — use it for cross-item invariants like claim target overlap.
   */
  perform(
    id: string,
    expectedVersion: number,
    actor: Actor,
    action: Action,
    ctx: {
      depsDone?: boolean;
      guard?: () => void | Promise<void>;
      /** bump claim.last_seen in the same write+commit (used by log). */
      touchClaim?: boolean;
      /** issues verdicts since the last human action — evaluated inside the queue (send-back cap). */
      priorBounces?: () => number | Promise<number>;
      /** Whether the claim's holder can't act from this daemon — evaluated inside the queue. */
      holderAway?: () => boolean;
      /** Id of an ancestor plan on hold or still a draft — evaluated inside the queue like holderAway. */
      planHold?: () => string | undefined;
      /** The pausing ancestor's stored status — names draft vs hold in the refusal (TE-0754). */
      planHoldStatus?: () => string | undefined;
      /** TE-0764: the app_linked verdict approve_plan reads — evaluated inside the queue like holderAway. */
      appLink?: () => AppLinkVerdict | Promise<AppLinkVerdict>;
    } = {},
  ): Promise<PerformResult> {
    return this.enqueue(async () => {
      // TE-0669 / R3: the superglobal workspace holds shared facts, never
      // work — no claim, review, dispatch or lifecycle transition runs there.
      if (this.ws.superGlobal) {
        throw new ForbiddenError("the superglobal workspace is read-only — its nodes are shared facts, not work items");
      }
      await this.assertReady();
      await this.plansRepoHealthy();
      const it = this.index.get(id);
      if (!it) throw new NotFoundError(`item ${id} not found`);
      if (it.meta.version !== expectedVersion) {
        throw new ConflictError(`${id} is at version ${it.meta.version}, you have ${expectedVersion}`, {
          item: it.meta,
        });
      }
      await ctx.guard?.();
      const absPath = join(this.ws.plansDir, it.path);
      // TE-0452: a pack document node's open frontmatter parses through the
      // doc codec, never the item schema — same split writeItemDoc makes
      const isDoc = this.isDocNode(it);
      const rawText = await readFile(absPath, "utf8");
      const doc = isDoc ? parseDocFile(rawText, absPath) : parseItemFile(rawText, absPath);
      if (isDoc) {
        // TE-0817: the file's status line is case-insensitive and may be
        // absent — the index already resolved the type's initial status,
        // so an absent line reads as that, never as "no status"
        const m = doc.meta as Record<string, unknown>;
        if (typeof m.status === "string") m.status = m.status.trim().toLowerCase();
        if (!m.status) m.status = it.meta.status;
        if (typeSpec(this.index.packOf(it) ?? PACK, it.meta.type)?.document?.status_line === true) {
          // the doc codec stores no kernel fields — the transition's
          // type scoping and status_line guard need them on the meta
          m.type = it.meta.type;
          m.id = it.meta.id;
        }
      }
      const claim = this.index.claims.get(id) ?? null;
      const now = this.clock.iso();
      const pack = this.index.packOf(it) ?? loadPack();
      // TE-0817: a status_line document persists only its frontmatter
      // status line — the transition still runs (its refusals and events
      // are the lifecycle), but the file write below touches that one
      // line and nothing else
      const statusLineDoc =
        isDoc && typeSpec(pack, it.meta.type)?.document?.status_line === true;
      const tr = transition(
        doc.meta as ItemMeta,
        action,
        actor,
        {
          now,
          claim,
          depsDone: ctx.depsDone,
          priorBounces: ctx.priorBounces ? await ctx.priorBounces() : undefined,
          holderAway: ctx.holderAway ? ctx.holderAway() : undefined,
          planHold: ctx.planHold ? ctx.planHold() : undefined,
          planHoldStatus: ctx.planHoldStatus ? ctx.planHoldStatus() : undefined,
          appLink: ctx.appLink ? await ctx.appLink() : undefined,
          escalation: { after: this.ws.config.escalate_after, max: this.ws.config.max_attempts },
          reviewModels: this.ws.config.review_models,
          // TE-0397 / K-f: the phase-entry `writes` scope — the item's own
          // pack decides which relations write, the index's projections
          // which sources are in scope, the node map what a `pin` copies
          phaseScope: {
            pack,
            inherited: it.inherited ?? [],
            nodes: this.index.items,
          },
        },
        pack,
      );

      // a status_line document has no version field to bump — NaN would
      // land in the meta the caller reads back
      const newMeta = statusLineDoc ? tr.meta : { ...tr.meta, version: expectedVersion + 1 };
      const writes: Array<{ rel: string; content: string }> = [];
      const deletes: string[] = [];
      const external: Effect[] = [];
      for (const e of tr.effects) {
        switch (e.type) {
          case "write_claim":
            writes.push({ rel: join("claims", `${id}.yaml`), content: claimToYaml(e.claim) });
            break;
          case "delete_claim":
            deletes.push(join("claims", `${id}.yaml`));
            break;
          case "create_decision":
            writes.push({
              rel: join("decisions", `${e.decisionId}.md`),
              content: decisionFile(
                e.decisionId,
                e.title,
                id,
                actor,
                now,
                undefined,
                e.question,
                undefined,
                e.apps,
              ),
            });
            break;
          case "update_decision": {
            const prev = this.index.decisions.get(e.decisionId);
            writes.push({
              rel: join("decisions", `${e.decisionId}.md`),
              content: decisionFile(e.decisionId, e.title, id, actor, now, prev?.meta),
            });
            break;
          }
          case "decision_processed": {
            const prev = this.index.decisions.get(e.decisionId);
            if (!prev) break;
            writes.push({
              rel: join("decisions", `${e.decisionId}.md`),
              content: decisionFile(
                e.decisionId,
                prev.meta.title,
                id,
                actor,
                now,
                prev.meta,
                undefined,
                now,
              ),
            });
            break;
          }
          default:
            external.push(e);
        }
      }

      let touchedClaim: Claim | undefined;
      if (ctx.touchClaim && claim) {
        touchedClaim = { ...claim, last_seen: now };
        writes.push({ rel: join("claims", `${id}.yaml`), content: claimToYaml(touchedClaim) });
      }

      const relItem = relative(this.ws.plansDir, absPath);
      if (statusLineDoc) {
        // TE-0817: only the status line may move — every other byte of
        // the document (comments, folded values, body, log sections)
        // stays exactly as written. An unchanged status writes nothing.
        if (tr.meta.status !== doc.meta.status) {
          const out = setFrontmatterScalar(rawText, "status", String(tr.meta.status));
          if (out === undefined) {
            throw new InvalidTransitionError(
              `${id} has no frontmatter status line to write`,
              it.meta.status,
              action.type,
            );
          }
          await writeFileAtomic(absPath, out);
          this.onFileWrite?.(absPath, out);
        }
      } else {
        await this.writeItemDoc(absPath, doc.raw.text, newMeta, tr.log, tr.sectionWrites, {
          node: id,
          at: now,
          actor: { session: actor.session, machine: actor.machine },
        });
      }
      for (const w of writes) {
        const p = join(this.ws.plansDir, w.rel);
        await writeFileAtomic(p, w.content);
        this.onFileWrite?.(p, w.content);
      }
      const { unlink } = await import("node:fs/promises");
      for (const d of deletes) {
        const p = join(this.ws.plansDir, d);
        if (existsSync(p)) await unlink(p);
        this.onFileWrite?.(p, null);
      }

      const events: Event[] = [];
      const eventFiles = new Set<string>();
      for (const e of tr.events) {
        const full = await this.events.append(e);
        // the event file is part of the same mutation — commit it too,
        // else it lingers untracked and never syncs
        eventFiles.add(join("events", this.machine, eventFileName(full.ts)));
        events.push(full);
        this.queueEvent(full, newMeta);
      }

      await this.commitPaths(
        [relItem, ...writes.map((w) => w.rel), ...eventFiles],
        `te: ${id} ${action.type} by ${actor.session}`,
        deletes,
      );

      // reindex
      await this.index.upsertFile(absPath);
      if (touchedClaim) this.index.setClaim(touchedClaim);
      for (const e of tr.effects) {
        if (e.type === "write_claim") this.index.setClaim(e.claim);
        if (e.type === "delete_claim") this.index.setClaim(null, id);
        if (
          e.type === "create_decision" ||
          e.type === "update_decision" ||
          e.type === "decision_processed"
        ) {
          const dpath = join(this.ws.plansDir, "decisions", `${e.decisionId}.md`);
          const d = parseMarkdown(await readFile(dpath, "utf8"), DecisionMeta, dpath);
          this.index.decisions.set(e.decisionId, {
            meta: d.meta,
            sections: d.sections,
            path: dpath,
          });
        }
      }
      return { meta: newMeta, effects: tr.effects, external, events };
    });
  }

  /**
   * TE-0703: a dependency is ordering — it may only name an item of this
   * workspace (or, inside a create batch, an earlier item of the batch, a
   * `#N` ref the caller already resolved). A `ws:ID` ref waits on state
   * this workspace does not own and a missing id leaves the edge broken —
   * both are refused; relates, found_by and parent keep cross-workspace
   * refs because they are reference only.
   */
  private assertLocalDeps(refs: string[], batchIds: string[] = [], at?: string) {
    for (const ref of refs) {
      const parsed = parseItemRef(ref); // throws ValidationError on a bad ref
      const local = !parsed.workspace && (this.index.items.has(parsed.id) || batchIds.includes(parsed.id));
      if (!local) {
        throw new ValidationError(
          `${at ? `${at}: ` : ""}a dependency must be an item in this workspace (${this.ws.config.name}) — run ${teCommand(`mirror ${ref}`, this.ws.config.name)} (human)`,
        );
      }
    }
  }

  /**
   * Create new items (propose). Agents and humans may create items but only
   * at the type's declared initial status — the status field's default
   * (`draft`) for a type without one (DESIGN §5, TE-0299). Ids are
   * allocated per prefix as max+1.
   *
   * Overlay mode: each item also gets a real task file rendered from the
   * template (core/files/template.ts) at `<project folder>/TASK-NN-<slug>.md`
   * (epics: `PHASE-NN-…`), tagged `te: <id>`, plus an optional `.simple.md`
   * companion; the item records it as `source` and holds no copied content.
   * Task files are the human's to commit, like every task file.
   */
  createItems(
    drafts: Array<{
      type: string;
      title: string;
      project?: string;
      targets?: string[];
      depends_on?: string[];
      parent?: string;
      /** epics only: the feature this plan delivers */
      feature?: string;
      relates?: string[];
      found_by?: string[];
      /** TE-0704: the `ws:ID` ref a mirror item points at — kernel writes
       *  it, never the agent (te mirror is human only) */
      mirror_of?: string;
      summary?: string;
      acceptance?: string[];
      touches?: string[];
      checks?: Check[];
      /** discussion items: body text of the fixed ## sections, keyed by heading */
      sections?: Record<string, string>;
      simple?: string;
      domains?: string[];
      tier?: "light" | "standard" | "heavy";
      /** TE-0648: the kernel priority — a number for the Forge packs, a
       *  pack's enum word where the pack re-declared it (Focus) */
      priority?: number | string;
      /** TE-0460: pack-owned node fields (`node_fields:`) the type carries
       *  beyond the work-order vocabulary — a schedule's next_fire,
       *  cadence, template, last_spawn_at. Keys outside the pack's
       *  node_fields map are refused; kernel-owned fields can never be
       *  written through here. */
      fields?: Record<string, unknown>;
      /** TE-0527: file the new node in this folder in the create write itself. */
      folder?: string;
    }>,
    actor: Actor,
  ): Promise<{ ids: string[]; files: string[] }> {
    return this.enqueue(() => this.createItemsInner(drafts, actor));
  }

  /** The createItems write body — mirror() runs it inside its own queue job. */
  private async createItemsInner(
    drafts: Array<{
      type: string;
      title: string;
      project?: string;
      targets?: string[];
      depends_on?: string[];
      parent?: string;
      feature?: string;
      relates?: string[];
      found_by?: string[];
      mirror_of?: string;
      summary?: string;
      acceptance?: string[];
      touches?: string[];
      checks?: Check[];
      sections?: Record<string, string>;
      simple?: string;
      domains?: string[];
      tier?: "light" | "standard" | "heavy";
      priority?: number | string;
      fields?: Record<string, unknown>;
      folder?: string;
    }>,
    actor: Actor,
  ): Promise<{ ids: string[]; files: string[] }> {
    {
      await this.assertReady();
      await this.plansRepoHealthy();
      const { ItemMeta } = await import("../../core/model/item.js");
      const { allocateId, idPrefix, parseItemRef } = await import("../../core/address/refs.js");
      const overlay = this.ws.config.mode === "overlay";
      // DE-0299/TE-0653: ids and task-file numbers another machine pushed but
      // this checkout has not pulled yet are taken too — a stale local
      // counter must not hand one out again. Every fetched remote branch of
      // the plans repo counts, not just the upstream.
      const { remotePlanRefs, remotePlanIds, remoteTaskFiles } = await import("../sync/sync.js");
      const remoteRefs = await remotePlanRefs(this.ws.plansDir);
      const remoteTaken = await remotePlanIds(this.ws.plansDir, remoteRefs);
      const remoteFiles = overlay ? await remoteTaskFiles(this.ws.plansDir, remoteRefs, this.ws.root) : [];
      const ids: string[] = [];
      const files: string[] = [];
      const writes: Array<{ rel: string; content: string }> = [];
      const taskWrites: Array<{ abs: string; content: string }> = [];
      const taken = new Map<string, number[]>(); // folder+prefix → numbers used in this batch
      const now = this.clock.iso();
      // `#N` in depends_on / parent = the N-th item of this batch (0-based),
      // so one propose call can carry a whole plan; only earlier items
      const local = (ref: string, at: number): string => {
        const m = /^#(\d+)$/.exec(ref.trim());
        if (!m) return ref;
        const n = Number(m[1]);
        if (n >= at) throw new ValidationError(`item ${at}: '${ref}' must point to an earlier item of the batch`);
        return ids[n];
      };
      for (const [at, raw] of drafts.entries()) {
        const d = {
          ...raw,
          depends_on: raw.depends_on?.map((r) => local(r, at)),
          parent: raw.parent === undefined ? undefined : local(raw.parent, at),
          feature: raw.feature === undefined ? undefined : local(raw.feature, at),
          relates: raw.relates?.map((r) => local(r, at)),
          found_by: raw.found_by?.map((r) => local(r, at)),
        };
        // TE-0703: a `#N` ref resolved above to an earlier batch item
        // counts as local; every other depends_on ref must name an item
        // this workspace already holds
        this.assertLocalDeps(d.depends_on ?? [], ids, `item ${at} '${d.title}'`);
        // GL-0331: the feature field is a plan→feature edge — only an epic
        // names one, and the named item must be a feature; a feature is a
        // flat delivery grouping, so it may not sit inside a plan.
        if (d.feature && !isContainerType(d.type)) {
          throw new ValidationError(`item ${at} '${d.title}': only a plan (epic) names a feature`);
        }
        if (d.feature) {
          const fid = parseItemRef(d.feature).id;
          const inBatch = ids.indexOf(fid);
          const ft = inBatch >= 0 ? (drafts[inBatch].type ?? DEFAULT_TYPE) : this.index.items.get(fid)?.meta.type;
          if (ft !== FEATURE_TYPE) {
            throw new ValidationError(`item ${at} '${d.title}': feature '${d.feature}' does not name a feature item`);
          }
        }
        if (d.type === FEATURE_TYPE && d.parent) {
          throw new ValidationError(`item ${at} '${d.title}': a feature may not have a parent`);
        }
        // a feature is a delivery record (DESIGN §15): Summary + Simple say
        // what the customer gets — the work-order fields belong to the plans
        // that deliver it, so propose refuses them (older files keep loading)
        if (d.type === FEATURE_TYPE) {
          const workOrder = [
            d.depends_on?.length ? DEPENDS_FIELD : "",
            d.touches?.length ? TOUCHES_FIELD : "",
            d.acceptance?.length ? "acceptance" : "",
            d.checks?.length ? "checks" : "",
          ].filter(Boolean);
          if (workOrder.length) {
            throw new ValidationError(
              `item ${at} '${d.title}': a feature is a delivery record, not a work order — it may not carry ${workOrder.join(", ")}`,
            );
          }
        }
        // TE-0460: `fields` writes pack-owned node fields only — a kernel
        // field name or an unknown one is refused, never silently stored
        for (const k of Object.keys(d.fields ?? {})) {
          if (!(k in (PACK.node_fields ?? {}))) {
            throw new ValidationError(
              `item ${at} '${d.title}': field '${k}' is not a pack-owned node field — only node_fields entries may be written at propose`,
            );
          }
        }
        const project = d.project;
        const prefix = project
          ? this.ws.config.projects[project]?.prefix
          : this.ws.config.prefix;
        if (!prefix) throw new NotFoundError(`unknown project '${project}'`);
        const id = allocateId(prefix, [...this.items().metaIds(), ...ids, ...remoteTaken]);
        let source: string | undefined;
        if (overlay) {
          const folder = this.projectFolder(project);
          const fp = filePrefix(d.type);
          const key = `${folder}\0${fp}`;
          const abs = join(this.ws.root, folder);
          // numbers still recorded by items (a deleted or not-yet-pulled file)
          // are never reused either
          const recorded = [...this.index.items.values()]
            .flatMap((i) => [i.meta.source, i.meta.simple_source])
            .filter((p): p is string => !!p && (folder === "" ? !p.includes("/") : p.startsWith(`${folder}/`)))
            .map((p) => new RegExp(`^${fp}-(\\d+)`, "i").exec(p.split("/").pop()!)?.[1])
            .filter((x): x is string => x !== undefined)
            .map(Number);
          // TE-0653: numbers used by task files on fetched remote branches —
          // same folder rule as the local walk (an empty folder scans all)
          const remoteNums = remoteFiles
            .filter((p) => folder === "" || p === folder || p.startsWith(`${folder}/`))
            .map((p) => new RegExp(`^${fp}-(\\d+)`, "i").exec(p.split("/").pop()!)?.[1])
            .filter((x): x is string => x !== undefined)
            .map(Number);
          let n = nextTaskNumber(abs, fp, [...(taken.get(key) ?? []), ...recorded, ...remoteNums]);
          let name = taskFileName(fp, n, d.title);
          // a file of the same name (another slug's number) never gets overwritten
          while (existsSync(join(abs, name)) || existsSync(join(abs, name.replace(/\.md$/, ".simple.md")))) {
            name = taskFileName(fp, ++n, d.title);
          }
          taken.set(key, [...(taken.get(key) ?? []), n]);
          source = toSourcePath(this.ws.root, join(abs, name));
          taskWrites.push({
            abs: join(abs, name),
            content: renderTaskFile({ id, ...d }),
          });
          // TE-0178: the simple version is a ## Simple section inside the
          // task file now — no X.simple.md companion for new items
          files.push(source);
        }
        const meta = ItemMeta.parse({
          id,
          type: d.type,
          title: d.title,
          // TE-0299: the type's declared initial — a source lands ready,
          // every other type keeps the status field's default (draft)
          status: initialStatusOf(PACK, d.type) as Status,
          project,
          targets: d.targets ?? [],
          depends_on: d.depends_on ?? [],
          parent: d.parent,
          feature: d.feature,
          relates: d.relates ?? [],
          ...(d.found_by?.length ? { found_by: d.found_by } : {}),
          ...(d.mirror_of ? { mirror_of: d.mirror_of } : {}),
          domains: normalizeDomains(d.domains ?? []),
          ...(d.tier ? { tier: d.tier } : {}),
          ...(actor.kind === "agent" && actor.tier ? { authored_tier: actor.tier } : {}),
          ...(d.fields ?? {}),
          // TE-0648: absent → the pack's own schema default applies (the
          // Forge int default 2, the Focus enum's declared default)
          ...(d.priority !== undefined ? { priority: d.priority } : {}),
          version: 1,
          created: now,
          updated: now,
          ...(source ? { source } : {}),
        });
        let body = "";
        if (!overlay) {
          body = `\n## Summary\n${d.summary ?? d.title}\n`;
          // TE-0422: the type's declared node sections — same template
          // layer the overlay's renderTaskBody emits after the summary
          for (const h of typeSpec(PACK, d.type)?.sections ?? []) {
            body += `\n## ${h}\n${d.sections?.[h]?.trim() ?? ""}\n`;
          }
          // a discussion's distilled layer lives in the item file here —
          // the overlay writes it to the DISC-*.md source instead
          if (d.type === DISCUSSION_TYPE) {
            for (const h of DISCUSSION_SECTIONS) body += `\n## ${h}\n${d.sections?.[h]?.trim() ?? ""}\n`;
          }
          if (d.acceptance?.length) {
            body += `\n## Acceptance\n${d.acceptance.map((a) => `- [ ] ${a}`).join("\n")}\n`;
          }
          if (d.checks?.length) body += `\n## Checks\n${renderChecks(d.checks)}`;
          if (d.simple?.trim()) body += `\n## Simple\n${d.simple.trim()}\n`;
        }
        // TE-0526: an accepted type starts filed at its folder set's root.
        // TE-0527: a folder argument files it there in the same create write —
        // one item, one commit, never a create-then-move pair.
        const packs = this.index.loadedPacks();
        const nodePack = this.index.pack ?? packs[0]?.name ?? "teamengage";
        const accepting = acceptingFolderSet(packs, nodePack, d.type);
        const folderRef = d.folder?.trim().toLowerCase() || undefined;
        let folder: string | undefined;
        if (folderRef !== undefined) {
          if (!accepting) {
            throw new ValidationError(`item ${at} '${d.title}': type '${d.type}' is accepted by no folder set`);
          }
          const target = this.index.folders.get(folderRef)?.node;
          if (!target) throw new NotFoundError(`folder ${folderRef} not found`);
          const targetSet = folderSetKey(target.pack, target.set);
          if (targetSet !== accepting.key) {
            throw new ValidationError(`folder ${folderRef} is in set '${targetSet}', not '${accepting.key}'`);
          }
          folder = target.id;
        }
        if (accepting) {
          body += `
## Moves
${renderRecordLine(MOVE_STREAM, {
            stream: MOVE_STREAM,
            at: now,
            actor,
            node: id,
            body: `move set=${accepting.key} folder=${folder ?? "root"}`,
          })}
`;
        }
        writes.push({
          rel: join("items", idPrefix(id), `${id}.md`),
          content: `${emitFrontmatter(meta)}${body}`,
        });
        ids.push(id);
      }
      const newDomains = await this.ensureDomains(normalizeDomains(drafts.flatMap((d) => d.domains ?? [])));
      if (newDomains.length) writes.push({ rel: "workspace.yaml", content: "" }); // committed below, not rewritten
      for (const w of writes) {
        if (w.rel === "workspace.yaml") continue;
        const p = join(this.ws.plansDir, w.rel);
        await writeFileAtomic(p, w.content);
        this.onFileWrite?.(p, w.content);
      }
      for (const t of taskWrites) {
        await writeFileAtomic(t.abs, t.content);
        this.onFileWrite?.(t.abs, t.content);
      }
      await this.commitPaths(
        writes.map((w) => w.rel),
        `te: propose ${ids.join(", ")} by ${actor.session}`,
      );
      // the new task files are the human's content: staged so they are never
      // orphaned (untracked), committed by the human
      await this.stageTaskFiles(taskWrites.map((t) => toSourcePath(this.ws.root, t.abs)));
      for (const w of writes) {
        if (w.rel !== "workspace.yaml") await this.index.upsertFile(join(this.ws.plansDir, w.rel));
      }
      return { ids, files };
    }
  }

  /**
   * TE-0704: the human's mirror — one draft item that stands in for an item
   * of another registered workspace (a dependency may only name a local
   * item). Idempotent on the item's `mirror_of` ref: a rerun for the same
   * source names the existing mirror and creates nothing. The mirror
   * project — `mirror_of: <src-ws>:<src-project>` in workspace.yaml, the
   * source project's name and prefix, no tasks of its own — is added on
   * first use and reused for every later item of the same source project.
   * A name or prefix already in use gets the W2/W3 suffix until free.
   */
  mirror(
    input: {
      /** the item-level `mirror_of` — `<src-ws>:<src-id>` */
      ref: string;
      /** the project-level marker — `<src-ws>:<src-project>` */
      projectRef: string;
      /** the source project's name — the wanted project name before suffixing */
      project: string;
      /** the source project's prefix — the wanted prefix before suffixing */
      prefix: string;
      /** every prefix already minted on this machine (TE-0516) */
      usedPrefixes: Set<string>;
      title: string;
      summary: string;
      domains?: string[];
      type?: string;
    },
    actor: Actor,
  ): Promise<{ id: string; project: string; created: boolean }> {
    return this.enqueue(async () => {
      await this.assertReady();
      await this.plansRepoHealthy();
      const existing = [...this.index.items.values()].find((i) => i.meta.mirror_of === input.ref);
      if (existing) {
        return { id: existing.meta.id, project: existing.meta.project ?? "", created: false };
      }
      let project = Object.entries(this.ws.config.projects).find(
        ([, p]) => (p as { mirror_of?: string }).mirror_of === input.projectRef,
      )?.[0];
      if (project === undefined) {
        let name = input.project;
        for (let n = 2; this.ws.config.projects[name] !== undefined; n++) name = `${input.project}_w${n}`;
        let prefix = input.prefix;
        for (let n = 2; input.usedPrefixes.has(prefix); n++) prefix = `${input.prefix}W${n}`;
        await this.editWorkspaceYaml((doc) => {
          doc.setIn(["projects", name], doc.createNode({ prefix, mirror_of: input.projectRef }));
        });
        // editWorkspaceYaml refreshes ignore + domains only — a new project
        // lands in the live config and the prefix map by hand
        this.ws.config.projects[name] = { prefix, mirror_of: input.projectRef };
        this.ws.prefixToProject.set(prefix, name);
        project = name;
        await this.commitPaths(["workspace.yaml"], `te: mirror project ${name} (${input.projectRef})`);
      }
      const r = await this.createItemsInner(
        [
          {
            type: input.type ?? DEFAULT_TYPE,
            title: input.title,
            project,
            mirror_of: input.ref,
            summary: input.summary,
            domains: input.domains ?? [],
          },
        ],
        actor,
      );
      return { id: r.ids[0], project, created: true };
    });
  }

  /**
   * Overlay: the folder (relative to the root) a project's task files live
   * in — `projects.<p>.path`, else the project name; workspace-level items go
   * in the root. Never outside the root.
   */
  private projectFolder(project: string | undefined): string {
    const cfg = project ? (this.ws.config.projects[project] as { path?: string } | undefined) : undefined;
    const folder = project ? (cfg?.path ?? project) : ".";
    const abs = resolve(this.ws.root, folder);
    if (abs !== this.ws.root && !abs.startsWith(this.ws.root + sep)) {
      throw new ValidationError(`project folder '${folder}' is outside the workspace root`);
    }
    return relative(this.ws.root, abs);
  }

  /**
   * Bulk import (IM-0001): create items with an explicit status and legacy_id
   * in one commit. Idempotent — items whose legacy_id already exists are
   * skipped. Human-side operation; agents can't reach it.
   */
  importItems(
    items: Array<{
      id: string;
      legacy_id: string;
      type: string;
      title: string;
      status: string;
      depends_on: string[];
      relates?: string[];
      summary: string;
      simple?: string;
      project?: string;
      /** relative path of the source file — the idempotency key */
      source?: string;
      /** overlay mode: companion `.simple.md`, relative to the workspace root */
      simple_source?: string;
    }>,
    actor: Actor,
  ): Promise<{ created: string[]; skipped: string[] }> {
    return this.enqueue(async () => {
      await this.assertReady();
      await this.plansRepoHealthy();
      const { ItemMeta, Status } = await import("../../core/model/item.js");
      // dedup by source path (imported_from / source), not legacy_id —
      // different folders can legitimately share a basename
      const overlay = this.ws.config.mode === "overlay";
      const existingSources = new Set(
        [...this.index.items.values()]
          .map((i) => (overlay ? i.meta.source : i.meta.imported_from))
          .filter((x): x is string => Boolean(x)),
      );
      const now = this.clock.iso();
      const created: string[] = [];
      const skipped: string[] = [];
      const writes: Array<{ rel: string; content: string }> = [];
      for (const d of items) {
        if (d.source && existingSources.has(d.source)) {
          skipped.push(d.id);
          continue;
        }
        const meta = ItemMeta.parse({
          id: d.id,
          type: d.type,
          title: d.title,
          status: Status.parse(d.status),
          project: d.project,
          targets: [],
          depends_on: d.depends_on,
          relates: d.relates ?? [],
          priority: 2,
          version: 1,
          created: now,
          updated: now,
          legacy_id: d.legacy_id,
          ...(overlay
            ? { source: d.source, simple_source: d.simple_source }
            : { imported_from: d.source }),
        });
        // overlay: the task file is the content — never copy it
        let body = overlay ? "" : `\n## Summary\n${d.summary}\n`;
        // TE-0422: the type's declared node sections — the same document
        // template a proposed node carries
        if (!overlay) {
          for (const h of typeSpec(PACK, d.type)?.sections ?? []) body += `\n## ${h}\n\n`;
        }
        if (d.simple && !overlay) body += `\n## Simple\n${d.simple}\n`;
        const { idPrefix } = await import("../../core/address/refs.js");
        writes.push({
          rel: join("items", idPrefix(d.id), `${d.id}.md`),
          content: `${emitFrontmatter(meta)}${body}`,
        });
        created.push(d.id);
      }
      for (const w of writes) {
        const p = join(this.ws.plansDir, w.rel);
        await writeFileAtomic(p, w.content);
        this.onFileWrite?.(p, w.content);
      }
      if (writes.length) {
        await this.commitPaths(
          writes.map((w) => w.rel),
          `te: import ${created.length} items by ${actor.session}`,
        );
        for (const w of writes) await this.index.upsertFile(join(this.ws.plansDir, w.rel));
      }
      if (overlay) {
        // tag each task file after its item exists: a half-done tagging pass
        // still resolves by the recorded `source` path. Task files are the
        // human's content — tagged, never committed by the daemon.
        const tagged: string[] = [];
        for (const d of items) {
          if (!created.includes(d.id)) continue;
          for (const rel of [d.source, d.simple_source]) {
            if (rel && (await this.tagSource(rel, d.id))) tagged.push(rel);
          }
        }
        await this.stageTaskFiles(tagged);
      }
      return { created, skipped };
    });
  }

  /**
   * Re-point live claims held by an agent's old session ids at a new session
   * (MCP reconnect / daemon restart). Without this, `requireHolder` sees the
   * dead session id and every log/ask/submit returns FORBIDDEN. Serialized
   * and committed like any other claim mutation.
   */
  rebindClaims(claims: Claim[], holder: string, model?: string): Promise<Claim[]> {
    return this.enqueue(async () => {
      await this.assertReady();
      const rebound: Claim[] = [];
      const touched: string[] = [];
      for (const c of claims) {
        if (c.holder === holder) {
          rebound.push(c);
          continue;
        }
        // TE-0206: adoption rebinds the holder only — it must not refresh
        // last_seen, or dead claims would look freshly worked and block
        // dispatch capacity
        const next: Claim = { ...c, holder };
        // TE-0346: the declared model is the adopter's — a stale one would
        // let the in-review sweep read the submitter's claim as foreign.
        // No model means the sweep assumes the claim is the submitter's.
        if (model === undefined) delete next.model;
        else next.model = model;
        const rel = join("claims", `${c.item}.yaml`);
        const abs = join(this.ws.plansDir, rel);
        const yaml = claimToYaml(next);
        await writeFileAtomic(abs, yaml);
        this.onFileWrite?.(abs, yaml);
        this.index.setClaim(next);
        rebound.push(next);
        touched.push(rel);
      }
      if (touched.length) {
        await this.commitPaths(touched, `te: rebind ${touched.length} claim(s) to ${holder}`);
      }
      return rebound;
    });
  }

  /**
   * sync:auto (DE-0299): the claim commit was written but the push after it
   * failed — mark the claim unsynced so the sync status keeps telling the
   * truth until a later push carries it.
   */
  markClaimUnsynced(item: string, claim: Claim): Promise<void> {
    return this.enqueue(async () => {
      await this.assertReady();
      const marked = { ...claim, unsynced: true };
      const rel = join("claims", `${item}.yaml`);
      const abs = join(this.ws.plansDir, rel);
      const yaml = claimToYaml(marked);
      await writeFileAtomic(abs, yaml);
      this.onFileWrite?.(abs, yaml);
      this.index.setClaim(marked);
      await this.commitPaths([rel], `te: ${item} claim marked unsynced — auto push failed`);
    });
  }

  /**
   * TE-0346 (D-0156): delete a claim file outside the transition graph —
   * the auto-release sweep's only use is a dead non-submitter claim on an
   * in-review item, which no pack row covers (release runs from
   * in_progress|waiting, drop_orphan_claim from terminal). The item's
   * working paths are the caller's call — this only removes the lock.
   */
  dropClaim(item: string, message: string): Promise<void> {
    return this.enqueue(async () => {
      await this.assertReady();
      const rel = join("claims", `${item}.yaml`);
      const abs = join(this.ws.plansDir, rel);
      if (existsSync(abs)) {
        const { unlink } = await import("node:fs/promises");
        await unlink(abs);
        this.onFileWrite?.(abs, null);
      }
      this.index.setClaim(null, item);
      await this.commitPaths([], message, [rel]);
    });
  }

  /**
   * sync:auto (DE-0299) repair: the remote won the race for these ids — the
   * push after propose was refused and the ids exist on the upstream
   * already. Fold the unpushed te-commits back to the merge base (never a
   * human's commit), fast-forward to the remote tip, then re-apply the work
   * with fresh ids in one commit: item files renamed, `te:` lines and
   * in-batch references rewritten, the colliding files gone — so the result
   * is a plain child of the remote tip and the push goes out.
   * Throws ConflictError when the branch holds unpushed commits that are
   * not ours, or the fast-forward is refused: that is reported, never
   * resolved by merging on the daemon's own.
   */
  repairIdCollision(renames: ReadonlyMap<string, string>): Promise<void> {
    return this.enqueue(async () => {
      await this.assertReady();
      if (!renames.size) return;
      const { idPrefix, parseItemRef } = await import("../../core/address/refs.js");
      const { unlink } = await import("node:fs/promises");
      const plansDir = this.ws.plansDir;
      const bare = (r: string): string => {
        try {
          return parseItemRef(r).id;
        } catch {
          return r;
        }
      };
      const rewrite = (text: string): string => {
        let out = text;
        for (const [oldId, newId] of renames) {
          out = out.replace(new RegExp(`\\b${oldId}\\b`, "g"), newId);
        }
        return out;
      };
      const origHead = (await git(plansDir, ["rev-parse", "HEAD"])).trim();
      const remoteRef = (
        await git(plansDir, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]).catch(
          () => "",
        )
      ).trim();
      if (!remoteRef) throw new ConflictError("no upstream to repair against");
      const base = (await git(plansDir, ["merge-base", "HEAD", remoteRef])).trim();
      // only our own unpushed commits may be folded — a human's commit stays
      // the human's to rebase, never the daemon's to rewrite
      const subjects = (await git(plansDir, ["log", "--format=%s", `${base}..HEAD`]))
        .split("\n")
        .filter(Boolean);
      if (subjects.some((s) => !s.startsWith("te:"))) {
        throw new ConflictError(
          "plans repo diverged with unpushed commits not made by te — resolve it in a terminal",
        );
      }
      // remember the colliding items before the fold — after the fast-forward
      // the index names the remote's item for the same id, so path, text and
      // overlay source must come from our copy here
      const saved = new Map<string, { path: string; text: string; sources: string[] }>();
      for (const oldId of renames.keys()) {
        const it = this.index.items.get(oldId);
        if (!it) continue;
        const abs = join(plansDir, it.path);
        saved.set(oldId, {
          path: it.path,
          text: await readFile(abs, "utf8"),
          sources: [it.meta.source, it.meta.simple_source].filter((s): s is string => !!s),
        });
      }
      // fold the unpushed te-commits into the worktree: HEAD back to the
      // merge base, then unstage the plans paths — the human's staged files
      // outside the plans dir keep their staging either way
      await git(plansDir, ["reset", "-q", "--soft", base]);
      await git(plansDir, ["reset", "-q", "HEAD", "--", "."]);
      // drop the colliding item files so the remote's same-named files land
      for (const { path } of saved.values()) {
        const abs = join(plansDir, path);
        try {
          await unlink(abs);
          this.onFileWrite?.(abs, null);
        } catch {
          /* already gone */
        }
      }
      // fast-forward to the remote tip — refused when a local file stands in
      // the way of a remote one: put everything back and report
      try {
        await git(plansDir, ["merge", "--ff-only", remoteRef], { timeoutMs: 60_000 });
      } catch {
        await git(plansDir, ["reset", "-q", "--soft", origHead]).catch(() => {});
        await git(plansDir, ["reset", "-q", "HEAD", "--", "."]).catch(() => {});
        for (const { path, text } of saved.values()) {
          const abs = join(plansDir, path);
          await writeFileAtomic(abs, text).catch(() => {});
          this.onFileWrite?.(abs, text);
        }
        throw new ConflictError(
          "plans repo diverged — resolve it in a terminal; te never merges the plans repo",
        );
      }
      await this.reindex();
      // files of other items that reference a renamed id (depends_on lines
      // in the batch's own task files, the matching frontmatter elsewhere).
      // The colliding ids now name the remote's items — they are skipped,
      // their files and sources belong to the remote's ids.
      const relatedItems = new Set<string>();
      const relatedSources = new Set<string>();
      for (const it of this.index.items.values()) {
        const m = it.meta;
        if (renames.has(m.id)) continue;
        const refs = [...m.depends_on, ...m.relates, ...(m.found_by ?? []), m.parent, m.feature].filter(
          (r): r is string => !!r,
        );
        if (!refs.some((r) => renames.has(bare(r)))) continue;
        relatedItems.add(it.path);
        for (const s of [m.source, m.simple_source]) if (s) relatedSources.add(s);
      }
      for (const rel of relatedItems) {
        const abs = join(plansDir, rel);
        if (!existsSync(abs)) continue;
        const text = rewrite(await readFile(abs, "utf8"));
        await writeFileAtomic(abs, text);
        this.onFileWrite?.(abs, text);
      }
      const stagedSources: string[] = [];
      for (const [oldId, newId] of renames) {
        const keep = saved.get(oldId);
        if (!keep) continue;
        const rel = join("items", idPrefix(newId), `${newId}.md`);
        const abs = join(plansDir, rel);
        const text = rewrite(keep.text);
        await writeFileAtomic(abs, text);
        this.onFileWrite?.(abs, text);
        // the overlay task file: its `te:` frontmatter line carries the id —
        // rewrite it like the other sources, staged not committed (it is the
        // human's content, as at propose time)
        for (const s of keep.sources) relatedSources.add(s);
      }
      for (const src of relatedSources) {
        const abs = join(this.ws.root, src);
        if (!existsSync(abs)) continue;
        const text = rewrite(await readFile(abs, "utf8"));
        await writeFileAtomic(abs, text);
        this.onFileWrite?.(abs, text);
        stagedSources.push(src);
      }
      // one commit for the whole repaired state: the folded work (still in
      // the worktree) plus the renamed items — everything under the plans
      // dir is daemon-owned, so `add -A`/`commit -- .` cannot sweep the
      // human's files (task files live outside and stay staged only)
      await git(plansDir, ["add", "-A", "--", "."]);
      await git(plansDir, [
        "commit",
        "-q",
        "-m",
        `te: renumber ${[...renames].map(([o, n]) => `${o}→${n}`).join(", ")} — the remote claimed the id first`,
        "--",
        ".",
      ]);
      this.onCommit?.();
      if (stagedSources.length) await this.stageTaskFiles(stagedSources);
      await this.reindex();
    });
  }

  /**
   * Daemon-internal annotation: append lines to a section and/or patch
   * frontmatter, bump version, commit. Used for merge records and sync notes —
   * not a state transition.
   */
  annotate(
    id: string,
    opts: {
      heading: string;
      lines: string[];
      /** a plain patch, or a function evaluated inside the write queue on
       *  the item's fresh meta — for list fields two writers can race on */
      metaPatch?:
        | Record<string, unknown>
        | ((current: Record<string, unknown>) => Record<string, unknown>);
      log?: string[];
      /** the writing actor for the record's provenance — defaults to the daemon */
      actor?: Actor;
      basis?: RecordCtx["basis"];
    },
  ): Promise<ItemMeta> {
    return this.enqueue(async () => {
      await this.assertReady();
      // TE-0819: callers may hand an uppercased id — document nodes keep
      // their own case, so resolve like the index's other reads do and
      // keep the stored id for the record and the commit
      const it = this.index.getInsensitive(id);
      if (!it) throw new NotFoundError(`item ${id} not found`);
      const storedId = it.meta.id;
      const absPath = join(this.ws.plansDir, it.path);
      const isDoc = this.isDocNode(it);
      const doc = isDoc
        ? parseDocFile(await readFile(absPath, "utf8"), absPath)
        : parseItemFile(await readFile(absPath, "utf8"), absPath);
      const patch =
        typeof opts.metaPatch === "function"
          ? opts.metaPatch({ ...(doc.meta as Record<string, unknown>) })
          : opts.metaPatch;
      const meta = {
        ...doc.meta,
        ...(patch ?? {}),
        ...(isDoc
          ? {}
          : { version: (doc.meta as ItemMeta).version + 1, updated: this.clock.iso() }),
      } as ItemMeta;
      const a = opts.actor;
      await this.writeItemDoc(
        absPath,
        doc.raw.text,
        meta,
        opts.log ?? [],
        [{ heading: opts.heading, text: opts.lines.join("\n") + "\n" }],
        {
          node: storedId,
          at: meta.updated,
          actor: { session: a?.session ?? "daemon", machine: a?.machine ?? this.machine },
          ...(opts.basis ? { basis: opts.basis } : {}),
        },
      );
      await this.commitPaths([it.path], `te: ${storedId} annotated`);
      await this.index.upsertFile(absPath);
      return meta;
    });
  }

  /**
   * GL-0358: record one `te verify` result — merge it into
   * `verify/<ID>.yaml` (latest result per check name wins), append the
   * `verified:` line to ## Evidence, append a `verify` event with the
   * poster as actor, and commit all three files in one commit.
   */
  recordVerify(id: string, result: VerifyResult, evidenceLine: string, actor: Actor): Promise<ItemMeta> {
    return this.enqueue(async () => {
      await this.assertReady();
      const it = this.index.get(id);
      if (!it) throw new NotFoundError(`item ${id} not found`);
      const verifyRel = join("verify", `${id}.yaml`);
      const verifyAbs = join(this.ws.plansDir, verifyRel);
      const YAML = (await import("yaml")).default;
      let file: VerifyFile = { item: id, results: [] };
      if (existsSync(verifyAbs)) {
        try {
          file = VerifyFile.parse(YAML.parse(await readFile(verifyAbs, "utf8")));
        } catch {
          file = { item: id, results: [] };
        }
      }
      // a result replaces only the same actor's result for the same check —
      // a reviewer's `te verify` is stored beside the submitter's
      const rest = file.results.filter((r) => !(r.check === result.check && r.actor === result.actor));
      file = { item: id, results: [...rest, result] };
      await mkdir(join(this.ws.plansDir, "verify"), { recursive: true });
      await writeFileAtomic(verifyAbs, YAML.stringify(file));

      const absPath = join(this.ws.plansDir, it.path);
      const doc = parseItemFile(await readFile(absPath, "utf8"), absPath);
      const meta = {
        ...doc.meta,
        version: doc.meta.version + 1,
        updated: this.clock.iso(),
      } as ItemMeta;
      await this.writeItemDoc(
        absPath,
        doc.raw.text,
        meta,
        [],
        [{ heading: "Evidence", text: evidenceLine + "\n" }],
        {
          node: id,
          at: result.at,
          actor: { session: actor.session, machine: actor.machine },
          basis: { kind: "record", ref: `verify:${id}` },
        },
      );

      const ev = await this.events.append({
        ts: this.clock.iso(),
        actor: actor.session,
        session: actor.kind === "agent" ? actor.session : undefined,
        item: id,
        action: "verify",
        data: {
          check: result.check,
          passed: result.passed,
          exit_code: result.exit_code,
          commit: result.commit,
        },
      });
      this.queueEvent(ev, meta);

      await this.commitPaths(
        [it.path, verifyRel, join("events", this.machine, eventFileName(ev.ts))],
        `te: ${id} verify ${result.check} by ${actor.session}`,
      );
      await this.index.upsertFile(absPath);
      return meta;
    });
  }

  /**
   * Overlay mode: record that an item's task file moved (found by its `te:`
   * tag). Version bumped and logged like any write; never a state change.
   */
  setSources(moves: Array<{ id: string; source?: string; simple_source?: string }>): Promise<string[]> {
    return this.enqueue(async () => {
      await this.assertReady();
      const done: string[] = [];
      const touched: string[] = [];
      const now = this.clock.iso();
      for (const m of moves) {
        const it = this.index.get(m.id);
        if (!it) continue;
        const absPath = join(this.ws.plansDir, it.path);
        const doc = parseItemFile(await readFile(absPath, "utf8"), absPath);
        const patch: Partial<ItemMeta> = {};
        if (m.source !== undefined && m.source !== doc.meta.source) patch.source = m.source;
        if (m.simple_source !== undefined && m.simple_source !== doc.meta.simple_source) {
          patch.simple_source = m.simple_source;
        }
        if (!Object.keys(patch).length) continue;
        const meta = {
          ...doc.meta,
          ...patch,
          version: doc.meta.version + 1,
          updated: now,
        } as ItemMeta;
        const lines = Object.entries(patch).map(([k, v]) => `- ${now} human moved ${k} → ${v as string}`);
        await this.writeItemDoc(absPath, doc.raw.text, meta, lines, [], {
          node: m.id,
          at: now,
          actor: { session: "human", machine: this.machine },
        });
        await this.index.upsertFile(absPath);
        done.push(m.id);
        touched.push(it.path);
      }
      if (touched.length) await this.commitPaths(touched, `te: ${done.join(", ")} task file moved`);
      return done;
    });
  }

  /**
   * Delete an item from tracking (human only — callers check). Removes the
   * item file; in overlay mode the task file(s) stay as plain Markdown: the
   * `te:` line is removed and the path goes into `ignore:` so it isn't
   * reported as untracked. Refused while claimed or while another item
   * depends on it or names it as parent. The event log keeps the record.
   */
  deleteItem(id: string, actor: Actor, reason?: string): Promise<{ untagged: string[]; ignored: string[] }> {
    return this.enqueue(async () => {
      await this.assertReady();
      await this.plansRepoHealthy();
      const it = this.index.get(id);
      if (!it) throw new NotFoundError(`item ${id} not found`);
      if (this.index.claims.has(id)) {
        throw new ConflictError(`${id} is claimed by ${this.index.claims.get(id)!.holder} — release it first`);
      }
      const { parseItemRef } = await import("../../core/address/refs.js");
      const refsIt = (r: string) => {
        try {
          const p = parseItemRef(r);
          return !p.workspace && p.id === id;
        } catch {
          return false;
        }
      };
      const users = [...this.index.items.values()]
        .filter((o) => o.meta.id !== id && (o.meta.depends_on.some(refsIt) || (o.meta.parent && refsIt(o.meta.parent))))
        .map((o) => o.meta.id);
      if (users.length) {
        throw new ConflictError(`${id} is still used by ${users.join(", ")} (depends_on/parent) — change those first`);
      }

      const untagged: string[] = [];
      const ignored: string[] = [];
      if (this.ws.config.mode === "overlay") {
        for (const rel of [it.meta.source, it.meta.simple_source]) {
          if (!rel) continue;
          const abs = join(this.ws.root, rel);
          if (existsSync(abs)) {
            const text = await readFile(abs, "utf8");
            const out = withoutTeTag(text, id);
            if (out !== text) {
              await writeFileAtomic(abs, out);
              this.onFileWrite?.(abs, out);
              untagged.push(rel);
            }
          }
          if (!this.ws.config.ignore.includes(rel)) ignored.push(rel);
        }
        if (ignored.length) await this.addIgnores(ignored);
      }

      const absItem = join(this.ws.plansDir, it.path);
      const { unlink } = await import("node:fs/promises");
      await unlink(absItem);
      this.onFileWrite?.(absItem, null);
      this.index.removeFile(absItem);

      const full = await this.events.append({
        ts: this.clock.iso(),
        actor: actor.session,
        item: id,
        action: "delete",
        from: it.meta.status,
        note: [it.meta.title, reason].filter(Boolean).join(" — "),
      });
      this.queueEvent(full);
      await this.commitPaths(
        [join("events", this.machine, eventFileName(full.ts)), ...(ignored.length ? ["workspace.yaml"] : [])],
        `te: ${id} deleted by ${actor.session}`,
        [it.path],
      );
      await this.stageTaskFiles(untagged);
      return { untagged, ignored };
    });
  }

  /**
   * Edit workspace.yaml in place (comments and formatting kept) and refresh
   * the in-memory config from the result.
   */
  private async editWorkspaceYaml(edit: (doc: YamlDocument) => void): Promise<void> {
    const YAML = (await import("yaml")).default;
    const { WorkspaceConfig } = await import("../../core/model/workspace.js");
    const abs = join(this.ws.plansDir, "workspace.yaml");
    const doc = YAML.parseDocument(await readFile(abs, "utf8"));
    // an empty `domains:` is null — give it a map before anything writes into it
    if (doc.has("domains") && !YAML.isMap(doc.get("domains", true))) doc.set("domains", doc.createNode({}));
    edit(doc);
    const out = doc.toString();
    await writeFileAtomic(abs, out);
    this.onFileWrite?.(abs, out);
    const fresh = WorkspaceConfig.parse(YAML.parse(out) ?? {});
    this.ws.config.ignore.splice(0, this.ws.config.ignore.length, ...fresh.ignore);
    this.ws.config.domains = fresh.domains;
  }

  /** Append paths to workspace.yaml `ignore:`. */
  private async addIgnores(paths: string[]): Promise<void> {
    await this.editWorkspaceYaml((doc) => {
      const cur = ((doc.toJS() as { ignore?: string[] } | null)?.ignore ?? []).filter(Boolean);
      const next = [...cur, ...paths.filter((p) => !cur.includes(p))];
      doc.set("ignore", next);
      const seq = doc.get("ignore", true) as { flow?: boolean } | undefined;
      if (seq && next.length <= 3) seq.flow = true;
    });
  }

  /** The domain vocabulary as on disk now (a hand edit of workspace.yaml counts). */
  async currentDomains(): Promise<Record<string, DomainDef>> {
    const YAML = (await import("yaml")).default;
    const { WorkspaceConfig } = await import("../../core/model/workspace.js");
    const raw = YAML.parse(await readFile(join(this.ws.plansDir, "workspace.yaml"), "utf8")) ?? {};
    return WorkspaceConfig.parse(raw).domains;
  }

  /** Add domains that aren't in workspace.yaml yet (auto-add on use). */
  private async ensureDomains(names: string[]): Promise<string[]> {
    const known = await this.currentDomains();
    const missing = names.filter((n) => !(n in known));
    if (missing.length) {
      await this.editWorkspaceYaml((doc) => {
        for (const n of missing) doc.setIn(["domains", n], doc.createNode({}));
      });
    }
    return missing;
  }

  /** Rewrite one item's meta (version bump + History lines), re-index. */
  private async rewriteItem(id: string, patch: (meta: ItemMeta) => ItemMeta | null, lines: string[]): Promise<boolean> {
    const it = this.index.get(id);
    if (!it) return false;
    const abs = join(this.ws.plansDir, it.path);
    const doc = parseItemFile(await readFile(abs, "utf8"), abs);
    const next = patch({ ...doc.meta });
    if (!next) return false;
    const meta = { ...next, version: doc.meta.version + 1, updated: this.clock.iso() } as ItemMeta;
    await this.writeItemDoc(abs, doc.raw.text, meta, lines);
    await this.index.upsertFile(abs);
    return true;
  }

  /**
   * TE-0460: write pack-owned node fields on an existing item — the spawn
   * witness (last_spawn_at) and the paused-schedule date normalization
   * land here. Same discipline as the other setters: version bump, a
   * History line, one commit. Keys must be pack node_fields entries.
   */
  writeNodeFields(id: string, fields: Record<string, unknown>, actor: Actor, what: string): Promise<ItemMeta> {
    return this.enqueue(async () => {
      await this.assertReady();
      await this.plansRepoHealthy();
      const it = this.index.get(id);
      if (!it) throw new NotFoundError(`item ${id} not found`);
      for (const k of Object.keys(fields)) {
        if (!(k in (PACK.node_fields ?? {}))) {
          throw new ValidationError(`field '${k}' is not a pack-owned node field`);
        }
      }
      const now = this.clock.iso();
      const who = actor.kind === "human" ? "human" : actor.session;
      await this.rewriteItem(
        id,
        (m) => {
          const next = { ...m, ...fields } as ItemMeta;
          return next;
        },
        [`- ${now} ${who} ${what}`],
      );
      await this.commitPaths([it.path], `te: ${id} ${what}`);
      return this.index.get(id)!.meta;
    });
  }

  /** Set when an item's dependents may start (undefined = workspace default). */
  setUnblocksOn(id: string, on: UnblocksOn | undefined, actor: Actor): Promise<{ unblocks_on?: string }> {
    return this.enqueue(async () => {
      await this.assertReady();
      await this.plansRepoHealthy();
      const it = this.index.get(id);
      if (!it) throw new NotFoundError(`item ${id} not found`);
      if (it.meta.unblocks_on === on) return { unblocks_on: on };
      const now = this.clock.iso();
      const who = actor.kind === "human" ? "human" : actor.session;
      const what =
        on === UNBLOCK_DONE ? "key task: dependents wait for acceptance"
        : on === UNBLOCK_EARLY ? "dependents may start once it is in review"
        : "dependents follow the workspace default";
      await this.rewriteItem(
        id,
        (m) => {
          const next = { ...m } as ItemMeta;
          if (on) next.unblocks_on = on;
          else delete next.unblocks_on;
          return next;
        },
        [`- ${now} ${who} ${what}`],
      );
      // dependents' blocked flags depend on this item
      this.index.setReviewUnblocks(this.index.reviewUnblocks);
      await this.commitPaths([it.path], `te: ${id} unblocks_on ${on ?? "default"}`);
      return { unblocks_on: on };
    });
  }

  /** Set or clear an item's parent (plan membership). Reference validation lives in ops. */
  setParent(id: string, parent: string | undefined, actor: Actor): Promise<{ parent?: string }> {
    return this.enqueue(async () => {
      await this.assertReady();
      await this.plansRepoHealthy();
      const it = this.index.get(id);
      if (!it) throw new NotFoundError(`item ${id} not found`);
      if (it.meta.parent === parent) return { parent };
      const now = this.clock.iso();
      const who = actor.kind === "human" ? "human" : actor.session;
      const what = parent
        ? `parent: ${parent}${it.meta.parent ? ` (was ${it.meta.parent})` : ""}`
        : `parent cleared (was ${it.meta.parent})`;
      await this.rewriteItem(
        id,
        (m) => {
          const next = { ...m } as ItemMeta;
          if (parent) next.parent = parent;
          else delete next.parent;
          return next;
        },
        [`- ${now} ${who} ${what}`],
      );
      if (this.ws.config.mode === "overlay" && it.meta.source) {
        const found = await resolveSource(this.ws.root, id, it.meta.source);
        if (found) {
          const out = setParentLine(found.text, parent);
          if (out !== found.text) {
            const abs = join(this.ws.root, found.path);
            await writeFileAtomic(abs, out);
            this.onFileWrite?.(abs, out);
            await this.stageTaskFiles([found.path]);
          }
        }
      }
      await this.commitPaths([it.path], `te: ${id} ${what}`);
      return { parent };
    });
  }

  /**
   * Set or clear an epic's feature (the plan→feature edge). Type validation
   * — only an epic names a feature, and only a feature may be named — lives
   * in ops, the same checks createItems runs at propose time (GL-0331).
   * Overlay mode rewrites the task file's `**Feature:**` line.
   */
  setFeature(id: string, feature: string | undefined, actor: Actor): Promise<{ feature?: string }> {
    return this.enqueue(async () => {
      await this.assertReady();
      await this.plansRepoHealthy();
      const it = this.index.get(id);
      if (!it) throw new NotFoundError(`item ${id} not found`);
      if (it.meta.feature === feature) return { feature };
      const now = this.clock.iso();
      const who = actor.kind === "human" ? "human" : actor.session;
      const what = feature
        ? `feature: ${feature}${it.meta.feature ? ` (was ${it.meta.feature})` : ""}`
        : `feature cleared (was ${it.meta.feature})`;
      await this.rewriteItem(
        id,
        (m) => {
          const next = { ...m } as ItemMeta;
          if (feature) next.feature = feature;
          else delete next.feature;
          return next;
        },
        [`- ${now} ${who} ${what}`],
      );
      if (this.ws.config.mode === "overlay" && it.meta.source) {
        const found = await resolveSource(this.ws.root, id, it.meta.source);
        if (found) {
          const out = setFeatureLine(found.text, feature);
          if (out !== found.text) {
            const abs = join(this.ws.root, found.path);
            await writeFileAtomic(abs, out);
            this.onFileWrite?.(abs, out);
            await this.stageTaskFiles([found.path]);
          }
        }
      }
      await this.commitPaths([it.path], `te: ${id} ${what}`);
      return { feature };
    });
  }

  /** Set an item's domains (normalized; unknown names are added to the vocabulary). */
  setDomains(id: string, domains: string[], actor: Actor): Promise<{ domains: string[]; added: string[] }> {
    return this.enqueue(async () => {
      await this.assertReady();
      await this.plansRepoHealthy();
      const it = this.index.get(id);
      if (!it) throw new NotFoundError(`item ${id} not found`);
      const next = normalizeDomains(domains);
      const before = it.meta.domains;
      const plus = next.filter((d) => !before.includes(d));
      const minus = before.filter((d) => !next.includes(d));
      if (!plus.length && !minus.length) return { domains: next, added: [] };
      const added = await this.ensureDomains(next);
      const now = this.clock.iso();
      const who = actor.kind === "human" ? "human" : actor.session;
      const change = [...plus.map((d) => `+${d}`), ...minus.map((d) => `−${d}`)].join(" ");
      await this.rewriteItem(id, (m) => ({ ...m, domains: next }), [`- ${now} ${who} domains: ${change}`]);
      await this.commitPaths([it.path, ...(added.length ? ["workspace.yaml"] : [])], `te: ${id} domains ${change}`);
      return { domains: next, added };
    });
  }

  /** Create or update a domain's description / colour / keywords. */
  defineDomain(name: string, patch: DomainDef): Promise<{ name: string }> {
    return this.enqueue(async () => {
      await this.assertReady();
      const n = normalizeDomain(name);
      if (!n) throw new ValidationError(`bad domain name '${name}'`);
      await this.editWorkspaceYaml((doc) => {
        if (!doc.hasIn(["domains", n])) doc.setIn(["domains", n], doc.createNode({}));
        for (const [k, v] of Object.entries(patch)) {
          if (v === undefined) continue;
          if (v === false || v === "" || (Array.isArray(v) && !v.length)) doc.deleteIn(["domains", n, k]);
          else doc.setIn(["domains", n, k], doc.createNode(v));
        }
      });
      await this.commitPaths(["workspace.yaml"], `te: domain ${n} defined`);
      return { name: n };
    });
  }

  /**
   * Rename a domain; when `to` already exists this is a merge (its
   * definition wins, keywords are unioned). Every item is rewritten.
   */
  renameDomain(from: string, to: string, actor: Actor): Promise<{ items: string[]; merged: boolean }> {
    return this.enqueue(async () => {
      await this.assertReady();
      await this.plansRepoHealthy();
      const a = normalizeDomain(from);
      const b = normalizeDomain(to);
      if (!a || !b) throw new ValidationError("rename needs two domain names");
      if (a === b) return { items: [], merged: false };
      const known = await this.currentDomains();
      const users = [...this.index.items.values()].filter((i) => i.meta.domains.includes(a));
      if (!(a in known) && !users.length) throw new NotFoundError(`domain '${a}' not found`);
      const merged = b in known;
      const now = this.clock.iso();
      const who = actor.kind === "human" ? "human" : actor.session;
      const touched: string[] = [];
      for (const it of users) {
        await this.rewriteItem(
          it.meta.id,
          (m) => ({ ...m, domains: normalizeDomains(m.domains.map((d) => (d === a ? b : d))) }),
          [`- ${now} ${who} domain ${a} ${merged ? "merged into" : "renamed to"} ${b}`],
        );
        touched.push(it.path);
      }
      await this.editWorkspaceYaml((doc) => {
        const defA = (known[a] ?? {}) as DomainDef;
        if (merged) {
          const kw = normalizeKeywords([...(known[b]?.keywords ?? []), ...(defA.keywords ?? []), a]);
          doc.setIn(["domains", b, "keywords"], doc.createNode(kw));
          // TE-0761: a merge keeps cross_cutting when either side had it
          if (known[b]?.cross_cutting || defA.cross_cutting) doc.setIn(["domains", b, "cross_cutting"], doc.createNode(true));
          else doc.deleteIn(["domains", b, "cross_cutting"]);
        } else {
          doc.setIn(["domains", b], doc.createNode({ ...defA, keywords: normalizeKeywords([...(defA.keywords ?? []), a]) }));
        }
        doc.deleteIn(["domains", a]);
      });
      await this.commitPaths([...touched, "workspace.yaml"], `te: domain ${a} → ${b}`);
      return { items: users.map((i) => i.meta.id), merged };
    });
  }

  /** Remove a domain from every item and from the vocabulary. */
  deleteDomain(name: string, actor: Actor): Promise<{ items: string[] }> {
    return this.enqueue(async () => {
      await this.assertReady();
      await this.plansRepoHealthy();
      const n = normalizeDomain(name);
      const now = this.clock.iso();
      const who = actor.kind === "human" ? "human" : actor.session;
      const users = [...this.index.items.values()].filter((i) => i.meta.domains.includes(n));
      for (const it of users) {
        await this.rewriteItem(it.meta.id, (m) => ({ ...m, domains: m.domains.filter((d) => d !== n) }), [
          `- ${now} ${who} domain ${n} removed (domain deleted)`,
        ]);
      }
      await this.editWorkspaceYaml((doc) => {
        doc.deleteIn(["domains", n]);
      });
      await this.commitPaths([...users.map((i) => i.path), "workspace.yaml"], `te: domain ${n} deleted`);
      return { items: users.map((i) => i.meta.id) };
    });
  }

  /**
   * Write an item's plain-English version. Overlay: `<source>.simple.md`
   * (or the recorded simple_source) from the template, tagged and linked —
   * created or replaced as a whole, since it is derived from the task.
   * Standard mode: the `## Simple` section. Not a state change; any status.
   */
  setSimple(id: string, text: string, actor: Actor): Promise<{ path: string }> {
    return this.enqueue(async () => {
      await this.assertReady();
      await this.plansRepoHealthy();
      const it = this.index.get(id);
      if (!it) throw new NotFoundError(`item ${id} not found`);
      if (!text.trim()) throw new ValidationError("simple text is empty");
      const absItem = join(this.ws.plansDir, it.path);
      const doc = parseItemFile(await readFile(absItem, "utf8"), absItem);
      const now = this.clock.iso();
      const meta = { ...doc.meta, version: doc.meta.version + 1, updated: now } as ItemMeta;
      let path = it.path;
      const sectionWrites: Array<{ heading: string; text: string }> = [];
      if (this.ws.config.mode === "overlay" && doc.meta.source) {
        if (doc.meta.simple_source) {
          // an existing companion stays the source of truth (TE-0178)
          const rel = doc.meta.simple_source;
          const abs = join(this.ws.root, rel);
          const out = renderSimpleFile(id, doc.meta.title, text);
          await writeFileAtomic(abs, out);
          this.onFileWrite?.(abs, out);
          path = rel;
        } else {
          // TE-0178: the simple version is a ## Simple section in the task file
          const found = await resolveSource(this.ws.root, id, doc.meta.source);
          if (!found) throw new NotFoundError(`${id}: task file ${doc.meta.source} not found`);
          const abs = join(this.ws.root, found.path);
          const out = replaceSection(found.text, "Simple", text.trim());
          await writeFileAtomic(abs, out);
          this.onFileWrite?.(abs, out);
          path = found.path;
        }
      } else {
        // standard mode: replace the Simple section wholesale
        doc.sections = doc.sections.filter((s) => s.heading.toLowerCase() !== "simple");
        sectionWrites.push({ heading: "Simple", text: text.trim() + "\n" });
      }
      await this.writeItemDoc(absItem, doc.raw.text, meta, [`- ${now} ${actor.session} wrote the simple version`], sectionWrites);
      await this.commitPaths([it.path], `te: ${id} simple by ${actor.session}`);
      if (path !== it.path) await this.stageTaskFiles([path]);
      await this.index.upsertFile(absItem);
      return { path };
    });
  }

  /**
   * Add a note (multi-line markdown) to the item: overlay → appended to the
   * task file's `## Notes` (found by its te: tag if it moved); standard → the
   * item's `## Notes` section. A short History line records who added it.
   */
  addNote(id: string, text: string, actor: Actor): Promise<{ path: string }> {
    return this.enqueue(async () => {
      await this.assertReady();
      await this.plansRepoHealthy();
      const it = this.index.get(id);
      if (!it) throw new NotFoundError(`item ${id} not found`);
      const note = text.replace(/\r\n/g, "\n").trim();
      if (!note) throw new ValidationError("note is empty");
      const now = this.clock.iso();
      const who = actor.kind === "human" ? "human" : actor.session;
      const block = `**${now.slice(0, 16).replace("T", " ")} · ${who}**\n\n${note}\n`;
      const absItem = join(this.ws.plansDir, it.path);
      const doc = parseItemFile(await readFile(absItem, "utf8"), absItem);
      const meta = { ...doc.meta, version: doc.meta.version + 1, updated: now } as ItemMeta;
      let path = it.path;
      const sectionWrites: Array<{ heading: string; text: string }> = [];
      if (this.ws.config.mode === "overlay" && doc.meta.source) {
        const found = await resolveSource(this.ws.root, id, doc.meta.source);
        if (!found) throw new NotFoundError(`${id}: task file ${doc.meta.source} not found`);
        const abs = join(this.ws.root, found.path);
        const out = appendNote(found.text, block);
        await writeFileAtomic(abs, out);
        this.onFileWrite?.(abs, out);
        path = found.path;
      } else {
        sectionWrites.push({ heading: "Notes", text: `\n${block}` });
      }
      const first = note.split("\n")[0];
      const summary = first.length > 80 ? `${first.slice(0, 80)}…` : first;
      await this.writeItemDoc(absItem, doc.raw.text, meta, [`- ${now} ${who} added a note: ${summary}`], sectionWrites);
      await this.commitPaths([it.path], `te: ${id} note by ${who}`);
      if (path !== it.path) await this.stageTaskFiles([path]);
      await this.index.upsertFile(absItem);
      return { path };
    });
  }

  /**
   * Record one option the agent weighed on the item (TE-0403): overlay →
   * appended to the task file's managed `## Thoughts` (found by its te:
   * tag if it moved); standard → the item's `## Thoughts` section. The
   * line is a record — `- <at> <actor> <verdict>: <option> — <reason>`
   * with the te:rec trailer. A short History line records who thought.
   * No claim and no state change.
   */
  addThought(
    id: string,
    t: { option: string; verdict: "rejected" | "chosen"; reason: string },
    actor: Actor,
  ): Promise<{ path: string }> {
    return this.enqueue(async () => {
      await this.assertReady();
      await this.plansRepoHealthy();
      const it = this.index.get(id);
      if (!it) throw new NotFoundError(`item ${id} not found`);
      const stream = streamSpec("thought", this.index.packOf(it));
      if (!stream || stream.storage?.kind !== "section") {
        throw new ValidationError("think: the pack declares no thought section stream");
      }
      const heading = stream.storage.section!;
      const now = this.clock.iso();
      const who = actor.kind === "human" ? "human" : actor.session;
      const body = `${t.verdict}: ${t.option} — ${t.reason}`;
      const absItem = join(this.ws.plansDir, it.path);
      const doc = parseItemFile(await readFile(absItem, "utf8"), absItem);
      const meta = { ...doc.meta, version: doc.meta.version + 1, updated: now } as ItemMeta;
      let path = it.path;
      const sectionWrites: Array<{ heading: string; text: string }> = [];
      if (this.ws.config.mode === "overlay" && doc.meta.source) {
        const found = await resolveSource(this.ws.root, id, doc.meta.source);
        if (!found) throw new NotFoundError(`${id}: task file ${doc.meta.source} not found`);
        const abs = join(this.ws.root, found.path);
        const line = renderRecordLine(stream.id, {
          stream: stream.id,
          node: id,
          at: now,
          actor: { session: who, machine: actor.machine },
          basis: { kind: "item", ref: id },
          body,
        });
        const out = appendSection(found.text, heading, line);
        await writeFileAtomic(abs, out);
        this.onFileWrite?.(abs, out);
        path = found.path;
      } else {
        sectionWrites.push({ heading, text: `- ${now} ${who} ${body}\n` });
      }
      await this.writeItemDoc(
        absItem,
        doc.raw.text,
        meta,
        [`- ${now} ${who} weighed an option: ${t.verdict} ${t.option}`],
        sectionWrites,
        { node: id, at: now, actor: { session: who, machine: actor.machine } },
      );
      await this.commitPaths([it.path], `te: ${id} thought by ${who}`);
      if (path !== it.path) await this.stageTaskFiles([path]);
      await this.index.upsertFile(absItem);
      return { path };
    });
  }

  /**
   * Attach a file to an item's `## Artifacts`. The source must resolve under
   * the workspace root; it is copied to
   * `.artifacts/<project>/<id-lowercase>-<basename>` unless it already sits
   * under `.artifacts/` (then it is only referenced). A `..` path, a file
   * outside the root, a disallowed type, a file over `artifacts.max_mb` or a
   * name clash with different content are refused. The list line is written
   * to the task file (overlay) or the item file (standard); attaching the
   * same path twice is a no-op. Any actor may attach — no claim, no state
   * change. `domains` equal to the item's own write no #tags, so the line
   * inherits the item's live domains instead of freezing a stale copy.
   */
  attachArtifact(
    id: string,
    a: {
      path: string;
      caption: string;
      domains?: string[];
      sensitive?: boolean;
      purpose?: string;
      revision?: string;
      source?: string;
      viewers?: string[];
    },
    actor: Actor,
  ): Promise<{ path: string; copied: boolean; already: boolean }> {
    return this.enqueue(async () => {
      await this.assertReady();
      await this.plansRepoHealthy();
      const it = this.index.getInsensitive(id);
      if (!it) throw new NotFoundError(`item ${id} not found`);
      // TE-0844/TE-0819: every write below uses the canonical stored id —
      // a document node's id is derived, never the caller's spelling
      const storedId = it.meta.id;
      // TE-0844: a document node's ## Artifacts lives in its document file;
      // refuse the unwritable kinds before any .artifacts copy happens
      const docAbs = this.documentArtifactFile(it, "attach");
      const caption = (a.caption ?? "").trim();
      if (!caption) throw new ValidationError("attach needs {path, caption} — the caption is empty");
      // TE-0845: link metadata — purpose names why THIS node links the file
      // (reference is the default; approval is a label only, it records no
      // approval). revision and source stay separate from purpose. Case is
      // converted, never refused; a value that is not a purpose is refused.
      const purpose = a.purpose === undefined ? undefined : String(a.purpose).trim().toLowerCase();
      if (purpose !== undefined && !ARTIFACT_PURPOSES.has(purpose)) {
        throw new ValidationError(
          `attach: purpose must be one of ${[...ARTIFACT_PURPOSES].join(", ")} — got '${a.purpose}'`,
        );
      }
      const oneLine = (v: string | undefined): string | undefined => {
        const s = String(v ?? "").replace(/[\r\n]+/g, " ").trim();
        return s || undefined;
      };
      const revision = oneLine(a.revision);
      const source = oneLine(a.source);
      const viewers = (a.viewers ?? [])
        .map((v) => String(v).replace(/[\r\n]+/g, " ").trim())
        .filter(Boolean);
      const given = (a.path ?? "").replace(/\\/g, "/");
      if (!given || given.split("/").includes("..")) {
        throw new ValidationError("attach: '..' is not allowed in the path");
      }
      const absSrc = resolve(this.ws.root, given);
      const underRoot = relative(this.ws.root, absSrc);
      if (underRoot.startsWith("..") || isAbsolute(underRoot)) {
        throw new ValidationError(`attach: ${a.path} is outside the task folder`);
      }
      const st = await stat(absSrc).catch(() => undefined);
      if (!st?.isFile()) throw new NotFoundError(`attach: file not found: ${a.path}`);
      const ext = extname(absSrc).slice(1).toLowerCase();
      if (!ARTIFACT_TYPES.has(ext)) {
        throw new ValidationError(
          `attach: .${ext || "?"} is not an allowed artifact type (png jpg webp gif svg pdf html md txt json csv)`,
        );
      }
      const maxMb = this.ws.config.artifacts.max_mb;
      if (st.size > maxMb * 1024 * 1024) {
        throw new ValidationError(
          `attach: ${a.path} is ${(st.size / 1048576).toFixed(1)} MB — over artifacts.max_mb (${maxMb} MB)`,
        );
      }

      const artifactsRoot = join(this.ws.root, ".artifacts");
      const inside = relative(artifactsRoot, absSrc);
      let rel: string;
      let copied = false;
      if (inside && !inside.startsWith("..") && !isAbsolute(inside)) {
        rel = inside.split(sep).join("/");
      } else {
        const project = it.meta.project ?? "_root";
        const safe = basename(absSrc).replace(/[^A-Za-z0-9._-]+/g, "-");
        rel = `${project}/${storedId.toLowerCase()}-${safe}`;
        const absDest = join(artifactsRoot, rel);
        if (existsSync(absDest)) {
          if (!(await readFile(absDest)).equals(await readFile(absSrc))) {
            throw new ConflictError(`attach: .artifacts/${rel} already exists with different content`);
          }
        } else {
          await mkdir(dirname(absDest), { recursive: true });
          await copyFile(absSrc, absDest);
          copied = true;
        }
      }

      const now = this.clock.iso();
      const who = actor.kind === "human" ? "human" : actor.session;
      const absItem = join(this.ws.plansDir, it.path);
      const itemDoc =
        docAbs === undefined
          ? parseItemFile(await readFile(absItem, "utf8"), absItem)
          : undefined;
      // a #tag copy of the item's domains freezes a stale snapshot on the
      // line — write no own tags so the line inherits the live domains in
      // parseArtifacts (TE-0170); #tags are for artifact-specific domains
      const own = normalizeDomains(a.domains ?? []);
      const storedDomains = itemDoc?.meta.domains ?? it.meta.domains;
      const itemDomains = normalizeDomains(
        (Array.isArray(storedDomains) ? storedDomains : []).filter(
          (d): d is string => typeof d === "string",
        ),
      );
      const inherits =
        own.length === itemDomains.length && own.every((d) => itemDomains.includes(d));
      const tags = (inherits ? [] : own).map((d) => `#${d}`).join(" ");
      const line = `- ${rel} — ${caption}${tags ? ` ${tags}` : ""}${a.sensitive ? " !sensitive" : ""}`;
      // TE-0845: the link metadata rides as an indented key: value block
      // under the entry line — one file, many links, each with its own
      // purpose/revision/source/viewers
      const entry = [
        line,
        purpose ? `  purpose: ${purpose}` : "",
        revision ? `  revision: ${revision}` : "",
        source ? `  source: ${source}` : "",
        viewers.length ? `  viewers: ${viewers.join(", ")}` : "",
      ]
        .filter(Boolean)
        .join("\n");
      if (docAbs !== undefined) {
        // TE-0844: append the line to the document's own ## Artifacts —
        // byte-preserving like every daemon section write, no frontmatter
        // rewrite (a document node has no version/updated to bump)
        const text = await readFile(docAbs, "utf8");
        if (parseArtifacts(sectionBody(text, "Artifacts")).some((x) => x.path === rel)) {
          return { path: rel, copied, already: true };
        }
        const out = appendSection(text, "Artifacts", entry);
        await writeFileAtomic(docAbs, out);
        this.onFileWrite?.(docAbs, out);
        await this.commitPaths([it.path], `te: ${storedId} attach ${rel} by ${who}`);
        if (copied) await this.stageTaskFiles([`.artifacts/${rel}`]);
        await this.index.upsertFile(docAbs);
        return { path: rel, copied, already: false };
      }
      const doc = itemDoc!;
      const meta = { ...doc.meta, version: doc.meta.version + 1, updated: now } as ItemMeta;
      const log = [`- ${now} ${who} attached .artifacts/${rel} — ${caption}`];
      if (this.ws.config.mode === "overlay" && doc.meta.source) {
        const found = await resolveSource(this.ws.root, storedId, doc.meta.source);
        if (!found) throw new NotFoundError(`${storedId}: task file ${doc.meta.source} not found`);
        const existing = parseArtifacts(sectionBody(found.text, "Artifacts"));
        if (existing.some((x) => x.path === rel)) return { path: rel, copied, already: true };
        const out = appendSection(found.text, "Artifacts", entry);
        const abs = join(this.ws.root, found.path);
        await writeFileAtomic(abs, out);
        this.onFileWrite?.(abs, out);
        await this.writeItemDoc(absItem, doc.raw.text, meta, log);
        await this.commitPaths([it.path], `te: ${storedId} attach ${rel} by ${who}`);
        await this.stageTaskFiles([found.path]);
      } else {
        if (doc.artifacts.some((x) => x.path === rel)) return { path: rel, copied, already: true };
        await this.writeItemDoc(absItem, doc.raw.text, meta, log, [
          { heading: "Artifacts", text: `${entry}\n` },
        ]);
        await this.commitPaths([it.path], `te: ${storedId} attach ${rel} by ${who}`);
      }
      if (copied) await this.stageTaskFiles([`.artifacts/${rel}`]);
      await this.index.upsertFile(absItem);
      return { path: rel, copied, already: false };
    });
  }

  /**
   * Remove one `## Artifacts` line — the file on disk stays. Refused when the
   * item has no artifact with that path.
   */
  detachArtifact(id: string, path: string, actor: Actor): Promise<{ path: string }> {
    return this.enqueue(async () => {
      await this.assertReady();
      await this.plansRepoHealthy();
      const it = this.index.getInsensitive(id);
      if (!it) throw new NotFoundError(`item ${id} not found`);
      // TE-0844: a document node's ## Artifacts lives in its document file
      const docAbs = this.documentArtifactFile(it, "detach");
      const storedId = it.meta.id;
      const want = (path ?? "").trim();
      if (!want) throw new ValidationError("detach needs {path}");
      const now = this.clock.iso();
      const who = actor.kind === "human" ? "human" : actor.session;
      if (docAbs !== undefined) {
        const text = await readFile(docAbs, "utf8");
        const out = removeArtifactLink(text, want);
        if (out === undefined) throw new NotFoundError(`${storedId}: no artifact '${want}' in ## Artifacts`);
        await writeFileAtomic(docAbs, out);
        this.onFileWrite?.(docAbs, out);
        await this.commitPaths([it.path], `te: ${storedId} detach ${want} by ${who}`);
        await this.index.upsertFile(docAbs);
        return { path: want };
      }
      const absItem = join(this.ws.plansDir, it.path);
      const doc = parseItemFile(await readFile(absItem, "utf8"), absItem);
      const meta = { ...doc.meta, version: doc.meta.version + 1, updated: now } as ItemMeta;
      const log = [`- ${now} ${who} detached .artifacts/${want}`];
      const commit = `te: ${storedId} detach ${want} by ${who}`;
      if (this.ws.config.mode === "overlay" && doc.meta.source) {
        const found = await resolveSource(this.ws.root, storedId, doc.meta.source);
        if (!found) throw new NotFoundError(`${storedId}: task file ${doc.meta.source} not found`);
        const out = removeArtifactLink(found.text, want);
        if (out === undefined) throw new NotFoundError(`${storedId}: no artifact '${want}' in ## Artifacts`);
        const abs = join(this.ws.root, found.path);
        await writeFileAtomic(abs, out);
        this.onFileWrite?.(abs, out);
        await this.writeItemDoc(absItem, doc.raw.text, meta, log);
        await this.commitPaths([it.path], commit);
        await this.stageTaskFiles([found.path]);
      } else {
        const out = removeArtifactLink(doc.raw.text, want);
        if (out === undefined) throw new NotFoundError(`${storedId}: no artifact '${want}' in ## Artifacts`);
        await this.writeItemDoc(absItem, out, meta, log);
        await this.commitPaths([it.path], commit);
      }
      await this.index.upsertFile(absItem);
      return { path: want };
    });
  }

  /**
   * Write a discussion's raw transcript (TE-0157). Overlay: next to the
   * DISC file as `<same name>.transcript.md`; non-overlay: under
   * `.artifacts/<project>/<id>.transcript.md`. The discussion's
   * `## Artifacts` gets a line that points at it (`!sensitive` when set).
   * The size cap and the secret scan run in ops before this write.
   */
  captureTranscript(
    id: string,
    a: { content: string; caption: string; sensitive?: boolean },
    actor: Actor,
  ): Promise<{ path: string }> {
    return this.enqueue(async () => {
      await this.assertReady();
      await this.plansRepoHealthy();
      const it = this.index.get(id);
      if (!it) throw new NotFoundError(`item ${id} not found`);
      if (it.meta.type !== DISCUSSION_TYPE) {
        throw new ValidationError(`captureTranscript: ${id} is a ${it.meta.type}, not a discussion`);
      }
      const now = this.clock.iso();
      const who = actor.kind === "human" ? "human" : actor.session;
      const absItem = join(this.ws.plansDir, it.path);
      const doc = parseItemFile(await readFile(absItem, "utf8"), absItem);
      const meta = { ...doc.meta, version: doc.meta.version + 1, updated: now } as ItemMeta;
      const log = [`- ${now} ${who} saved the raw transcript`];

      if (this.ws.config.mode === "overlay" && doc.meta.source) {
        const found = await resolveSource(this.ws.root, id, doc.meta.source);
        if (!found) throw new NotFoundError(`${id}: task file ${doc.meta.source} not found`);
        const rel = found.path.replace(/\.md$/i, ".transcript.md");
        const tAbs = join(this.ws.root, rel);
        await writeFileAtomic(tAbs, a.content);
        this.onFileWrite?.(tAbs, a.content);
        const line = `- ${rel} — ${a.caption}${a.sensitive ? " !sensitive" : ""}`;
        const out = appendSection(found.text, "Artifacts", line);
        const abs = join(this.ws.root, found.path);
        await writeFileAtomic(abs, out);
        this.onFileWrite?.(abs, out);
        await this.writeItemDoc(absItem, doc.raw.text, meta, log);
        await this.commitPaths([it.path], `te: ${id} capture transcript by ${who}`);
        await this.stageTaskFiles([found.path, rel]);
        await this.index.upsertFile(absItem);
        return { path: rel };
      }

      // non-overlay: the transcript lives under .artifacts/ like other files
      const project = it.meta.project ?? "_root";
      const rel = `${project}/${id.toLowerCase()}.transcript.md`;
      const tAbs = join(this.ws.root, ".artifacts", rel);
      await mkdir(dirname(tAbs), { recursive: true });
      await writeFileAtomic(tAbs, a.content);
      this.onFileWrite?.(tAbs, a.content);
      const line = `- ${rel} — ${a.caption}${a.sensitive ? " !sensitive" : ""}`;
      await this.writeItemDoc(absItem, doc.raw.text, meta, log, [
        { heading: "Artifacts", text: `${line}\n` },
      ]);
      await this.commitPaths([it.path], `te: ${id} capture transcript by ${who}`);
      await this.stageTaskFiles([`.artifacts/${rel}`]);
      await this.index.upsertFile(absItem);
      return { path: rel };
    });
  }

  /**
   * Record a promotion candidate on a discussion (TE-0160): the pending
   * entry lands in `meta.promotions` (a passthrough field) and the
   * `## Actions` line that names it goes into the DISC file in overlay
   * mode, the item file otherwise.
   */
  recordPromotion(
    id: string,
    a: { promo: Record<string, unknown>; action_line: string },
    actor: Actor,
  ): Promise<ItemMeta> {
    return this.enqueue(async () => {
      await this.assertReady();
      await this.plansRepoHealthy();
      const it = this.index.get(id);
      if (!it) throw new NotFoundError(`item ${id} not found`);
      const now = this.clock.iso();
      const who = actor.kind === "human" ? "human" : actor.session;
      const absItem = join(this.ws.plansDir, it.path);
      const doc = parseItemFile(await readFile(absItem, "utf8"), absItem);
      const promotions = [...((doc.meta.promotions as unknown[] | undefined) ?? []), a.promo];
      const meta = {
        ...doc.meta,
        promotions,
        version: doc.meta.version + 1,
        updated: now,
      } as ItemMeta;
      const log = [`- ${now} ${who} promoted a line → ${(a.promo as { to?: string }).to ?? "?"}`];
      let path: string | undefined;
      if (this.ws.config.mode === "overlay" && doc.meta.source) {
        const found = await resolveSource(this.ws.root, id, doc.meta.source);
        if (!found) throw new NotFoundError(`${id}: task file ${doc.meta.source} not found`);
        const out = appendSection(found.text, "Actions", a.action_line);
        const abs = join(this.ws.root, found.path);
        await writeFileAtomic(abs, out);
        this.onFileWrite?.(abs, out);
        path = found.path;
        await this.writeItemDoc(absItem, doc.raw.text, meta, log);
      } else {
        await this.writeItemDoc(absItem, doc.raw.text, meta, log, [
          { heading: "Actions", text: `${a.action_line}\n` },
        ]);
      }
      await this.commitPaths([it.path], `te: ${id} promote by ${who}`);
      if (path) await this.stageTaskFiles([path]);
      await this.index.upsertFile(absItem);
      return meta;
    });
  }

  /**
   * Settle a pending promotion (TE-0160): mark it approved/rejected in
   * `meta.promotions` and append the result line to `## Actions`. The
   * materialization (lesson line, decision file) is the caller's.
   */
  settlePromotion(
    id: string,
    n: number,
    a: { state: PromoState; action_line: string; commit_extra?: string[] },
    actor: Actor,
  ): Promise<ItemMeta> {
    return this.enqueue(async () => {
      await this.assertReady();
      await this.plansRepoHealthy();
      const it = this.index.get(id);
      if (!it) throw new NotFoundError(`item ${id} not found`);
      const now = this.clock.iso();
      const who = actor.kind === "human" ? "human" : actor.session;
      const absItem = join(this.ws.plansDir, it.path);
      const doc = parseItemFile(await readFile(absItem, "utf8"), absItem);
      const promotions = ((doc.meta.promotions as Array<Record<string, unknown>> | undefined) ?? []).map(
        (p) => (p.n === n ? { ...p, state: a.state } : p),
      );
      const meta = {
        ...doc.meta,
        promotions,
        version: doc.meta.version + 1,
        updated: now,
      } as ItemMeta;
      const log = [`- ${now} ${who} ${a.state} promotion #${n}`];
      let path: string | undefined;
      if (this.ws.config.mode === "overlay" && doc.meta.source) {
        const found = await resolveSource(this.ws.root, id, doc.meta.source);
        if (!found) throw new NotFoundError(`${id}: task file ${doc.meta.source} not found`);
        const out = appendSection(found.text, "Actions", a.action_line);
        const abs = join(this.ws.root, found.path);
        await writeFileAtomic(abs, out);
        this.onFileWrite?.(abs, out);
        path = found.path;
        await this.writeItemDoc(absItem, doc.raw.text, meta, log);
      } else {
        await this.writeItemDoc(absItem, doc.raw.text, meta, log, [
          { heading: "Actions", text: `${a.action_line}\n` },
        ]);
      }
      // plansDir-relative extras (an approved lesson's file) commit with the item
      await this.commitPaths(
        [it.path, ...(a.commit_extra ?? [])],
        `te: ${id} promotion #${n} ${a.state} by ${who}`,
      );
      if (path) await this.stageTaskFiles([path]);
      await this.index.upsertFile(absItem);
      return meta;
    });
  }

  /**
   * Change a draft's scope in its task file (overlay): replace the
   * `**Touches:**` line and/or append `## Acceptance` items. The status gate
   * (draft only) and who may do it live in ops; this is the write.
   */
  rescope(
    id: string,
    change: { touches?: string[]; addAcceptance?: string[]; reason: string },
    actor: Actor,
  ): Promise<{ path: string }> {
    return this.enqueue(async () => {
      await this.assertReady();
      await this.plansRepoHealthy();
      const it = this.index.get(id);
      if (!it) throw new NotFoundError(`item ${id} not found`);
      const now = this.clock.iso();
      const who = actor.kind === "human" ? "human" : actor.session;
      const absItem = join(this.ws.plansDir, it.path);
      const doc = parseItemFile(await readFile(absItem, "utf8"), absItem);
      if (doc.meta.status !== DRAFT_STATUS) {
        throw new InvalidTransitionError(`rescope: ${id} is ${doc.meta.status} — only drafts can change scope`, doc.meta.status, "rescope");
      }
      if (this.ws.config.mode !== "overlay" || !doc.meta.source) {
        throw new ValidationError("rescope works on task-folder (overlay) items with a task file");
      }
      const found = await resolveSource(this.ws.root, id, doc.meta.source);
      if (!found) throw new NotFoundError(`${id}: task file ${doc.meta.source} not found`);
      let out = found.text;
      if (change.touches) out = setTouches(out, change.touches);
      if (change.addAcceptance?.length) {
        const items = change.addAcceptance.map((a) => `- [ ] ${a.replace(/^-\s*(\[[ x]\]\s*)?/i, "")}`);
        out = appendSection(out, "Acceptance", items.join("\n"));
      }
      const abs = join(this.ws.root, found.path);
      await writeFileAtomic(abs, out);
      this.onFileWrite?.(abs, out);
      const meta = { ...doc.meta, version: doc.meta.version + 1, updated: now } as ItemMeta;
      const what = [
        change.touches ? `touches → ${change.touches.join("; ")}` : "",
        change.addAcceptance?.length ? `+${change.addAcceptance.length} acceptance` : "",
      ].filter(Boolean).join(", ");
      await this.writeItemDoc(absItem, doc.raw.text, meta, [`- ${now} ${who} rescoped (${what}): ${change.reason}`]);
      await this.commitPaths([it.path], `te: ${id} rescope by ${who}`);
      await this.stageTaskFiles([found.path]);
      await this.index.upsertFile(absItem);
      return { path: found.path };
    });
  }

  /**
   * TE-0765: the human's approve-step Touches write — `te approve --app` /
   * `--cross-cutting` repair a refused approval in one step. Drafts only;
   * ops checks the item is a draft and that Touches is empty or TBD
   * before calling. Overlay mode rewrites the task file's `**Touches:**`
   * line; standard mode the item file's own line. The item log records
   * 'human set Touches at approval: …'.
   */
  setTouchesAtApproval(
    id: string,
    touches: string[],
    actor: Actor,
  ): Promise<{ path?: string }> {
    return this.enqueue(async () => {
      await this.assertReady();
      await this.plansRepoHealthy();
      const it = this.index.get(id);
      if (!it) throw new NotFoundError(`item ${id} not found`);
      const now = this.clock.iso();
      const who = actor.kind === "human" ? "human" : actor.session;
      const absItem = join(this.ws.plansDir, it.path);
      const doc = parseItemFile(await readFile(absItem, "utf8"), absItem);
      if (doc.meta.status !== DRAFT_STATUS) {
        throw new InvalidTransitionError(`approve fix: ${id} is ${doc.meta.status} — only drafts can change Touches`, doc.meta.status, "approve");
      }
      const meta = { ...doc.meta, version: doc.meta.version + 1, updated: now } as ItemMeta;
      const log = `- ${now} ${who} set Touches at approval: ${touches.join("; ")}`;
      let path: string | undefined;
      let itemText = doc.raw.text;
      if (this.ws.config.mode === "overlay" && doc.meta.source) {
        const found = await resolveSource(this.ws.root, id, doc.meta.source);
        if (!found) throw new NotFoundError(`${id}: task file ${doc.meta.source} not found`);
        const out = setTouches(found.text, touches);
        const abs = join(this.ws.root, found.path);
        await writeFileAtomic(abs, out);
        this.onFileWrite?.(abs, out);
        path = found.path;
      } else {
        itemText = setTouches(doc.raw.text, touches);
      }
      await this.writeItemDoc(absItem, itemText, meta, [log]);
      await this.commitPaths([it.path], `te: ${id} touches at approval by ${who}`);
      if (path) await this.stageTaskFiles([path]);
      await this.index.upsertFile(absItem);
      return { path };
    });
  }

  /**
   * Rewrite a draft: any of title, summary, acceptance (replaces the
   * checklist), touches, depends_on, parent, targets, tier, domains and
   * `## <heading>` sections (protected ones refused). The draft gate and
   * reference checks live in ops; this is the write. Overlay mode edits the
   * task file's header lines and sections; standard mode the item's own
   * sections. The status stays `draft` — the human re-approves.
   */
  editDraft(
    id: string,
    change: {
      reason: string;
      title?: string;
      summary?: string;
      acceptance?: string[];
      touches?: string[];
      depends_on?: string[];
      parent?: string | null;
      /** epics only: the feature this plan delivers (null clears) */
      feature?: string | null;
      relates?: string[];
      found_by?: string[];
      targets?: string[];
      tier?: "light" | "standard" | "heavy" | null;
      domains?: string[];
      sections?: Record<string, string>;
      /** replaces the `## Checks` section (GL-0348); [] clears it */
      checks?: Check[] | null;
    },
    actor: Actor,
  ): Promise<{ path?: string }> {
    return this.enqueue(async () => {
      await this.assertReady();
      await this.plansRepoHealthy();
      const it = this.index.get(id);
      if (!it) throw new NotFoundError(`item ${id} not found`);
      const absItem = join(this.ws.plansDir, it.path);
      const doc = parseItemFile(await readFile(absItem, "utf8"), absItem);
      if (doc.meta.status !== DRAFT_STATUS) {
        throw new InvalidTransitionError(`edit: ${id} is ${doc.meta.status} — only drafts can be edited`, doc.meta.status, "edit");
      }
      const now = this.clock.iso();
      const who = actor.kind === "human" ? "human" : actor.session;
      const meta = { ...doc.meta, version: doc.meta.version + 1, updated: now } as ItemMeta;
      const what: string[] = [];
      if (change.title && change.title !== doc.meta.title) {
        meta.title = change.title;
        what.push("title");
      }
      if (change.depends_on) {
        this.assertLocalDeps(change.depends_on); // TE-0703
        meta.depends_on = change.depends_on;
        what.push(`depends_on → ${change.depends_on.join(", ") || "nothing"}`);
      }
      if (change.parent !== undefined) {
        if (change.parent) meta.parent = change.parent;
        else delete meta.parent;
        what.push(`parent → ${change.parent ?? "cleared"}`);
      }
      if (change.feature !== undefined) {
        if (change.feature) meta.feature = change.feature;
        else delete meta.feature;
        what.push(`feature → ${change.feature ?? "cleared"}`);
      }
      if (change.relates) {
        meta.relates = change.relates;
        what.push(`relates → ${change.relates.join(", ") || "nothing"}`);
      }
      if (change.found_by) {
        if (change.found_by.length) meta.found_by = change.found_by;
        else delete meta.found_by;
        what.push(`found_by → ${change.found_by.join(", ") || "nothing"}`);
      }
      if (change.targets) {
        meta.targets = change.targets;
        what.push("targets");
      }
      if (change.tier !== undefined) {
        if (change.tier) meta.tier = change.tier;
        else delete meta.tier;
        what.push(`tier → ${change.tier ?? "any"}`);
      }
      if (change.domains) {
        meta.domains = normalizeDomains(change.domains);
        what.push("domains");
      }
      if (change.domains) await this.ensureDomains(meta.domains);
      const checklist = (a: string[]) =>
        a.map((c) => `- [ ] ${c.replace(/^-\s*(\[[ x]\]\s*)?/i, "")}`).join("\n");
      const sections = Object.entries(change.sections ?? {}).map(([h, b]) => {
        const heading = h.replace(/^#+\s*/, "").trim();
        if (!heading) throw new ValidationError("edit: empty section heading");
        if (PROTECTED_SECTIONS.has(heading.toLowerCase())) {
          throw new ValidationError(`edit: "## ${heading}" is managed by TeamEngage — not editable`);
        }
        return [heading, b] as [string, string];
      });
      const overlay = this.ws.config.mode === "overlay" && doc.meta.source;
      if (change.touches && !overlay) {
        throw new ValidationError("edit: touches is the task file's **Touches:** line — task-folder items only");
      }
      const bodyEdits: Array<[string, string]> = [];
      const clearSections: string[] = [];
      if (change.summary !== undefined) {
        bodyEdits.push(["Summary", change.summary]);
        what.push("summary");
      }
      if (change.acceptance) {
        bodyEdits.push(["Acceptance", checklist(change.acceptance)]);
        what.push("acceptance");
      }
      if (change.checks !== undefined) {
        if (change.checks && change.checks.length) bodyEdits.push(["Checks", renderChecks(change.checks)]);
        else clearSections.push("Checks");
        what.push(`checks → ${change.checks?.length ?? 0}`);
      }
      for (const [h, b] of sections) {
        bodyEdits.push([h, b]);
        what.push(`## ${h}`);
      }
      let path: string | undefined;
      let itemText = doc.raw.text;
      if (overlay) {
        const found = await resolveSource(this.ws.root, id, doc.meta.source);
        if (!found) throw new NotFoundError(`${id}: task file ${doc.meta.source} not found`);
        let out = found.text;
        if (change.title) out = setTitleLine(out, change.title);
        if (change.depends_on) out = setDependsLine(out, change.depends_on);
        if (change.parent !== undefined) out = setParentLine(out, change.parent ?? undefined);
        if (change.feature !== undefined) out = setFeatureLine(out, change.feature ?? undefined);
        if (change.relates) out = setRelatesLine(out, change.relates);
        if (change.found_by) out = setFoundByLine(out, change.found_by);
        if (change.touches) {
          out = setTouches(out, change.touches);
          what.push(TOUCHES_FIELD);
        }
        for (const [h, b] of bodyEdits) out = replaceSection(out, h, b);
        for (const h of clearSections) out = removeSection(out, h);
        const abs = join(this.ws.root, found.path);
        await writeFileAtomic(abs, out);
        this.onFileWrite?.(abs, out);
        path = found.path;
      } else {
        for (const [h, b] of bodyEdits) itemText = replaceSection(itemText, h, b);
        for (const h of clearSections) itemText = removeSection(itemText, h);
      }
      await this.writeItemDoc(absItem, itemText, meta, [
        `- ${now} ${who} edited the draft (${what.join(", ") || "no changes"}): ${change.reason}`,
      ]);
      await this.commitPaths([it.path], `te: ${id} edit by ${who}`);
      if (path) await this.stageTaskFiles([path]);
      await this.index.upsertFile(absItem);
      return { path };
    });
  }

  /**
   * Set an item's depends_on (human — callers check). Refs are validated in
   * ops (existence, self, cycles). Overlay mode rewrites the task file's
   * `**Depends on:**` line so doc and meta stay in sync.
   */
  setDepends(id: string, dependsOn: string[], actor: Actor): Promise<{ depends_on: string[] }> {
    return this.enqueue(async () => {
      await this.assertReady();
      await this.plansRepoHealthy();
      const it = this.index.get(id);
      if (!it) throw new NotFoundError(`item ${id} not found`);
      const same =
        it.meta.depends_on.length === dependsOn.length &&
        it.meta.depends_on.every((r, i) => r === dependsOn[i]);
      if (same) return { depends_on: dependsOn };
      this.assertLocalDeps(dependsOn); // TE-0703
      const now = this.clock.iso();
      const who = actor.kind === "human" ? "human" : actor.session;
      const what = dependsOn.length ? dependsOn.join(", ") : "nothing";
      await this.rewriteItem(id, (m) => ({ ...m, depends_on: dependsOn }), [
        `- ${now} ${who} depends_on → ${what}`,
      ]);
      if (this.ws.config.mode === "overlay" && it.meta.source) {
        const found = await resolveSource(this.ws.root, id, it.meta.source);
        if (found) {
          const out = setDependsLine(found.text, dependsOn);
          if (out !== found.text) {
            const abs = join(this.ws.root, found.path);
            await writeFileAtomic(abs, out);
            this.onFileWrite?.(abs, out);
            await this.stageTaskFiles([found.path]);
          }
        }
      }
      await this.commitPaths([it.path], `te: ${id} depends_on → ${what}`);
      return { depends_on: dependsOn };
    });
  }

  /**
   * Set an item's relates (human — callers check). Loose references only —
   * no ordering, no cycle checks; refs are validated in ops. Overlay mode
   * rewrites the task file's `**Relates:**` line so doc and meta stay in sync.
   */
  setRelates(id: string, relates: string[], actor: Actor): Promise<{ relates: string[] }> {
    return this.enqueue(async () => {
      await this.assertReady();
      await this.plansRepoHealthy();
      const it = this.index.get(id);
      if (!it) throw new NotFoundError(`item ${id} not found`);
      const same =
        it.meta.relates.length === relates.length &&
        it.meta.relates.every((r, i) => r === relates[i]);
      if (same) return { relates };
      const now = this.clock.iso();
      const who = actor.kind === "human" ? "human" : actor.session;
      const what = relates.length ? relates.join(", ") : "nothing";
      await this.rewriteItem(id, (m) => ({ ...m, relates }), [
        `- ${now} ${who} relates → ${what}`,
      ]);
      if (this.ws.config.mode === "overlay" && it.meta.source) {
        const found = await resolveSource(this.ws.root, id, it.meta.source);
        if (found) {
          const out = setRelatesLine(found.text, relates);
          if (out !== found.text) {
            const abs = join(this.ws.root, found.path);
            await writeFileAtomic(abs, out);
            this.onFileWrite?.(abs, out);
            await this.stageTaskFiles([found.path]);
          }
        }
      }
      await this.commitPaths([it.path], `te: ${id} relates → ${what}`);
      return { relates };
    });
  }

  /**
   * Set an item's found_by (human — callers check). Loose references only —
   * no ordering, no gate. Overlay mode rewrites the task file's
   * `**Found by:**` line so doc and meta stay in sync. `[]` removes the key.
   */
  setFoundBy(id: string, foundBy: string[], actor: Actor): Promise<{ found_by: string[] }> {
    return this.enqueue(async () => {
      await this.assertReady();
      await this.plansRepoHealthy();
      const it = this.index.get(id);
      if (!it) throw new NotFoundError(`item ${id} not found`);
      const cur = it.meta.found_by ?? [];
      if (cur.length === foundBy.length && cur.every((r, i) => r === foundBy[i])) return { found_by: foundBy };
      const now = this.clock.iso();
      const who = actor.kind === "human" ? "human" : actor.session;
      const what = foundBy.length ? foundBy.join(", ") : "nothing";
      await this.rewriteItem(
        id,
        (m) => {
          const { found_by: _old, ...rest } = m;
          return (foundBy.length ? { ...rest, found_by: foundBy } : rest) as typeof m;
        },
        [`- ${now} ${who} found_by → ${what}`],
      );
      if (this.ws.config.mode === "overlay" && it.meta.source) {
        const found = await resolveSource(this.ws.root, id, it.meta.source);
        if (found) {
          const out = setFoundByLine(found.text, foundBy);
          if (out !== found.text) {
            const abs = join(this.ws.root, found.path);
            await writeFileAtomic(abs, out);
            this.onFileWrite?.(abs, out);
            await this.stageTaskFiles([found.path]);
          }
        }
      }
      await this.commitPaths([it.path], `te: ${id} found_by → ${what}`);
      return { found_by: foundBy };
    });
  }

  /**
   * Remove a daemon-written note block, identified by its `**ts · who**`
   * header (`body` disambiguates same-minute notes by one author). Overlay →
   * the task file's `## Notes`; standard → the item's `## Notes` section.
   * A History line records who removed it.
   */
  removeNote(id: string, note: { ts: string; who: string; body?: string }, actor: Actor): Promise<{ path: string }> {
    return this.enqueue(async () => {
      await this.assertReady();
      await this.plansRepoHealthy();
      const it = this.index.get(id);
      if (!it) throw new NotFoundError(`item ${id} not found`);
      const now = this.clock.iso();
      const who = actor.kind === "human" ? "human" : actor.session;
      const absItem = join(this.ws.plansDir, it.path);
      const doc = parseItemFile(await readFile(absItem, "utf8"), absItem);
      const meta = { ...doc.meta, version: doc.meta.version + 1, updated: now } as ItemMeta;
      let path = it.path;
      let text = doc.raw.text;
      if (this.ws.config.mode === "overlay" && doc.meta.source) {
        const found = await resolveSource(this.ws.root, id, doc.meta.source);
        if (!found) throw new NotFoundError(`${id}: task file ${doc.meta.source} not found`);
        const out = removeNote(found.text, note);
        if (out === undefined) throw new NotFoundError("note not found");
        const abs = join(this.ws.root, found.path);
        await writeFileAtomic(abs, out);
        this.onFileWrite?.(abs, out);
        path = found.path;
      } else {
        const out = removeNote(doc.raw.text, note);
        if (out === undefined) throw new NotFoundError("note not found");
        text = out;
      }
      await this.writeItemDoc(absItem, text, meta, [`- ${now} ${who} removed a note (${note.ts} · ${note.who})`]);
      await this.commitPaths([it.path], `te: ${id} note removed by ${who}`);
      if (path !== it.path) await this.stageTaskFiles([path]);
      await this.index.upsertFile(absItem);
      return { path };
    });
  }

  /** Overlay mode: write `te: <id>` into a task file's frontmatter. */
  private async tagSource(rel: string, id: string): Promise<boolean> {
    const abs = join(this.ws.root, rel);
    if (!existsSync(abs)) return false;
    const text = await readFile(abs, "utf8");
    const out = withTeTag(text, id);
    if (out === text) return false;
    await writeFileAtomic(abs, out);
    this.onFileWrite?.(abs, out);
    return true;
  }

  private items(): { metaIds: () => string[] } {
    return { metaIds: () => [...this.index.items.keys()] };
  }

  /**
   * Commit specific paths (+deletions) in the plans repo; skips when no repo,
   * nothing changed, or the workspace leaves committing to the human
   * (`commit: false`).
   */
  /**
   * `git add` (and `git rm --cached` for deletes) without committing. Paths
   * are relative to the plans dir; task files outside it are given as
   * `../global/TASK-…md`. Best effort: staging must never fail a write.
   */
  private async stagePaths(paths: string[], deletes: string[] = []): Promise<void> {
    if (!(await isRepo(this.ws.plansDir))) return;
    const onDisk = [...new Set(paths)].filter((p) => existsSync(join(this.ws.plansDir, p)));
    try {
      if (onDisk.length) await git(this.ws.plansDir, ["add", "--", ...onDisk]);
      for (const d of deletes) {
        await git(this.ws.plansDir, ["rm", "-q", "--cached", "--ignore-unmatch", "--", d]).catch(() => {});
      }
    } catch {
      /* index busy (the human is running git) — the next write stages again */
    }
  }

  /** Stage task files TeamEngage wrote (workspace-root relative) — never committed by the daemon. */
  private async stageTaskFiles(rootRelPaths: string[]): Promise<void> {
    await this.stagePaths(rootRelPaths.map((p) => relative(this.ws.plansDir, join(this.ws.root, p))));
  }

  /** Non-item plan-file writes get the same commit/stage treatment. */
  async commitPlanFiles(paths: string[], message: string, deletes: string[] = []): Promise<void> {
    await this.commitPaths(paths, message, deletes);
  }


  /** Serialize one folder node to its canonical YAML file text (TE-0526). */
  private folderYaml(node: FolderNode): string {
    const clean: Record<string, unknown> = {
      id: node.id,
      name: node.name,
      pack: node.pack,
      set: node.set,
      ...(node.parent !== undefined ? { parent: node.parent } : {}),
      fields: node.fields,
      ...(node.created !== undefined ? { created: node.created } : {}),
      ...(node.updated !== undefined ? { updated: node.updated } : {}),
    };
    return YAML.stringify(clean);
  }

  private folderRelPath(node: Pick<FolderNode, "pack" | "set" | "id">): string {
    return join("folders", node.pack, node.set, `${node.id}.yaml`);
  }

  private folderMap(): Map<string, FolderNode> {
    return new Map([...this.index.folders.entries()].map(([id, f]) => [id, f.node]));
  }

  private assertFolderFields(set: NonNullable<ReturnType<typeof resolveFolderSet>>, fields: Record<string, unknown>): void {
    for (const [name, value] of Object.entries(fields)) {
      const spec = set.set.fields?.[name];
      if (!spec) throw new ValidationError(`folder set '${set.key}' declares no field '${name}'`);
      if (!folderFieldValid(spec.kind, value)) {
        throw new ValidationError(`folder field '${name}' is not a ${spec.kind} value`);
      }
    }
  }

  private assertFolderNameFree(folders: Map<string, FolderNode>, node: Pick<FolderNode, "pack" | "set" | "name">, parent: string | undefined, except?: string): void {
    const wanted = folderNameKey(node.name);
    for (const f of folders.values()) {
      if (f.id === except || f.pack !== node.pack || f.set !== node.set) continue;
      if ((f.parent ?? undefined) === parent && folderNameKey(f.name) === wanted) {
        throw new ConflictError(`folder '${f.name}' already exists beside it`);
      }
    }
  }

  /** Create one virtual folder (TE-0526). The id is stable and never an item number. */
  createFolder(
    setRef: string,
    name: string,
    actor: Actor,
    opts: { parent?: string; fields?: Record<string, unknown> } = {},
  ): Promise<FolderNode> {
    return this.enqueue(async () => {
      await this.assertReady();
      await this.plansRepoHealthy();
      const set = resolveFolderSet(this.index.loadedPacks(), setRef);
      if (!set) throw new ValidationError(`folder set '${setRef}' is unknown or ambiguous`);
      const folders = this.folderMap();
      const parent = opts.parent !== undefined ? folders.get(opts.parent) : undefined;
      if (opts.parent !== undefined && !parent) throw new NotFoundError(`folder ${opts.parent} not found`);
      if (parent && (parent.pack !== set.pack.name || parent.set !== set.set.id)) {
        throw new ValidationError(`folder parent '${parent.id}' is in another folder set`);
      }
      const fields = opts.fields ?? {};
      this.assertFolderFields(set, fields);
      const cleanName = name.trim();
      if (!cleanName) throw new ValidationError("folder name is empty");
      this.assertFolderNameFree(folders, { pack: set.pack.name, set: set.set.id, name: cleanName }, opts.parent);
      let id = newFolderId();
      while (folders.has(id)) id = newFolderId();
      const now = this.clock.iso();
      const node: FolderNode = {
        id,
        name: cleanName,
        pack: set.pack.name,
        set: set.set.id,
        ...(opts.parent !== undefined ? { parent: opts.parent } : {}),
        fields,
        created: now,
        updated: now,
      };
      const rel = this.folderRelPath(node);
      const abs = join(this.ws.plansDir, rel);
      await mkdir(dirname(abs), { recursive: true });
      const text = this.folderYaml(node);
      await writeFileAtomic(abs, text);
      this.onFileWrite?.(abs, text);
      await this.commitPaths([rel], `te: folder ${id} created by ${actor.session}`);
      await this.index.upsertFolderFile(abs);
      return node;
    });
  }

  /** The folder node one id names — the read surface folder-aware callers use. */
  folderNode(id: string): FolderNode | undefined {
    return this.index.folders.get(id)?.node;
  }

  /** Every folder node, in index order — the read surface folder-aware callers use. */
  folderNodes(): FolderNode[] {
    return [...this.index.folders.values()].map((f) => f.node);
  }

  /** The node's derived filing record — organization data, never a behavior input. */
  itemFiling(it: IndexedItem) {
    return it.filing;
  }

  /** Rename a folder. Names are unique among siblings, case-insensitively. */
  renameFolder(id: string, name: string, actor: Actor): Promise<FolderNode> {
    return this.enqueue(async () => {
      await this.assertReady();
      const folders = this.folderMap();
      const node = folders.get(id);
      if (!node) throw new NotFoundError(`folder ${id} not found`);
      const cleanName = name.trim();
      if (!cleanName) throw new ValidationError("folder name is empty");
      this.assertFolderNameFree(folders, { ...node, name: cleanName }, node.parent, id);
      const next = { ...node, name: cleanName, updated: this.clock.iso() };
      const rel = this.folderRelPath(next);
      const abs = join(this.ws.plansDir, rel);
      const text = this.folderYaml(next);
      await writeFileAtomic(abs, text);
      this.onFileWrite?.(abs, text);
      await this.commitPaths([rel], `te: folder ${id} renamed by ${actor.session}`);
      await this.index.upsertFolderFile(abs);
      return next;
    });
  }

  /** Move a folder inside its own set. Cross-set moves and cycles are refused. */
  moveFolder(id: string, parent: string | undefined, actor: Actor): Promise<FolderNode> {
    return this.enqueue(async () => {
      await this.assertReady();
      const folders = this.folderMap();
      const node = folders.get(id);
      if (!node) throw new NotFoundError(`folder ${id} not found`);
      const parentNode = parent !== undefined ? folders.get(parent) : undefined;
      if (parent !== undefined && !parentNode) throw new NotFoundError(`folder ${parent} not found`);
      if (parentNode && (parentNode.pack !== node.pack || parentNode.set !== node.set)) {
        throw new ValidationError(`folder parent '${parent}' is in another folder set`);
      }
      if (folderCycle(folders, id, parent)) throw new ValidationError(`moving folder ${id} there would create a cycle`);
      this.assertFolderNameFree(folders, node, parent, id);
      const next = { ...node, ...(parent !== undefined ? { parent } : {}), updated: this.clock.iso() };
      if (parent === undefined) delete next.parent;
      const rel = this.folderRelPath(next);
      const abs = join(this.ws.plansDir, rel);
      const text = this.folderYaml(next);
      await writeFileAtomic(abs, text);
      this.onFileWrite?.(abs, text);
      await this.commitPaths([rel], `te: folder ${id} moved by ${actor.session}`);
      await this.index.upsertFolderFile(abs);
      return next;
    });
  }

  /** Append one move record to an item-backed node and reindex it. */
  private async writeFolderMove(
    it: IndexedItem,
    move: { set: string; folder?: string; reason?: string },
    actor: Actor,
    bumpVersion = true,
  ): Promise<ItemMeta> {
    const abs = join(this.ws.plansDir, it.path);
    const text = await readFile(abs, "utf8");
    const meta = { ...it.meta, ...(bumpVersion ? { version: it.meta.version + 1 } : {}) } as ItemMeta;
    const now = this.clock.iso();
    await this.writeItemDoc(abs, text, meta, [], [
      { heading: "Moves", text: moveRecordText(now, actor.session, move) },
    ], { at: now, actor, node: it.meta.id });
    await this.index.upsertFile(abs);
    return meta;
  }

  /** File one item in a folder, or at a set root when `folder` is undefined (TE-0526). */
  fileItem(id: string, folder: string | undefined, actor: Actor, reason?: string): Promise<ItemMeta> {
    return this.enqueue(async () => {
      await this.assertReady();
      await this.plansRepoHealthy();
      const it = this.index.get(id);
      if (!it) throw new NotFoundError(`item ${id} not found`);
      const packs = this.index.loadedPacks();
      const nodePack = it.pack ?? this.index.pack ?? packs[0]?.name ?? "teamengage";
      const accepting = acceptingFolderSet(packs, nodePack, it.meta.type);
      if (!accepting) throw new ValidationError(`type '${it.meta.type}' is accepted by no folder set`);
      const folders = this.folderMap();
      let target: FolderNode | undefined;
      if (folder !== undefined) {
        target = folders.get(folder);
        if (!target) throw new NotFoundError(`folder ${folder} not found`);
        if (folderSetKey(target.pack, target.set) !== accepting.key) {
          throw new ValidationError(`folder ${folder} is in set '${folderSetKey(target.pack, target.set)}', not '${accepting.key}'`);
        }
      }
      const already = it.filing;
      if (already?.set === accepting.key && already.folder === folder) return it.meta;
      const meta = await this.writeFolderMove(it, { set: accepting.key, ...(folder !== undefined ? { folder } : {}), ...(reason ? { reason } : {}) }, actor);
      await this.commitPaths([it.path], `te: ${id} filed by ${actor.session}`);
      return meta;
    });
  }

  /** Delete a folder. Children and filed items move to its parent; items are never deleted. */
  async deleteFolder(id: string, actor: Actor): Promise<void> {
    return this.enqueue(async () => {
      await this.assertReady();
      const folders = this.folderMap();
      const node = folders.get(id);
      if (!node) throw new NotFoundError(`folder ${id} not found`);
      const parent = node.parent;
      const writes: string[] = [];
      for (const child of folders.values()) {
        if (child.parent !== id) continue;
        const next = { ...child, ...(parent !== undefined ? { parent } : {}), updated: this.clock.iso() };
        if (parent === undefined) delete next.parent;
        const abs = join(this.ws.plansDir, this.folderRelPath(next));
        const text = this.folderYaml(next);
        await writeFileAtomic(abs, text);
        this.onFileWrite?.(abs, text);
        writes.push(this.folderRelPath(next));
      }
      const setKey = folderSetKey(node.pack, node.set);
      const movedItems: IndexedItem[] = [...this.index.items.values()].filter(
        (it) => it.filing?.set === setKey && it.filing.folder === id,
      );
      for (const it of movedItems) {
        await this.writeFolderMove(it, { set: setKey, ...(parent !== undefined ? { folder: parent } : {}), reason: `folder ${id} deleted` }, actor);
        writes.push(it.path);
      }
      const rel = this.folderRelPath(node);
      const abs = join(this.ws.plansDir, rel);
      if (existsSync(abs)) await unlink(abs);
      this.onFileWrite?.(abs, null);
      await this.commitPaths(writes, `te: folder ${id} deleted by ${actor.session}`, [rel]);
      this.index.removeFolderFile(abs);
      for (const child of folders.values()) {
        if (child.parent === id) await this.index.upsertFolderFile(join(this.ws.plansDir, this.folderRelPath(child)));
      }
    });
  }

  /** Change an item type and re-file it at the root of the new type's set (TE-0526). */
  setItemType(id: string, type: string, actor: Actor, reason?: string): Promise<ItemMeta> {
    return this.enqueue(async () => {
      await this.assertReady();
      await this.plansRepoHealthy();
      const it = this.index.get(id);
      if (!it) throw new NotFoundError(`item ${id} not found`);
      const abs = join(this.ws.plansDir, it.path);
      const text = await readFile(abs, "utf8");
      const meta = { ...it.meta, type: type as ItemMeta["type"], version: it.meta.version + 1 };
      const packs = this.index.loadedPacks();
      const nodePack = it.pack ?? this.index.pack ?? packs[0]?.name ?? "teamengage";
      const ownerPack = packs.find((pack) => pack.name === nodePack);
      if (!ownerPack || !typeSpec(ownerPack, type)) {
        throw new ValidationError(`type '${type}' is not declared in pack '${nodePack}'`);
      }
      const accepting = acceptingFolderSet(packs, nodePack, type);
      const now = this.clock.iso();
      const move = accepting
        ? { set: accepting.key, ...(reason ? { reason } : {}) }
        : { set: "none", ...(reason ? { reason } : {}) };
      await this.writeItemDoc(abs, text, meta, [], [
        { heading: "Moves", text: moveRecordText(now, actor.session, move) },
      ], { at: now, actor, node: id });
      await this.commitPaths([it.path], `te: ${id} type changed by ${actor.session}`);
      await this.index.upsertFile(abs);
      return meta;
    });
  }

  private async commitPaths(paths: string[], message: string, deletes: string[] = []): Promise<void> {
    if (!this.ws.config.commit) {
      // the human commits — but nothing TeamEngage writes is left untracked
      await this.stagePaths(paths, deletes);
      return;
    }
    if (!(await isRepo(this.ws.plansDir))) return;
    const rel = paths.map((p) => relative(this.ws.plansDir, join(this.ws.plansDir, p)));
    const onDisk = rel.filter((p) => existsSync(join(this.ws.plansDir, p)));
    if (onDisk.length) await git(this.ws.plansDir, ["add", "--", ...onDisk]);
    for (const d of deletes) {
      try {
        await git(this.ws.plansDir, ["rm", "-q", "--", d]);
      } catch {
        /* already gone or never tracked */
      }
    }
    const staged = new Set(
      (await git(this.ws.plansDir, ["diff", "--cached", "--name-only"]))
        .split("\n")
        .filter(Boolean),
    );
    // commit only intended paths that were actually staged: a never-tracked
    // deleted path is not "known to git" and would fail the pathspec
    const ours = [...new Set([...rel, ...deletes])].filter((p) => staged.has(p));
    if (!ours.length) return;
    // pathspec: never sweep unrelated staged files into a te: commit
    await git(this.ws.plansDir, ["commit", "-m", message, "--", ...ours]);
    this.onCommit?.();
  }
}

function decisionFile(
  id: string,
  title: string,
  item: string,
  actor: Actor,
  now: string,
  prev?: DecisionMeta,
  q?: Question,
  processed?: string,
  apps?: string[],
): string {
  // a changed answer keeps its id, creation date and question; version +1
  const question = q?.text ?? (prev?.question as string | undefined);
  const options = q?.options ?? (prev?.options as string[] | undefined);
  const done = processed ?? (prev?.processed as string | undefined);
  // TE-0768: the Apps the decision is about — the create effect's list
  // wins, else the previous record's survives the rewrite
  const keptApps =
    apps ?? (Array.isArray(prev?.apps) ? (prev.apps as string[]) : undefined);
  // a decision is a frontmatter record (TE-0387 / K4): actor, machine and
  // basis (its item) store in the meta keys, never a trailer. Its stream
  // is file-per-key (`decisions/{id}.md`): a write re-renders the whole
  // document (the kept id + created, version +1 — an upsert, not an
  // append), so it cannot share appendRecord/appendRecordFile; its codec
  // is provenanceFields on write and recordOfDecision on read — the same
  // Record shape, the same provenance fields.
  const meta = {
    id,
    title,
    ...provenanceFields({
      stream: "decision",
      node: item,
      at: now,
      // the seat's actor session — 'human' for the human, the run id for a
      // steward answering in the human seat (TE-0710)
      actor: { session: actor.session, machine: actor.machine },
      body: title,
    }),
    created: prev?.created ?? now.slice(0, 10),
    version: (prev?.version ?? 0) + 1,
    ...(question ? { question } : {}),
    ...(options?.length ? { options } : {}),
    ...(done ? { processed: done } : {}),
    // TE-0406: the conflict mark survives a rewrite — only a supersede
    // (a ## Corrections record, not this codec) clears the pair
    ...(prev?.conflicts_with?.length ? { conflicts_with: prev.conflicts_with } : {}),
    // TE-0768: the Apps the decision is about — written at create, kept
    // on every rewrite like the conflict mark
    ...(keptApps?.length ? { apps: keptApps } : {}),
  };
  const asked = question
    ? question + (options?.length ? "\n\nOptions:\n" + options.map((o, i) => `${i + 1}. ${o}`).join("\n") : "")
    : `See ${item}.`;
  return `${emitFrontmatter(meta)}\n## Question\n${asked}\n\n## Answer\n${title}\n`;
}

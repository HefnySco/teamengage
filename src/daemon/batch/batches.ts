import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { allocateId, compareIds } from "../../core/address/refs.js";
import type { Clock } from "../../core/clock/clock.js";
import {
  BATCH_ACTION_ADD,
  BATCH_ACTION_HOLD,
  BATCH_ACTION_JOIN,
  BATCH_ACTION_REMOVE,
  BATCH_KIND_GROWN,
  BATCH_KIND_SEED,
  BATCH_STATE_CLOSED,
  BATCH_STATE_OPEN,
  BATCH_STATE_PROPOSED,
  Batch,
  batchCloseReasonOf,
  batchProposalFields,
  type BatchActor,
  type BatchCloseReason,
  type BatchProposal,
  type BatchSeed,
} from "../../core/batch/batch.js";
import { ConflictError, NotFoundError, ValidationError } from "../../core/model/errors.js";
import { writeFileAtomicSync } from "../store/atomic.js";
import { batchReportNotice, type BatchCloseReporter } from "./report.js";

/**
 * TEO-0015 (DISC-26): the batch store — one JSON record per batch under
 * `<plansDir>/batches/B-NNNN.json`, inside the synced plans repo so a
 * batch proposed on one machine confirms on another. Synchronous on
 * purpose, the same answer MandateBook gives: lifecycle writes read back
 * at once and a batch file is small.
 *
 * Ids are `B-NNNN`, max+1 over the local files. Two machines proposing at
 * once can mint the same id; the plans repo's git merge surfaces that as
 * a file conflict for the human, the same answer every other shared
 * record gives.
 */
export class BatchBook {
  readonly dir: string;

  constructor(
    readonly plansDir: string,
    readonly clock: Clock,
    private readonly closeReporter?: BatchCloseReporter,
  ) {
    this.dir = join(plansDir, "batches");
  }

  private path(id: string): string {
    return join(this.dir, `${id}.json`);
  }

  /** Every batch, id order. A corrupt file is skipped, never fatal —
   *  the same answer the index gives a bad item file. */
  list(): Batch[] {
    if (!existsSync(this.dir)) return [];
    const out: Batch[] = [];
    for (const name of readdirSync(this.dir)) {
      if (!name.endsWith(".json")) continue;
      try {
        const b = Batch.parse(JSON.parse(readFileSync(join(this.dir, name), "utf8")));
        out.push(b);
      } catch {
        /* unreadable batch file — skip it */
      }
    }
    return out.sort((a, b) => compareIds(a.id, b.id));
  }

  get(id: string): Batch | undefined {
    const file = this.path(id.trim().toUpperCase());
    if (!existsSync(file)) return undefined;
    try {
      return Batch.parse(JSON.parse(readFileSync(file, "utf8")));
    } catch {
      return undefined;
    }
  }

  require(id: string): Batch {
    const b = this.get(id);
    if (!b) throw new NotFoundError(`no batch '${id.trim().toUpperCase()}'`);
    return b;
  }

  /** The one live batch — proposed or open — when the workspace holds one. */
  live(): Batch | undefined {
    return this.list().find((b) => b.state === BATCH_STATE_PROPOSED || b.state === BATCH_STATE_OPEN);
  }

  /** The open batch — the run the night steward drives; undefined while none is confirmed. */
  open(): Batch | undefined {
    return this.list().find((b) => b.state === BATCH_STATE_OPEN);
  }

  /** Closed batches whose report notice the human has not acknowledged. */
  inboxBatches(): Batch[] {
    return this.list().filter((b) => b.state === BATCH_STATE_CLOSED && b.notice !== undefined);
  }

  private write(b: Batch): void {
    writeFileAtomicSync(this.path(b.id), `${JSON.stringify(b, null, 2)}\n`);
  }

  private actor(at: BatchActor): BatchActor {
    return { session: at.session, machine: at.machine };
  }

  /**
   * Store a proposal — state `proposed`, nothing runs until the human
   * confirms. One live batch per workspace: a second proposal while one
   * is proposed or open is refused naming it. `by` is the proposer: an
   * agent session id or "human". The members start as the seeds.
   */
  propose(input: BatchProposal, by: BatchActor): Batch {
    const fields = batchProposalFields(input);
    const existing = this.live();
    if (existing) {
      throw new ConflictError(
        `batch ${existing.id} is already ${existing.state} — a workspace holds one proposed or open batch at a time`,
      );
    }
    const id = allocateId("B", this.list().map((b) => b.id));
    const at = this.clock.iso();
    const actor = this.actor(by);
    const b: Batch = {
      id,
      state: BATCH_STATE_PROPOSED,
      seeds: fields.seeds,
      members: fields.seeds.map((seed: BatchSeed) => ({
        id: seed.id,
        kind: BATCH_KIND_SEED,
        reason: seed.reason,
        depth: 0,
        added_by: actor,
        added_at: at,
      })),
      held: [],
      end_rules: fields.end_rules,
      limits: fields.limits,
      ...(fields.powers ? { powers: fields.powers } : {}),
      history: [],
      created_by: actor,
      created_at: at,
    };
    this.write(b);
    return b;
  }

  /**
   * proposed → open. `words` is the human's recorded instruction when a
   * seat session confirms for them — the record keeps it verbatim.
   */
  confirm(id: string, by: BatchActor, words?: string): Batch {
    const b = this.require(id);
    if (b.state === BATCH_STATE_OPEN) return b;
    if (b.state !== BATCH_STATE_PROPOSED) {
      throw new ConflictError(`batch ${b.id} is ${b.state} — only a proposed batch confirms`);
    }
    const next: Batch = {
      ...b,
      state: BATCH_STATE_OPEN,
      confirmed_by: this.actor(by),
      confirmed_at: this.clock.iso(),
      ...(words?.trim() ? { human_words: words.trim() } : {}),
    };
    this.write(next);
    return next;
  }

  private requireLive(id: string): Batch {
    const b = this.require(id);
    if (b.state === BATCH_STATE_CLOSED) {
      throw new ConflictError(`batch ${b.id} is closed — its membership is part of the record`);
    }
    return b;
  }

  /**
   * The human seat adds one member. The ops layer has already resolved
   * the item and refused a non-work or finished one; the book owns the
   * duplicate check, the kind (a human-chosen member is a seed, depth 0)
   * and the history entry.
   */
  addMember(id: string, input: { id: string; reason: string }, by: BatchActor): Batch {
    const b = this.requireLive(id);
    const itemId = input.id.trim();
    const reason = input.reason.trim();
    if (!reason) throw new ValidationError(`batch member ${itemId} needs a reason`);
    if (b.members.some((m) => m.id.toUpperCase() === itemId.toUpperCase())) {
      throw new ConflictError(`batch ${b.id} already holds ${itemId}`);
    }
    const actor = this.actor(by);
    const at = this.clock.iso();
    const next: Batch = {
      ...b,
      members: [
        ...b.members,
        { id: itemId, kind: BATCH_KIND_SEED, reason, depth: 0, added_by: actor, added_at: at },
      ],
      history: [
        ...b.history,
        { action: BATCH_ACTION_ADD, member: itemId, kind: BATCH_KIND_SEED, reason, actor, at },
      ],
    };
    this.write(next);
    return next;
  }

  /** The human seat removes one member — the seeds record stays, the history audits the removal. */
  removeMember(id: string, itemId: string, by: BatchActor, reason?: string): Batch {
    const b = this.requireLive(id);
    const key = itemId.trim().toUpperCase();
    const member = b.members.find((m) => m.id.toUpperCase() === key);
    if (!member) throw new NotFoundError(`batch ${b.id} does not hold ${itemId.trim()}`);
    const actor = this.actor(by);
    const at = this.clock.iso();
    const next: Batch = {
      ...b,
      members: b.members.filter((m) => m.id.toUpperCase() !== key),
      history: [
        ...b.history,
        {
          action: BATCH_ACTION_REMOVE,
          member: member.id,
          kind: member.kind,
          ...(reason?.trim() ? { reason: reason.trim() } : {}),
          actor,
          at,
        },
      ],
    };
    this.write(next);
    return next;
  }

  /**
   * TEO-0016: the growth rule adds one member, or holds it when a limit
   * stops it. Only an open batch grows — a proposed batch has no run yet
   * and a closed batch is part of the record. The ops layer decides why
   * the item belongs; the book owns the depth, the max_grown/max_depth
   * guards, the held row and the join/hold history entry.
   */
  grow(
    id: string,
    input: { id: string; reason: string; source: string },
    by: BatchActor,
  ): { batch: Batch; outcome: "joined" | "held"; depth: number; holdReason?: string } {
    const b = this.require(id);
    if (b.state !== BATCH_STATE_OPEN) {
      throw new ConflictError(`batch ${b.id} is ${b.state} — only an open batch grows`);
    }
    const itemId = input.id.trim();
    const reason = input.reason.trim();
    if (!reason) throw new ValidationError(`batch grown member ${itemId} needs a reason`);
    const key = itemId.toUpperCase();
    if (b.members.some((m) => m.id.toUpperCase() === key)) {
      throw new ConflictError(`batch ${b.id} already holds ${itemId}`);
    }
    if (b.held.some((h) => h.id.toUpperCase() === key)) {
      throw new ConflictError(`batch ${b.id} already holds ${itemId} in its held list`);
    }
    const sourceKey = input.source.trim().toUpperCase();
    const source = b.members.find((m) => m.id.toUpperCase() === sourceKey);
    if (!source) {
      throw new ValidationError(`batch ${b.id} growth source ${input.source.trim()} is not a member`);
    }
    const depth = source.depth + 1;
    let holdReason: string | undefined;
    if (depth > b.limits.max_depth) {
      holdReason = `depth ${depth} is above max_depth ${b.limits.max_depth}`;
    } else if (b.members.filter((m) => m.kind === BATCH_KIND_GROWN).length >= b.limits.max_grown) {
      holdReason = `max_grown ${b.limits.max_grown} is full`;
    }
    const actor = this.actor(by);
    const at = this.clock.iso();
    const historyEntry = {
      action: holdReason ? BATCH_ACTION_HOLD : BATCH_ACTION_JOIN,
      member: itemId,
      kind: BATCH_KIND_GROWN,
      reason: holdReason ?? reason,
      actor,
      at,
    };
    const next: Batch = holdReason
      ? {
          ...b,
          held: [...b.held, { id: itemId, reason: holdReason, source: source.id, depth, actor, at }],
          history: [...b.history, historyEntry],
        }
      : {
          ...b,
          members: [
            ...b.members,
            {
              id: itemId,
              kind: BATCH_KIND_GROWN,
              reason,
              source: source.id,
              depth,
              added_by: actor,
              added_at: at,
            },
          ],
          history: [...b.history, historyEntry],
        };
    this.write(next);
    return { batch: next, outcome: holdReason ? "held" : "joined", depth, ...(holdReason ? { holdReason } : {}) };
  }

  /**
   * TEO-0018: replace the night values saved on the batch. The record is
   * small and synchronous like every lifecycle write; callers pass the whole
   * night object so a restart never reads a half-written recovery value.
   */
  saveNight(id: string, saved: Record<string, unknown>): Batch {
    const b = this.require(id);
    const next: Batch = { ...b, saved };
    this.write(next);
    return next;
  }

  /**
   * proposed or open → closed, with the reason recorded. A proposed batch
   * closes the same way — it is how an unwanted proposal leaves the live
   * slot, the same answer mandate end gives from any live state.
   */
  close(id: string, reasonInput: string | undefined, by: BatchActor): Batch {
    const b = this.require(id);
    if (b.state === BATCH_STATE_CLOSED) return b;
    const reason: BatchCloseReason | undefined = reasonInput?.trim()
      ? batchCloseReasonOf(reasonInput)
      : "manual";
    if (reason === undefined) {
      throw new ValidationError(
        `unknown batch close reason '${reasonInput}' — reasons are manual, until, empty, failures, questions`,
      );
    }
    const closing: Batch = {
      ...b,
      state: BATCH_STATE_CLOSED,
      closed_by: this.actor(by),
      closed_at: this.clock.iso(),
      closed_reason: reason,
    };
    const next: Batch = this.closeReporter
      ? {
          ...closing,
          report: this.closeReporter(closing),
          notice: batchReportNotice(closing),
        }
      : closing;
    this.write(next);
    return next;
  }

  /** Clear the close notice only — the stored morning report never changes. */
  ack(id: string): Batch {
    const b = this.require(id);
    if (b.notice === undefined) return b;
    const next: Batch = { ...b, notice: undefined };
    this.write(next);
    return next;
  }
}

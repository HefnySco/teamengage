import { z } from "zod";
import { ValidationError } from "../model/errors.js";

/**
 * TEO-0015 (DISC-26): the batch record — one saved run of chosen items.
 * A chat session scans the ready work, reports a reason for each item and
 * saves the choice as a batch; the human confirms it, the night steward
 * runs it, and the closed batch keeps the morning report. A batch only
 * points at items — it never changes an item's plan, parent, folder or
 * status.
 *
 * The record is pack-free: it lives in the plans repo at
 * `batches/B-NNNN.json` (BatchBook in src/daemon/batch), never in a task
 * file, so any pack's workspace can carry one.
 *
 * The schema carries the fields the whole batch epic needs — growth
 * (TEO-0016: grown members, source, depth, held), the night run
 * (TEO-0018: the night's powers and the saved steward/dispatch values)
 * and the morning report (TEO-0019) — because those tasks touch the
 * daemon side only. Unknown keys pass through so a later daemon write
 * the schema does not know yet survives a read-write round trip.
 */

/** The batch lifecycle: proposed until the human confirms, open while the run lives, closed for good. */
export const BatchState = z.enum(["proposed", "open", "closed"]);
export type BatchState = z.infer<typeof BatchState>;

/**
 * The states as values kernel files can compare without spelling the
 * pack-colliding word — the kernel guard allows the literals only inside
 * this module.
 */
export const BATCH_STATE_PROPOSED: BatchState = "proposed";
export const BATCH_STATE_OPEN: BatchState = "open";
export const BATCH_STATE_CLOSED: BatchState = "closed";

/** Why a batch closed — manual is the human's lever, the rest are the end rules firing (TEO-0018). */
export const BATCH_CLOSE_REASONS = ["manual", "until", "empty", "failures", "questions"] as const;
export const BatchCloseReason = z.enum(BATCH_CLOSE_REASONS);
export type BatchCloseReason = z.infer<typeof BatchCloseReason>;

/** Case-convert a close reason — the case rule converts, never refuses. */
export function batchCloseReasonOf(value: string): BatchCloseReason | undefined {
  const reason = value.trim().toLowerCase();
  return (BATCH_CLOSE_REASONS as readonly string[]).includes(reason)
    ? (reason as BatchCloseReason)
    : undefined;
}

/** How a member joined — a seed chosen in chat, or a grown item the run created (TEO-0016). */
export const BatchMemberKind = z.enum(["seed", "grown"]);
export type BatchMemberKind = z.infer<typeof BatchMemberKind>;
export const BATCH_KIND_SEED: BatchMemberKind = "seed";
export const BATCH_KIND_GROWN: BatchMemberKind = "grown";

/**
 * The history actions — membership changes the record audits. add/remove
 * are the human seat's levers; join/hold are the growth rule's (TEO-0016).
 */
export const BATCH_ACTION_ADD = "add";
export const BATCH_ACTION_REMOVE = "remove";
export const BATCH_ACTION_JOIN = "join";
export const BATCH_ACTION_HOLD = "hold";

export const BatchActor = z.object({
  /** session id, or "human" / "cli" for the human seat */
  session: z.string().min(1),
  machine: z.string().min(1).default("unknown"),
});
export type BatchActor = z.infer<typeof BatchActor>;

/** One chosen item as the proposer named it — the id plus why it runs tonight. */
export const BatchSeed = z.object({
  id: z.string().min(1),
  reason: z.string().min(1),
});
export type BatchSeed = z.infer<typeof BatchSeed>;

/**
 * The end rules (TEO-0018 enforces them): a wall-clock time, an empty
 * batch, or a count of failures or open questions. `on_empty` is required
 * — the proposer must say whether an empty batch closes or waits.
 */
export const BatchEndRules = z.object({
  until: z.string().min(1).optional(),
  on_empty: z.boolean(),
  max_failures: z.number().int().positive().optional(),
  max_questions: z.number().int().positive().optional(),
});
export type BatchEndRules = z.infer<typeof BatchEndRules>;

/** The growth guards (TEO-0016 enforces them): how many grown items join, and how deep the chain runs. */
export const BatchLimits = z.object({
  max_grown: z.number().int().min(0).default(10),
  max_depth: z.number().int().min(0).default(2),
});
export type BatchLimits = z.infer<typeof BatchLimits>;

const BatchMemberRecord = z.object({
  id: z.string().min(1),
  kind: BatchMemberKind,
  /** why the item is in the batch — the seed reason, or what the grown item fixes */
  reason: z.string().min(1),
  /** the member whose work brought this one in — set on grown members (TEO-0016) */
  source: z.string().min(1).optional(),
  /** 0 for seeds; a grown item sits one deeper than its source (TEO-0016) */
  depth: z.number().int().min(0).default(0),
  added_by: BatchActor,
  added_at: z.string().min(1),
});
/** Member entries pass unknown keys through — growth (TEO-0016) extends them daemon-side. */
export const BatchMember = BatchMemberRecord.passthrough();
export type BatchMember = z.infer<typeof BatchMember>;

/**
 * One item the growth rule refused above a limit (TEO-0016): it waits for
 * the human, named here so the report and the board can show it.
 */
export const BatchHeld = z.object({
  id: z.string().min(1),
  /** why it is held — the limit it crossed, or the offline machine it needs */
  reason: z.string().min(1),
  source: z.string().min(1).optional(),
  depth: z.number().int().min(0).optional(),
  actor: BatchActor,
  at: z.string().min(1),
});
export type BatchHeld = z.infer<typeof BatchHeld>;

/** One audited membership change — the human seat's add/remove now, the growth rule's join/hold later. */
export const BatchHistoryEntry = z.object({
  action: z.string().min(1),
  member: z.string().min(1),
  kind: BatchMemberKind.optional(),
  reason: z.string().optional(),
  actor: BatchActor,
  at: z.string().min(1),
});
export type BatchHistoryEntry = z.infer<typeof BatchHistoryEntry>;

const BatchRecord = z.object({
  /** B-NNNN — allocated per workspace, max+1 over batches/*.json */
  id: z.string().regex(/^B-\d+$/),
  state: BatchState,
  /** the chat's choice — the seeds as proposed, kept for the report even after removals */
  seeds: z.array(BatchSeed).min(1),
  /** who runs tonight — seeds plus the grown members, with source and depth */
  members: z.array(BatchMember).default([]),
  /** items the growth rule held above a limit (TEO-0016) */
  held: z.array(BatchHeld).default([]),
  end_rules: BatchEndRules,
  limits: BatchLimits,
  /** the mandate power names the night steward runs with (TEO-0018 chooses them at confirm) */
  powers: z.array(z.string()).optional(),
  /**
   * What the night run must put back at close (TEO-0018): the dispatch
   * filter, the custom steward's scope and powers, and whatever the
   * exclusive-filter move must undo. Keys are the daemon's — the record
   * only keeps them.
   */
  saved: z.record(z.unknown()).optional(),
  /** the morning report (TEO-0019 writes it at close; a closed batch's report never changes) */
  report: z.record(z.unknown()).optional(),
  /** the membership audit — one entry per add/remove/join/hold */
  history: z.array(BatchHistoryEntry).default([]),
  created_by: BatchActor,
  created_at: z.string().min(1),
  confirmed_by: BatchActor.optional(),
  confirmed_at: z.string().optional(),
  /** the human's words a seat session confirmed with — the record keeps them verbatim */
  human_words: z.string().optional(),
  closed_by: BatchActor.optional(),
  closed_at: z.string().optional(),
  closed_reason: BatchCloseReason.optional(),
});

/**
 * The record passes unknown keys through: the growth, night and report
 * tasks extend the daemon side without touching this kernel module, and a
 * field they write must survive this schema's read-write round trip.
 */
export const Batch = BatchRecord.passthrough();
export type Batch = z.infer<typeof Batch>;

/** What a caller hands propose — everything but the assigned fields. */
export interface BatchProposal {
  seeds: Array<{ id: string; reason: string }>;
  end_rules: {
    until?: string;
    on_empty: boolean;
    max_failures?: number;
    max_questions?: number;
  };
  limits?: {
    max_grown?: number;
    max_depth?: number;
  };
  powers?: string[];
}

/** Validate one seed entry — id and reason are non-empty after a trim. */
export function batchSeedFields(seed: { id: string; reason: string }): BatchSeed {
  const id = typeof seed.id === "string" ? seed.id.trim() : "";
  if (!id) throw new ValidationError("batch seed needs an item id");
  const reason = typeof seed.reason === "string" ? seed.reason.trim() : "";
  if (!reason) throw new ValidationError(`batch seed ${id} needs a reason — why does it run tonight`);
  return { id, reason };
}

/**
 * Validate a propose payload into stored fields. Refuses an empty seed
 * list, duplicate seeds, a missing end-rules object, an unparseable
 * `until` and non-integer limits — a batch that cannot say when it ends
 * is not a batch. Item existence and type checks are the ops layer's
 * part (they read the index).
 */
export function batchProposalFields(p: BatchProposal): {
  seeds: BatchSeed[];
  end_rules: BatchEndRules;
  limits: BatchLimits;
  powers?: string[];
} {
  if (!Array.isArray(p.seeds) || !p.seeds.length) {
    throw new ValidationError("batch propose needs at least one seed item");
  }
  const seeds = p.seeds.map((s) => batchSeedFields(s));
  const seen = new Set<string>();
  for (const seed of seeds) {
    const key = seed.id.toUpperCase();
    if (seen.has(key)) throw new ValidationError(`batch seed ${seed.id} is named twice`);
    seen.add(key);
  }
  if (!p.end_rules || typeof p.end_rules !== "object") {
    throw new ValidationError("batch propose needs end rules — {until?, on_empty, max_failures?, max_questions?}");
  }
  const endRules = BatchEndRules.safeParse(p.end_rules);
  if (!endRules.success) {
    const issue = endRules.error.issues[0];
    const path = issue?.path.join(".") ?? "";
    throw new ValidationError(
      `batch end rules: ${path ? `${path}: ` : ""}${issue?.message ?? "invalid"}`,
    );
  }
  if (endRules.data.until !== undefined && Number.isNaN(Date.parse(endRules.data.until))) {
    throw new ValidationError(`batch end rules: until '${endRules.data.until}' is not a date-time`);
  }
  const limits = BatchLimits.safeParse(p.limits ?? {});
  if (!limits.success) {
    const issue = limits.error.issues[0];
    const path = issue?.path.join(".") ?? "";
    throw new ValidationError(
      `batch limits: ${path ? `${path}: ` : ""}${issue?.message ?? "invalid"}`,
    );
  }
  const powers = p.powers?.map((x) => x.trim()).filter(Boolean);
  return {
    seeds,
    end_rules: endRules.data,
    limits: limits.data,
    ...(powers?.length ? { powers: [...new Set(powers)] } : {}),
  };
}

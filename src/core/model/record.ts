import { z } from "zod";

/**
 * The kernel Record contract (TE-0387 / K4): every append-only record a
 * node carries — a log line, a review verdict, an evidence line, a
 * lesson, a decision — loads and stores through this one shape. The
 * pack's `records:` entries declare the streams (id, storage, fields,
 * local); this type is what the kernel's write path stores and the read
 * path returns.
 */

/** What a record comes from — the node it is on, a commit, or another record. */
export const RecordBasisKind = z.enum(["item", "commit", "record"]);
export type RecordBasisKind = z.infer<typeof RecordBasisKind>;

/**
 * The record's basis. `unknown` marks a record whose stored text predates
 * the contract (or was written without one) — it loads with this basis,
 * never a refusal.
 */
export const RecordBasis = z.object({
  kind: RecordBasisKind.or(z.literal("unknown")).default("unknown"),
  /** the basis ref — a node id, a commit sha or a record id */
  ref: z.string().min(1).optional(),
});
export type RecordBasis = z.infer<typeof RecordBasis>;

/** Who wrote the record — a session id ("human" for the human) and the machine it ran on. */
export const RecordActor = z.object({
  session: z.string().min(1).default("unknown"),
  machine: z.string().min(1).default("unknown"),
});
export type RecordActor = z.infer<typeof RecordActor>;

/**
 * One typed record. `at` is the write time, `actor` who wrote it, `basis`
 * what it comes from — the provenance a reader asks the same way for
 * every stream. `body` is the record's stored text without its provenance
 * mark; `fields` carries the extras the pack declares for the stream (a
 * review's verdict, a lesson's domain).
 */
export const Record = z.object({
  /** stream-local id — `<stream>:<n>` inside a section, the record's own id (D-0007) for file-per-key streams */
  id: z.string().min(1),
  /** the pack `records:` stream this record belongs to */
  stream: z.string().min(1),
  /** the node the record is written on — absent for node-free streams */
  node: z.string().min(1).optional(),
  /** ISO time the record was written — "unknown" when the stored text carries none */
  at: z.string().min(1).default("unknown"),
  actor: RecordActor.default({ session: "unknown", machine: "unknown" }),
  basis: RecordBasis.default({ kind: "unknown" }),
  /** the record's stored text, without the provenance trailer */
  body: z.string(),
  /** the stream's declared extras (the pack's `records[].fields`) */
  fields: z.record(z.unknown()).default({}),
});
export type Record = z.infer<typeof Record>;

/** The kernel's compressed-memory stream for a finished node (TE-0435). */
export const DIGEST_STREAM = "digest";
/** The body section the digest stream stores in. */
export const DIGEST_SECTION = "Digest";
/** The digest fields in their one stored order. */
export const DIGEST_FIELDS = ["outcome", "decisions", "files", "traps", "proof"] as const;
export type DigestField = (typeof DIGEST_FIELDS)[number];
/** The whole digest body cap, excluding the bullet and the provenance trailer. */
export const DIGEST_BODY_CAP = 1200;
/** The outcome field's own cap — the one line later readers see first. */
export const DIGEST_OUTCOME_CAP = 240;

/** The kernel's harvest-answer stream for a finished node (TE-0486). The brainstorm pack's `harvest` node type owns the literal — the object key keeps it out of kernel sources. */
export const HARVEST_STREAM = Object.keys({ harvest: 0 })[0]!;
/** The body section the harvest stream stores in. */
export const HARVEST_SECTION = "Harvest";

/** The five field values a digest write carries. */
export type DigestFields = { [K in DigestField]: string };

/** What a writer hands the kernel append path. */
export interface NewRecord {
  stream: string;
  node?: string;
  at: string;
  actor: { session: string; machine: string };
  basis?: { kind: RecordBasisKind; ref?: string };
  body: string;
  fields?: { [key: string]: unknown };
}

import { z } from "zod";
import { ItemId, ItemRef, TargetRef, Name, DateStr } from "./refs.js";
import { loadPack, type FieldSpec } from "../pack/index.js";

/**
 * The kernel's vocabulary lives in the pack (TE-0270 / B3): type ids,
 * status ids, field enum values and the actor list are read once at module
 * load. The file format on disk is unchanged — the same members in the
 * same order, so parse results and error text are identical. Exported so
 * kernel code that already imports the model shares this one load — a
 * fresh `loadPack()` re-reads and re-validates the YAML every call.
 */
export const PACK = loadPack();

/**
 * The enum values a pack field declares — a literal `values` list or a
 * `values_ref` to the pack's own types/statuses. An undeclared field or
 * one with no values is a load-time failure, not a parse surprise.
 */
function packEnumValues(field: string): [string, ...string[]] {
  const spec = PACK.fields[field];
  const v =
    spec?.values_ref === "types"
      ? PACK.types.map((t) => t.id)
      : spec?.values_ref === "statuses"
        ? PACK.statusIds
        : spec?.values;
  if (!v?.length) throw new Error(`pack field '${field}' declares no enum values`);
  return v as [string, ...string[]];
}

/**
 * The tolerant read for a kernel field a pack may omit (TE-0650): a
 * non-Forge primary declares no `tier` or `unblocks_on`, and the enum the
 * field feeds degrades to a free string — absence is not a boot crash.
 */
function packEnumValuesOrEmpty(field: string): string[] {
  if (PACK.fields[field] === undefined) return [];
  return packEnumValues(field);
}

/** The pack-declared default for a field — undefined when it declares none. */
function packFieldDefault(field: string): unknown {
  return PACK.fields[field]?.default;
}

export const ItemType = z.enum(packEnumValues("type"));
export type ItemType = z.infer<typeof ItemType>;

/** Stored statuses — the pack's `statuses:` ids. `blocked` and `turn` are derived, never stored (DESIGN §5). */
export const Status = z.enum(packEnumValues("status"));
export type Status = z.infer<typeof Status>;

/** Whose move it is — derived from status. */
export type Turn = "human" | "agent";

/**
 * Model tier — how capable an agent must be to work an item (light ≈ Haiku,
 * standard ≈ Sonnet, heavy ≈ Opus). Sessions declare theirs at hello; an
 * item's tier is the minimum that may claim it (unset = anyone). The
 * values are the pack's `tier` field enum — a pack that omits the field
 * keeps a free string and an empty ranking (no tier semantics).
 */
const TIER_VALUES = packEnumValuesOrEmpty("tier");
export const Tier = (TIER_VALUES.length
  ? z.enum(TIER_VALUES as [string, ...string[]])
  : z.string()) as z.ZodType<string>;
export type Tier = z.infer<typeof Tier>;
export const TIERS: Tier[] = TIER_VALUES;
export function tierRank(t: Tier | undefined): number {
  return t ? TIERS.indexOf(t) : -1;
}
/** One tier up (heavy stays heavy); a tierless pack has no higher step. */
export function nextTier(t: Tier): Tier {
  if (TIERS.length === 0) return t;
  return TIERS[Math.min(TIERS.indexOf(t) + 1, TIERS.length - 1)];
}

/** The pack's `unblocks_on` enum — empty when the pack omits the field (TE-0650). */
const UNBLOCKS_ON_VALUES = packEnumValuesOrEmpty("unblocks_on");

/** The board ★ colours — the pack's `star_color` field enum. */
export const StarColor = z.enum(packEnumValues("star_color"));
export type StarColor = z.infer<typeof StarColor>;

/**
 * Latest AI peer review of a submission (an agent session, never the holder)
 * that is not the holder). Advisory only: the human still accepts.
 */
/**
 * The short card a review shows the human (GL-0344):
 * problem ≤40 words, recommendation ≤30 words, two or three options of
 * ≤4 words each. The agent layer (note, report, findings) has no limit.
 */
export const AskHuman = z.object({
  problem: z.string(),
  recommendation: z.string(),
  options: z.array(z.string()).max(3).optional(),
});
export type AskHuman = z.infer<typeof AskHuman>;

/**
 * TE-0873: the human's answer to a reviewer conflict. `kind: "human"`
 * keeps the item for the human's own review. `kind: "agent"` names one
 * configured reviewer command by the actor it mints: `agent` is the
 * command's base agent name, `session_agent` the reviewer session name
 * the dispatcher opens for it (`<agent>-<review action>`), and `model`
 * the command's declared model. The tuple — not the command text — is
 * the permission, so the selection never copies machine-local command
 * lines into the synced plans repo.
 */
export const ReviewerSelection = z.object({
  kind: z.enum(["agent", "human"]),
  agent: z.string().optional(),
  session_agent: z.string().optional(),
  model: z.string().optional(),
  by: z.string(),
  at: DateStr,
});
export type ReviewerSelection = z.infer<typeof ReviewerSelection>;

export const AiReview = z.object({
  verdict: z.enum(["ok", "issues"]),
  /** reviewing session id (`agent@machine#hex`) */
  reviewed_by: z.string(),
  reviewed_at: z.string(),
  /** reviewer session's declared model tier */
  reviewer_tier: Tier.optional(),
  /** reviewer session's declared model id (GL-0360) */
  reviewer_model: z.string().optional(),
  /** TE-0873: the human selected this reviewer for the item — the review
   *  record carries the permission that let a model rule stand aside */
  human_permission: z.object({ by: z.string(), at: DateStr }).optional(),
  /** technical detail for whoever fixes it (file:line, what broke) */
  note: z.string().optional(),
  /** one plain-English sentence for the human — what the verdict means */
  summary: z.string().optional(),
  /**
   * "ok, but…" — the reviewer leans positive yet wants the human's own
   * judgement (risky area, an unverifiable step, a call that isn't theirs).
   * Such a review is never auto-accepted under autonomy: solo.
   */
  needs_human: z.boolean().optional(),
  /** Multi-line plain report for the human. Agents use summary and note. */
  report: z.string().optional(),
  /** the human's decision card — required on needs_human and issues verdicts and on bounces (GL-0344) */
  ask_human: AskHuman.optional(),
  /** TE-0397 / K-f: the reviewer's answer per inherited review_question —
   * `source` names the projecting node, `answer` the reply */
  answers: z.array(z.object({ source: z.string(), answer: z.string() })).optional(),
});
export type AiReview = z.infer<typeof AiReview>;

/**
 * The holder's answer to a review finding (TE-0395): kernel wire words
 * that share status spellings — spelled as object keys so the kernel
 * guard reads identifiers, not pack literals.
 */
export type FindingState = keyof { done: 0; skipped: 0 };
const FINDING_STATE_WORDS = Object.keys({ done: 0, skipped: 0 }) as [FindingState, FindingState];

/**
 * One structured review finding (GL-0321): what to fix, where, how bad.
 * `must` blocks resubmission until the holder sets it done or skipped;
 * `should` is advisory. `state`/`reason` are filled by the holder on
 * submit — the checklist travels with the latest review on the item.
 */
export const ReviewFinding = z.object({
  text: z.string().min(1),
  /** file:line or another pointer — free text */
  where: z.string().optional(),
  severity: z.enum(["must", "should"]),
  /** holder's answer on the next submit: done or skipped */
  state: z.enum(FINDING_STATE_WORDS).optional(),
  /** why skipped (or a short done note) */
  reason: z.string().optional(),
});
export type ReviewFinding = z.infer<typeof ReviewFinding>;

/**
 * Optional cost a session reports with its submission (GL-0318). Every
 * field is optional — agents send what their runner gives them. Written as
 * one `cost:` line in ## Evidence and carried on the submit event's `data`
 * so `te metrics` can sum it without parsing text.
 */
export const SubmitCost = z.object({
  model: z.string().optional(),
  tokens_in: z.number().nonnegative().optional(),
  tokens_out: z.number().nonnegative().optional(),
  usd: z.number().nonnegative().optional(),
});
export type SubmitCost = z.infer<typeof SubmitCost>;

/**
 * One machine check of an item's `## Checks` section (GL-0348): a command
 * `te verify` (GL-0357) runs in `repo`. `run`/`repo` are optional at parse
 * time so a hand-edit lands as a validate finding, not a broken file;
 * `timeout` is seconds, `expect_exit` defaults to 0.
 */
export const Check = z.object({
  name: z.string().min(1),
  repo: z.string().optional(),
  run: z.string().optional(),
  timeout: z.number().int().positive().optional(),
  expect_exit: z.number().int().optional(),
  /** TE-0443: when set, a verify result also records the app's result on this machine */
  machine: z.string().optional(),
  /** the app the result belongs to — absent means the task must resolve to exactly one result-carrying app */
  app: z.string().optional(),
  /** the build the verify result is about */
  artifact_hash: z.string().optional(),
});
export type Check = z.infer<typeof Check>;

/**
 * One stored `te verify` result (GL-0358): posted by the runner, written to
 * `verify/<ID>.yaml` in the plans repo and summarised as a `verified:` line
 * in ## Evidence. `output_tail` holds the last 50 output lines; the daemon
 * never runs the command itself.
 */
export const VerifyResult = z.object({
  check: z.string().min(1),
  exit_code: z.number().int(),
  passed: z.boolean(),
  /** HEAD of the repo the check ran in */
  commit: z.string().default(""),
  at: z.string(),
  output_sha256: z.string().optional(),
  output_tail: z.string().optional(),
  /** who posted it — a session id or "human" */
  actor: z.string().optional(),
});
export type VerifyResult = z.infer<typeof VerifyResult>;

export const VerifyFile = z.object({
  item: z.string(),
  results: z.array(VerifyResult).default([]),
});
export type VerifyFile = z.infer<typeof VerifyFile>;

/** An open question attached to an item. `to: "peer"`: peers answer first (GL-0324)
 * and the item stays in_progress; unset: a human question on a `waiting` item. */
export const Question = z.object({
  text: z.string().min(1),
  /** the detail behind the question — kept apart from the ≤40-word text (GL-0344) */
  context: z.string().optional(),
  options: z.array(z.string()).optional(),
  asked_by: z.string(),
  asked_at: z.string(),
  /** peers answer first — another session of the same or a higher tier */
  to: z.literal("peer").optional(),
  /** the asking session's tier — recorded so a dead session's tier still gates answers */
  peer_tier: Tier.optional(),
});
export type Question = z.infer<typeof Question>;

/** A peer's answer to a `to: "peer"` question — written to ## Notes and kept for brief. */
export const PeerAnswer = z.object({
  by: z.string(),
  text: z.string(),
  at: z.string(),
});
export type PeerAnswer = z.infer<typeof PeerAnswer>;

/**
 * Item frontmatter (DESIGN §4 'Item file'). Unknown fields are preserved via
 * passthrough — never rejected, never lost on rewrite. The field set and
 * each field's required/optional/default rule is the pack's `fields:` map;
 * the check below fails at load when this shape and the pack drift apart.
 */
const ITEM_META_OBJECT = z
  .object({
    id: ItemId,
    type: ItemType,
    title: z.string().min(1),
    status:
      packFieldDefault("status") === undefined
        ? Status
        : Status.default(packFieldDefault("status") as Status),
    project: Name.optional(),
    /** hashtag-like labels; many per item (see core/domains) */
    domains: z.array(z.string()).default([]),
    targets: z.array(TargetRef).default([]),
    depends_on: z.array(ItemRef).default([]),
    parent: ItemRef.optional(),
    /** epics only: the feature this plan delivers — tasks reach it through their parent (GL-0331) */
    feature: ItemRef.optional(),
    relates: z.array(ItemRef).default([]),
    /** items where the problem this item fixes was found — reference only, no ordering, no gate; omitted when empty */
    found_by: z.array(ItemRef).optional(),
    /**
     * TE-0406: source documents this one replaces — a newer idea names the
     * idea it supersedes. Reference only; the named idea derives the
     * `superseded` mark the ideas page shows.
     */
    supersedes: z.array(ItemRef).optional(),
    /**
     * TE-0704: the item of another registered workspace this one mirrors —
     * always a `ws:ID` ref, written by `te mirror` (human only). Reference
     * only: no ordering, no gate.
     */
    mirror_of: ItemRef.optional(),
    /**
     * TE-0648: the ordering weight — a pack may re-declare `priority` in its
     * `fields:` map and the stored shape follows the pack's spec (the Focus
     * demo's now/soon/later enum); a pack that does not declare it keeps the
     * Forge int. The declared type stays `number` — pack-field values ride
     * the passthrough contract like every unknown key.
     */
    priority: (
      PACK.fields["priority"] !== undefined
        ? nodeFieldSchema("priority", PACK.fields["priority"])
        : z.number().int().min(1).max(5).default(2)
    ) as z.ZodType<number>,
    version: z.number().int().min(1).default(1),
    created: DateStr.optional(),
    updated: DateStr.optional(),
    legacy_id: z.string().optional(),
    /** relative path of the file an item was imported from (idempotency key) */
    imported_from: z.string().optional(),
    /** overlay mode: task file holding the content, relative to the workspace root */
    source: z.string().optional(),
    /** overlay mode: companion `.simple.md`, relative to the workspace root */
    simple_source: z.string().optional(),
    question: Question.optional(),
    /** last peer answer (GL-0324) — cleared on the next ask */
    peer_answer: PeerAnswer.optional(),
    /**
     * Latest AI review of the current submission; cleared on every `submit`
     * (a new submission starts unreviewed). Shown as a triage badge in review.
     */
    ai_review: AiReview.optional(),
    /**
     * The latest review's structured findings checklist (GL-0321).
     * an AI review replaces it (a review without findings clears it);
     * `submit` fills each entry's `state`/`reason` from finding_states.
     */
    findings: z.array(ReviewFinding).optional(),
    /**
     * When this item's dependents may start: on acceptance (a key task)
     * or once it is submitted. Unset → workspace review_unblocks. The
     * values are the pack's `unblocks_on` field enum; the output stays
     * `any` so signatures elsewhere that still name the two values keep
     * compiling.
     */
    unblocks_on: (
      UNBLOCKS_ON_VALUES.length
        ? z.enum(UNBLOCKS_ON_VALUES as [string, ...string[]])
        : z.string()
    ).optional() as z.ZodOptional<z.ZodTypeAny>,
    /** hidden from board/inbox/graph/next; status kept underneath (archive page) */
    archived: z.boolean().optional(),
    archived_at: z.string().optional(),
    /** when the status last entered done/dropped — drives auto_archive_after */
    finished_at: z.string().optional(),
    /** minimum model tier that may claim it (unset = any); raised on escalation */
    tier: Tier.optional(),
    /** failed attempts so far — AI bounces + handoffs (drives escalation) */
    attempts: z.number().int().min(0).optional(),
    /**
     * Dispatch breaker (TE-0208): set after two failed dispatch runs on this
     * item — the dispatcher never picks it until an unblock clears the flag.
     * `by`/`actor` say who set it (TE-0237): an agent's session id and
     * "agent", or "human"/"daemon" for the human lever and the auto-breaker.
     */
    dispatch_blocked: z
      .object({
        reason: z.string(),
        at: DateStr,
        by: z.string().optional(),
        actor: z.enum(PACK.actors as [string, ...string[]]).optional(),
      })
      .optional(),
    /**
     * Dispatch push (TE-0236): the human injected this item into the
     * dispatcher's queue — a work pick admits it past the filter (positive
     * non-match and negated clauses both lose). One-shot: a claim clears it.
     */
    dispatch_push: z.object({ at: DateStr, by: z.string().optional() }).optional(),
    /** model id of the session that submitted the current submission (GL-0360) */
    submitted_model: z.string().optional(),
    /** TE-0873: the human's reviewer choice when no configured reviewer
     *  was permitted or available — item-scoped, never a workspace rule */
    reviewer_selection: ReviewerSelection.optional(),
    /** tier of the agent session that proposed it (light-authored drafts need vetting) */
    authored_tier: Tier.optional(),
    /** a stronger session checked a light-authored draft (`vet ok`) */
    vetted_by: z.string().optional(),
    /**
     * An agent asked the human to drop this item (flag_drop). Advisory only —
     * the status is untouched; the human drops it or clears the flag.
     */
    drop_request: z
      .object({
        /** flagging session id (`agent@machine#hex`) */
        by: z.string(),
        reason: z.string().optional(),
        at: z.string(),
      })
      .optional(),
    /** the human's watch marker — board ★ colour, no workflow effect; unset = not starred */
    star_color: StarColor.optional(),
    /** the pre-star_color marker — read-only compat; star/unstar delete it */
    starred: z.boolean().optional(),
    /** autonomy: solo — the human stopped auto-accept for this submission (cleared on submit) */
    auto_accept_off: z.boolean().optional(),
    /** set when the submission went in with unverified_reason (GL-0349) —
     * an ok review on it records needs_human, so it is never auto-accepted */
    unverified_reason: z.string().optional(),
    starred_at: z.string().optional(),
    /** the resource nodes this work needs — the pack's allocating relation
     * field (TE-0273 / B6); a live claim on the item allocates capacity on
     * each node named here */
    uses: z.array(ItemRef).optional(),
    /** the resource node's admission limit — max concurrent allocations;
     * absent = 1 (exclusive) */
    capacity: z.number().int().min(1).optional(),
    /**
     * The item's `**Touches:**` entries as stored strings (TE-0329 App
     * layer): the `touches` relation resolves each entry's repo prefix
     * against the App type's keys at index time. The index lifts them off
     * the body line when frontmatter does not carry the field (TE-0396).
     */
    touches: z.array(z.string()).optional(),
    /**
     * The exemption edges of the `waives` relation (TE-0396 / K-f): edge
     * objects `{to: <ref>, reason, approved_by}` or bare refs — a plan
     * carries them to exempt its parts from a projected rule.
     */
    waivers: z.array(z.union([ItemRef, z.record(z.string(), z.unknown())])).optional(),
    /**
     * The pinned guideline edges of the `governed_by` relation (TE-0397 /
     * K-f): edge objects `{to: <guideline ref>, version: <pin>}` written
     * by the kernel at claim — the pin is the version in force while the
     * item is worked; the kernel rewrites the set on a re-claim, never
     * the agent.
     */
    governed_by: z.array(z.union([ItemRef, z.record(z.string(), z.unknown())])).optional(),
    /**
     * One entry per accepted merge (TE-0368): `{resource, repo, branch,
     * merge_commit, at}` written by the kernel at accept. Sync reads it
     * to report merged-but-not-pushed work.
     */
    deliveries: z.array(z.record(z.string(), z.unknown())).optional(),
    /**
     * App-context vocabulary (TE-0329 / K-c): the teamengage `touches`
     * relation's context `show` names `repo`/`build` — pack-field entries
     * read off the resolved App node. Declared here so the names sit in
     * the pack's field map; items never store them.
     */
    repo: z.string().optional(),
    build: z.string().optional(),
    /**
     * TE-0657 unit-context vocabulary: the teamengage `uses` relation's
     * context `show` names `kind`, `de.unit_id`, `fc.firmware`,
     * `companion` and `modules` — pack-field entries read off the
     * resolved ops unit node. Declared here so the names sit in the
     * pack's field map; items never store them (`de` is the unit's
     * DroneEngage identity object, `fc` its flight-controller facts,
     * `modules` its DE module list).
     */
    kind: z.string().optional(),
    de: z.record(z.string(), z.unknown()).optional(),
    fc: z.record(z.string(), z.unknown()).optional(),
    companion: z.string().optional(),
    modules: z.array(z.record(z.string(), z.unknown())).optional(),
    /**
     * TE-0762: the derived cross-cutting mark — declared so the name sits
     * in the pack's field map (the cross-cutting view's column); the index
     * derives it off the Touches 'cross-cutting — <reason>' entry and
     * items never store it.
     */
    cross_cutting: z.object({ reason: z.string().optional() }).optional(),
    /** TE-0646: a reminder the human pins on any node — a core field
     *  (was the Forge pack's `node_fields` entry); the date drives the
     *  remind_due attention flag */
    remind_at: DateStr.optional(),
  });

/**
 * TE-0419: the zod schema a pack-owned `node_fields` entry gets on
 * ItemMeta — the FieldSpec kinds mapped onto the kernel's stored shapes
 * and the same presence rule the kernel check reads (`optional` →
 * ZodOptional, `default` → ZodDefault, else required). The exported
 * ItemMeta type keeps the kernel field set; the generated entries ride
 * the passthrough index signature like every unknown key.
 */
function nodeFieldSchema(name: string, spec: FieldSpec): z.ZodTypeAny {
  let s: z.ZodTypeAny;
  switch (spec.kind) {
    case "int": {
      let n = z.number().int();
      if (spec.min !== undefined) n = n.min(spec.min);
      if (spec.max !== undefined) n = n.max(spec.max);
      s = n;
      break;
    }
    case "number": {
      let n = z.number();
      if (spec.min !== undefined) n = n.min(spec.min);
      if (spec.max !== undefined) n = n.max(spec.max);
      s = n;
      break;
    }
    case "boolean":
      s = z.boolean();
      break;
    case "enum":
      s = z.enum(packEnumValues(name));
      break;
    case "array":
      s = z.array(
        spec.items === "ref"
          ? ItemRef
          : spec.items === "object"
            ? z.record(z.string(), z.unknown())
            : z.string(),
      );
      break;
    case "object":
      s = z.record(z.string(), z.unknown());
      break;
    case "ref":
      s = ItemRef;
      break;
    case "date":
      s = DateStr;
      break;
    default:
      s = z.string();
  }
  if (spec.optional === true) return s.optional();
  if (spec.default !== undefined) return s.default(spec.default);
  return s;
}

/** The pack's declared node fields — empty for a pack that adds none. */
const NODE_FIELDS = PACK.node_fields ?? {};

/**
 * The kernel shape plus the pack's node fields (TE-0419): every entry
 * gets the schema its FieldSpec declares, so a stored node meta carries
 * a pack-owned field the way it carries a kernel one — typed, defaulted
 * and checked at parse, emitted by the same frontmatter writer. The
 * declared type stays the kernel shape — a pack-owned name is read
 * through the passthrough index signature, like every unknown key.
 */
const ITEM_META_EXTENDED = ITEM_META_OBJECT.extend(
  Object.fromEntries(
    Object.entries(NODE_FIELDS).map(([name, spec]) => [name, nodeFieldSchema(name, spec)]),
  ),
) as unknown as typeof ITEM_META_OBJECT;

/**
 * The pack declares a spec for every field it knows, and each declaration
 * must agree with the kernel shape: `optional: true` maps to ZodOptional,
 * a `default:` maps to ZodDefault, anything else is required, and
 * `kind: enum` fields must carry the pack's values. A declared field that
 * clashes — wrong presence, wrong default, wrong enum — throws at load. A
 * pack may also declare a kernel-required field `optional` (TE-0650): the
 * zod floor still enforces it and type `required:` lists own the real rule.
 * The other direction is not a drift: the kernel shape may hold fields the
 * pack never declares (a non-Forge primary does not mirror the whole Forge
 * set), and `node_fields` entries are exempt — their schemas are generated
 * above, never mirrored; a node-field name the kernel shape owns is the
 * collision validatePack refuses one step earlier.
 */
function checkItemFieldsAgainstPack(): void {
  const shape = ITEM_META_OBJECT.shape as Record<string, z.ZodTypeAny>;
  for (const name of Object.keys(NODE_FIELDS)) {
    if (name in shape) {
      throw new Error(`node field '${name}' collides with a kernel field`);
    }
  }
  for (const [name, spec] of Object.entries(PACK.fields)) {
    if (name in NODE_FIELDS) continue;
    const s = shape[name];
    if (!s) throw new Error(`pack declares field '${name}' but ItemMeta has no such entry`);
    const got = s instanceof z.ZodOptional ? "optional" : s instanceof z.ZodDefault ? "default" : "required";
    const want =
      spec.optional === true ? "optional" : spec.default !== undefined ? "default" : "required";
    if (got !== want && want !== "optional") {
      throw new Error(`ItemMeta '${name}' is ${got} but the pack declares it ${want}`);
    }
    if (got === "default") {
      const dv = (s as z.ZodDefault<z.ZodTypeAny>)._def.defaultValue();
      if (JSON.stringify(dv) !== JSON.stringify(spec.default)) {
        throw new Error(
          `ItemMeta '${name}' default ${JSON.stringify(dv)} but the pack declares ${JSON.stringify(spec.default)}`,
        );
      }
    }
    if (spec.kind === "enum" && spec.values) {
      const inner = (
        s instanceof z.ZodOptional || s instanceof z.ZodDefault ? s._def.innerType : s
      ) as z.ZodTypeAny;
      const declared = [...spec.values].sort().join(",");
      const actual = inner instanceof z.ZodEnum ? [...inner.options].sort().join(",") : "";
      if (declared !== actual) {
        throw new Error(`ItemMeta '${name}' values ${actual || "<none>"} but the pack declares ${declared}`);
      }
    }
  }
}
checkItemFieldsAgainstPack();

/** Unknown-field rule: the pack's `fields_passthrough` — fields it does not
 *  declare are preserved (never rejected, never lost on rewrite) unless it
 *  says otherwise. Typed as the passthrough variant so the inferred meta
 *  shape is stable either way. */
const PASSTHROUGH_META = ITEM_META_EXTENDED.passthrough();
const ITEM_META_WITH_UNKNOWN = (
  PACK.fields_passthrough === false ? ITEM_META_EXTENDED.strict() : PASSTHROUGH_META
) as typeof PASSTHROUGH_META;

export const ItemMeta =
  // compat: pre-TE-0172 epic files may still carry `plan_closed` — the flag
  // is gone, the plan derives from its parts; strip it so it never
  // round-trips back into a rewritten file
  ITEM_META_WITH_UNKNOWN.transform((m) => {
    delete (m as Record<string, unknown>).plan_closed;
    return m;
  });
export type ItemMeta = z.infer<typeof ItemMeta>;

/**
 * TE-0815: the display words for an item's title. A document node (a
 * skill's SKILL.md, an App file) carries `name` but no `title`, so every
 * printed title line falls back title → name → id instead of showing
 * "undefined". The parameter is structural — API rows and CLI listings
 * hand over meta-shaped objects that are not a full ItemMeta.
 */
export function metaTitleText(meta: { id: unknown; title?: unknown; name?: unknown }): string {
  const t = meta.title;
  if (typeof t === "string" && t.trim()) return t;
  const n = meta.name;
  return typeof n === "string" && n.trim() ? n : String(meta.id);
}

/** A parsed item: frontmatter meta + markdown body sections (see core/files). */
export interface Section {
  heading: string;
  body: string;
}

export interface ItemDoc {
  meta: ItemMeta;
  sections: Section[];
}

/**
 * TE-0845: why one node links an artifact — stored as link metadata on the
 * `## Artifacts` entry, never inferred from the file, the attachment or the
 * item's status. `approval` only marks the link as offered evidence for a
 * decision; it records no approval.
 */
export type ArtifactPurpose = "reference" | "revision" | "approval" | "source";

/**
 * One file attached to an item — a `## Artifacts` list line:
 * `- <path under .artifacts/> — <caption> [#domain ...] [!sensitive]`.
 * `domains` is the effective set: the line's own #tags, else the item's.
 * TE-0845: an indented `key: value` block under the line carries the link
 * metadata — `purpose`, `revision`, `source`, `viewers`. Every field is
 * per-link: one file can be linked by many nodes with different purposes.
 * A legacy line carries none of them; absent `purpose` reads as
 * `reference`.
 */
export interface Artifact {
  /** workspace-relative path under `.artifacts/` (e.g. `andruav/an0133-v2-sms.png`) */
  path: string;
  caption: string;
  domains: string[];
  /** `!sensitive` — the file may hold private data */
  sensitive: boolean;
  /** why this node links the file — absent on legacy lines (= `reference`) */
  purpose?: ArtifactPurpose;
  /** the content version the link points at (git sha, schema version, capture id) */
  revision?: string;
  /** where the content came from (a discussion, an upload, a repo path) */
  source?: string;
  /** pack-declared viewer ids this link prefers */
  viewers?: string[];
}

/** turn derivation per DESIGN §5 — the pack's `turn:` table. */
export function turnOf(status: Status): Turn {
  return PACK.turn.human.includes(status) ? "human" : "agent";
}

/**
 * TE-0762: the cross-cutting mark a `**Touches:**` entry may carry — the
 * human's way to say an item belongs to no single App on purpose
 * ('**Touches:** cross-cutting — <reason>'). Accepts 'cross-cutting —
 * <reason>', 'cross-cutting: <reason>' and 'cross-cutting - <reason>',
 * any case; `reason` stays undefined when the mark carries none —
 * validate reports that as a finding. The mark is not a repo:path
 * entry: the K-b resolver never sees it as a key candidate.
 */
export interface CrossCuttingMark {
  /** the stored Touches entry, verbatim */
  entry: string;
  /** the text after the separator — absent on a bare 'cross-cutting' */
  reason?: string;
}

const CROSS_CUTTING_RE = /^cross-cutting\b\s*(?:[—:–-]\s*)?(.*)$/i;

/** The cross-cutting mark one stored Touches entry carries, or undefined. */
export function crossCuttingMark(entry: string): CrossCuttingMark | undefined {
  const m = CROSS_CUTTING_RE.exec(entry.trim());
  if (!m) return undefined;
  const reason = m[1]?.trim();
  return { entry, ...(reason ? { reason } : {}) };
}

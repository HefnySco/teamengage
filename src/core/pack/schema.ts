import { z } from "zod";

/**
 * The pack schema (TE-0268 / B1): the shape of src/packs/teamengage/pack.yaml
 * on the SE-0073 model — node types, the five-phase lifecycle, stored
 * statuses, the transition table with actor gates, flags and typed fields.
 * Written new for the kernel; no file here is copied from strategy-engage.
 */

/**
 * The fixed lifecycle (SE-0073): every pack maps its statuses onto a subset
 * of these phases. `closed` is the one phase for dropped/archived/deleted —
 * the status keeps the reason in `closed_as`.
 */
export const KERNEL_PHASES = [
  "draft",
  "ready",
  "in_progress",
  "in_review",
  "done",
  "closed",
] as const;
export type KernelPhase = (typeof KERNEL_PHASES)[number];

/** Flag annotations a status may carry — flags on a phase, never phases. */
export const STATUS_FLAGS = ["pauses", "awaiting"] as const;

/**
 * Actor gates the transition table may name — who may fire the action.
 * `holder*` gates need the item's claim (an agent must be the holder; a
 * human needs only that a claim exists); `peer_reviewer` is an agent that
 * is not the holder; `reviewer_or_human` adds the human's send-back.
 */
export const GATES = [
  "any",
  "human",
  "agent",
  "daemon",
  "human_or_daemon",
  "agent_or_human",
  "holder",
  "holder_or_daemon",
  "holder_agent",
  "agent_holder_or_human_daemon",
  "peer_reviewer",
  "reviewer_or_human",
  "unit_approver",
] as const;
export type Gate = (typeof GATES)[number];

/**
 * The actor kinds a pack may declare under `actors:` (TE-0385 / K4) —
 * kernel vocabulary, like gates and conditions: the Actor model's `kind`
 * and the pack's `actors:` list both draw from it.
 */
export const ACTOR_KINDS = ["agent", "human", "daemon"] as const;

/**
 * Named preconditions a transition may require beyond the status and the
 * actor — the CODE vocabulary: context the state machine reads in its
 * HOLDS table (a claim, the verdict on the action, the action's own
 * payload). A `when` row may also name a condition the pack declares
 * under `conditions:` — a field-only rule on the node's own stored
 * fields (TE-0309 / K2); validatePack resolves every `when` name to one
 * or the other.
 */
export const CONDITIONS = [
  "deps_done",
  "unclaimed",
  "claimed",
  "takeover_flagged",
  "takeover_dead_holder",
  "attempts_left",
  "peer_question",
  "verdict_ok",
  "verdict_issues",
  "not_same_star_color",
  "app_linked",
] as const;
export type Condition = (typeof CONDITIONS)[number];

/**
 * TE-0628: the kernel rank rules a pack may list under `now:` — the
 * human next-pick's ordered vocabulary. `overdue`/`due_today` read the
 * same-named date-driven flags (or a `due` field); `waiting_on_me_oldest`
 * reads the awaiting flag with no other person named in `for`;
 * `fits_minutes` reads the item's `size`; `parked_started` reads a
 * started mark on a parked/pre-work status; `age` is the oldest-first
 * fallback. TE-0648 adds `priority` (the pack's enum order ranks first —
 * a number priority keeps the kernel ordering), `start_on` (an item whose
 * named start date is still ahead is not picked) and the `deps_open`
 * eligibility the caller supplies per candidate.
 */
export const NOW_RULES = [
  "priority",
  "start_on",
  "overdue",
  "due_today",
  "waiting_on_me_oldest",
  "fits_minutes",
  "parked_started",
  "age",
] as const;
export type NowRule = (typeof NOW_RULES)[number];

/**
 * TE-0699: the kernel rank rules a pack may list under `reply:` — the
 * reply queue's ordered vocabulary for conversations that need an answer
 * (`state: needs_reply`). `reply_overdue`/`reply_due_today` read the
 * conversation's `reply_by` date, `person_weight` the resolved
 * participants' `weight`, `blocks_my_item` the open items that name the
 * conversation, and `wait_age` the time the reply has been owed.
 */
export const REPLY_RULES = [
  "reply_overdue",
  "reply_due_today",
  "person_weight",
  "blocks_my_item",
  "wait_age",
] as const;
export type ReplyRule = (typeof REPLY_RULES)[number];

/**
 * One clause of a declared field condition (TE-0309 / K2): `field` names
 * the node's stored field — a dotted path walks an object field — and the
 * clause carries exactly one operator: `present` (the field carries a
 * truthy value), `absent` (it does not), `equals` (strict ===) or `in`
 * (strict member of the list). A clause reads the node's own fields only
 * — Markov-only: no actor, no claim, no clock, no other node, no history.
 */
const CONDITION_OPERATORS = {
  /** the value carries a truthy value */
  present: z.literal(true).optional(),
  /** the value carries no truthy value (unset, null, false, 0, "") */
  absent: z.literal(true).optional(),
  /** the value is exactly this (strict ===) */
  equals: z.unknown().optional(),
  /** the value is one of these (strict ===) */
  in: z.array(z.unknown()).min(1).optional(),
};

/** Actor data a condition gate may read (TE-0475 / K9-2). */
const ActorConditionClause = z
  .object({
    /** the Actor field read — kind, machine, tier, role or a passthrough field */
    field: z.string().min(1),
    ...CONDITION_OPERATORS,
  })
  .strict();

/** A field read across a declared relation (TE-0475 / K9-2). */
const AcrossConditionClause = z
  .object({
    /** the declared relation whose edge target supplies the value */
    relation: z.string().min(1),
    /** select the first edge target on one of these statuses; absent = the first edge */
    select: z
      .object({ first_status_in: z.array(z.string().min(1)).min(1) })
      .strict()
      .optional(),
    /** the target node's field read — a dotted path walks an object field */
    field: z.string().min(1),
    ...CONDITION_OPERATORS,
  })
  .strict();

const FieldConditionClause = z
  .object({
    /** the node's stored field — a dotted path walks an object field */
    field: z.string().min(1).optional(),
    /** read actor data instead of a node field */
    actor: ActorConditionClause.optional(),
    /** the writer-machine field that must equal the actor's machine; true means the machine field */
    writer_machine: z.union([z.literal(true), z.string().min(1)]).optional(),
    /** read a field across a declared relation */
    across: AcrossConditionClause.optional(),
    ...CONDITION_OPERATORS,
  })
  .strict();

/**
 * A declared `when` condition: one clause, or `{any: […]}` to OR several
 * (a rule like "starred = a colour OR the legacy flag").
 */
export const FieldConditionSpec = z.union([
  FieldConditionClause,
  z
    .object({
      any: z.array(FieldConditionClause).min(2),
    })
    .strict(),
]);
export type FieldConditionClause = z.infer<typeof FieldConditionClause>;
export type FieldConditionSpec = z.infer<typeof FieldConditionSpec>;
export type PackConditions = Record<string, FieldConditionSpec>;

/**
 * Derived facets an `effect: none` relation may feed (TE-0271 / B4) —
 * the IndexedItem field the edge's reverse roll-up produces. Kernel
 * vocabulary, like gates and conditions: the pack names which derived
 * facet each reference edge feeds.
 */
export const DERIVED_FACETS = ["idea_state", "found_here", "feature_plans"] as const;
export type DerivedFacet = (typeof DERIVED_FACETS)[number];

/**
 * TE-0656 / D-0044: the kernel condition names a type's `derived_status`
 * map keys on — the classes the index's derive pass produces for a
 * source document (empty/open/finished) or a container (all four).
 * Kernel vocabulary, like gates and conditions: the pack maps each
 * class to the state name its surfaces show.
 */
export const DERIVED_STATUS_CONDITIONS = ["empty", "open", "moving", "finished"] as const;
export type DerivedStatusCondition = (typeof DERIVED_STATUS_CONDITIONS)[number];

/**
 * Record ids the kernel stores on the synced side of the storage contract
 * (TE-0305 / K1, SC-13): a pack may not mark one `local` — the store could
 * not keep that promise. Kernel vocabulary, like gates and conditions.
 * Covers the streams both shipped packs declare synced: the item-body
 * streams and per-key files of the teamengage pack (verify/<ID>.yaml for
 * "verify") and the ops pack's synced records — "step_output" (the tail +
 * sha256 inside ops/jobs/<machine>/<id>.yaml), "job_trans"
 * (machines/<id>.machine.trans.md) and "note" (machines/, ops/*.notes.md).
 */
/**
 * A kernel word that shares a pack spelling — spelled as an object key
 * so the kernel guard reads an identifier, not a pack literal (TE-0395).
 * The runtime value is the key's spelling; the type keeps the literal.
 */
const kernelWord = <T extends string>(o: Record<T, 0>): T => Object.keys(o)[0] as T;

export const KERNEL_SYNCED_RECORDS = [
  "event",
  "log",
  kernelWord({ review: 0 }),
  "handoff",
  "decision",
  "message",
  "verify",
  "step_output",
  "job_trans",
  "note",
] as const;

/** What a child edge links: `same_type` is a node's sub-node of its own
 *  type (sub-tasks, sub-plans); `container` is a container's parts
 *  (plan → task). */
export const CHILD_KINDS = ["same_type", "container"] as const;
export type ChildKind = (typeof CHILD_KINDS)[number];

/**
 * The class a node type belongs to (TE-0537 / SV1): `entity` is reference
 * data — a branch, a person, an asset, a site — with no work lifecycle;
 * `container` rolls its state up from the nodes under it; `work` runs the
 * full claim → submit → review → accept machine; `record` is a captured
 * document. A type that declares no `class` derives one from its flags at
 * pack load, so every pack written before the class existed loads
 * unchanged.
 */
export const TYPE_CLASSES = ["entity", "container", "work", "record"] as const;
export type TypeClass = (typeof TYPE_CLASSES)[number];

/**
 * A discussion document's distilled layer — the fixed `## ` sections, in
 * template order (TE-0156). The kernel owns the names: the renderer
 * emits them for a discuss kind and the record/brief readers find them.
 */
export const DISCUSSION_SECTIONS = [
  "Participants",
  "Context",
  "Key points",
  "Decisions reached",
  "Open questions",
  "Guidelines",
  "Actions",
] as const;

/**
 * TE-0422: every `## ` head the kernel's document template or the state
 * machine owns — the template's fixed heads plus the distilled
 * discussion layer and the submit-time `For the human`/`Walkthrough`/
 * `Actions` writes. A type's declared `sections:` naming one (any case)
 * is refused: the kernel already writes it, or a record stream owns it.
 */
export const KERNEL_NODE_SECTIONS = [
  "Summary",
  "Simple",
  "Acceptance",
  "Checks",
  "Artifacts",
  "Notes",
  "Thoughts",
  "For the human",
  "Walkthrough",
  ...DISCUSSION_SECTIONS,
] as const;

const StatusName = z.string().min(1);

/**
 * A user-facing display string (TE-0506): either the plain text or the
 * localized English/Arabic pair. The object form is strict — a missing
 * language, a non-string value or an extra key fails the pack loader.
 */
export const LocalizedText = z.union([
  z.string(),
  z
    .object({
      en: z.string(),
      ar: z.string(),
    })
    .strict(),
]);
export type LocalizedText = z.infer<typeof LocalizedText>;

/**
 * TE-0394 / K6 (gap 1 in docs/KERNEL-SURFACES.md): display data a UI
 * surface reads instead of hard-coding a label, colour or icon per
 * status. `label` is the text the surface prints (default: the id);
 * `color` is a UI colour token the surface maps to its own classes;
 * `icon` names a glyph in the surface's icon registry.
 */
const StatusDisplaySpec = z.object({
  /** the UI text — a badge, a filter option, a part label (default: the id) */
  label: LocalizedText.optional(),
  /** a UI colour token — the surface owns the class it maps to */
  color: z.string().optional(),
  /** the surface's icon-registry name for this status */
  icon: z.string().optional(),
});

const StatusSpec = z.object({
  id: StatusName,
  /** the SE-0073 phase this stored status belongs to */
  phase: z.string().min(1),
  flag: z.enum(STATUS_FLAGS).optional(),
  terminal: z.boolean().optional(),
  /** closed-phase statuses keep the reason: dropped | archived | deleted */
  closed_as: z.string().optional(),
  /** TE-0394 / K6: UI display data — label, colour token, icon */
  display: StatusDisplaySpec.optional(),
});

/** `any` | `non_terminal` | `terminal` | [list] | {not: [list]} */
const FromSpec = z.union([
  z.literal("any"),
  z.literal("non_terminal"),
  z.literal("terminal"),
  z.array(StatusName).min(1),
  z.object({ not: z.array(StatusName).min(1) }),
]);

/**
 * TE-0278 (B7): presentation hints a transition row may carry for the web
 * action bar — the kernel ignores them entirely (availableActions copies
 * them through on the governing row's answer). `types` scopes a hint to
 * node types; a row whose `ui` is a list draws one control per entry that
 * covers the item's type (a send-back row can carry a plain reject and a
 * reject-and-release side by side). Unknown keys fail the pack loader.
 */
const TransitionUi = z
  .object({
    /** the button's tooltip — the action in words */
    label: LocalizedText.optional(),
    /** names the icon the web UI draws (its icon registry owns the glyph) */
    icon: z.string().optional(),
    /** the bar cluster the button joins — the UI orders clusters, not rows */
    group: z.string().optional(),
    /** the bootstrap button variant (primary, outline-danger, …) */
    variant: z.string().optional(),
    /** only these node types draw the control — a list, or {not: [list]} */
    types: z
      .union([z.array(z.string().min(1)), z.object({ not: z.array(z.string().min(1)) })])
      .optional(),
    /** only in these statuses — a list, or {not: [list]} (display scope, not a rule) */
    statuses: z
      .union([z.array(z.string().min(1)), z.object({ not: z.array(z.string().min(1)) })])
      .optional(),
    /** draw only on claimed (true) or unclaimed (false) items */
    claimed: z.boolean().optional(),
    /** draw only on archived (true) or unarchived (false) items */
    archived: z.boolean().optional(),
    /** draw the control disabled (with the refusal reason) when the call is refused */
    refused: z.boolean().optional(),
    /** the click asks for confirmation first — string = the dialog message */
    confirm: z
      .union([
        z.string(),
        z.object({
          title: z.string().optional(),
          message: z.string(),
          ok: z.string().optional(),
          danger: z.boolean().optional(),
        }),
      ])
      .optional(),
    /** the click prompts for a value first — `field` names the body key it fills */
    prompt: z
      .union([
        z.string(),
        z.object({ title: z.string(), label: z.string().optional(), field: z.string().optional() }),
      ])
      .optional(),
    /** extra body fields the click posts verbatim (reject's {release: true}) */
    body: z.record(z.unknown()).optional(),
    /** a named control — the UI may special-case it (the dispatch review lever) */
    name: z.string().optional(),
  })
  .strict();

const TransitionSpec = z.object({
  action: z.string().min(1),
  from: FromSpec,
  /** absent = the status is untouched; a list = every reachable target */
  to: z.union([StatusName, z.array(StatusName).min(1)]).optional(),
  by: z.enum(GATES),
  /** TE-0541 / SV5: `by: unit_approver` names the relation whose effective
   *  value — the node's own refs, or the inherited set an `inherits_down`
   *  relation computes — resolves to the org units allowed to approve.
   *  Each unit node's `approvers` field lists the persons; the human picks
   *  one (`--as <person>`) and the transition records `approved_by`. A node
   *  with no effective unit falls back to plain human approval. */
  unit: z.string().min(1).optional(),
  /** named preconditions — a kernel CONDITION or a pack-declared
   *  `conditions:` name; validatePack resolves each one */
  when: z.array(z.string().min(1)).optional(),
  /** the daemon sweep performs this row once its `when` conditions hold —
   *  daemon-gated rows only, never an unconditional loop (TE-0456) */
  auto: z.boolean().optional(),
  /** when set, only these node types take this path */
  types: z.array(z.string().min(1)).optional(),
  note: z.string().optional(),
  /** UI hints for the action bar (TE-0278) — ignored by the kernel */
  ui: z.union([TransitionUi, z.array(TransitionUi)]).optional(),
});

/**
 * TE-0390 / K6 (gap 1 in docs/KERNEL-SURFACES.md): display data a UI
 * surface reads instead of hard-coding a label, colour or kind bucket
 * per type/status. The kernel resolves it through typeSpec()/statusSpec()
 * like every other spec; a type without it falls back to the surface's
 * own default. `kind` is the first slice the consumers need — the UI
 * kind bucket an item renders as (plan, task, idea, discuss, feature,
 * bug); label/colour/icon land as their surfaces need them.
 */
const TypeDisplaySpec = StatusDisplaySpec.extend({
  /** the UI kind bucket the type renders as — icon set, graph label, file prefix */
  kind: z.string().optional(),
});

/**
 * The document form a `files:` glob carries (TE-0474 / K9-1). Absent means
 * markdown frontmatter plus body sections — the TE-0325 form. `yaml` reads
 * the whole file as one YAML mapping and no body. `id` names the metadata
 * field that supplies the node id when `id` itself is absent (a playbook's
 * `name`); `id_case` converts a derived or stored id; `sha256` names the
 * node field the index fills from the file bytes. The file text is never
 * rewritten.
 */
const DocumentSpec = z
  .object({
    form: z.enum(["markdown", "yaml"]).default("markdown"),
    /** metadata field used as the node id when `id` is absent */
    id: z.string().min(1).optional(),
    /** case conversion applied to the node id — input is converted, never refused */
    id_case: z.enum(["kebab"]).optional(),
    /** node field the index derives from the file bytes */
    sha256: z.string().min(1).optional(),
    /** write path template for mutable document nodes — {field} expands from node data */
    path: z.string().min(1).optional(),
    /** TE-0817: the document's whole lifecycle is one frontmatter `status:`
     *  line — a transition writes only that line and every other byte of
     *  the file survives (comments, key order, folded values, body). Any
     *  other meta change a transition would make is refused, and no other
     *  write path may touch the file. Markdown form only. */
    status_line: z.boolean().optional(),
  })
  .strict();
export type DocumentSpec = z.infer<typeof DocumentSpec>;

/**
 * A node collection inside workspace.yaml (TE-0474 / K9-1): `key` names
 * the top-level mapping whose entries become one node each. The entry key
 * is the node id and the entry mapping its fields. The workspace file is
 * configuration data — runtime state never writes there.
 */
const WorkspaceCollectionSpec = z
  .object({
    key: z.string().min(1),
  })
  .strict();
export type WorkspaceCollectionSpec = z.infer<typeof WorkspaceCollectionSpec>;

/** A member condition a validation rule applies to entries of an object list. */
const ValidationWhenSpec = z
  .object({
    member: z.string().min(1),
    equals: z.string().optional(),
    in: z.array(z.string().min(1)).min(1).optional(),
    /** value an absent member reads as — document defaults stay validation semantics */
    default: z.string().optional(),
  })
  .strict();
export type ValidationWhenSpec = z.infer<typeof ValidationWhenSpec>;

/**
 * Pack-driven semantic validation (TE-0474 / K9-1). Each rule is a small
 * generic graph/shape check; the pack owns the type names, values and
 * message text. Rules report findings — they never rewrite stored data.
 */
const ValidationRuleSpec = z
  .object({
    rule: z.enum([
      "unique_node",
      "unique_member",
      "required_member",
      "forbidden_member",
      "field_in",
      "member_in",
      "field_ref",
      "member_ref",
      "field_value_in_members",
      "object_keys",
      "object_value_forbidden_pattern",
      "regex_capture_groups",
      "ref_member",
      "edge_member",
      "unique_field",
      "unique_target",
    ]),
    /** the node field the rule reads */
    field: z.string().min(1).optional(),
    /** object-list member the rule reads — on an object field, a subkey */
    member: z.string().min(1).optional(),
    /** field_ref only: admit a ref naming a node of any listed type —
     *  `type` or `pack:type` entries, checked in order */
    types: z.array(z.string().min(1)).min(1).optional(),
    /** object list whose member values a scalar field must name */
    list: z.string().min(1).optional(),
    /** member inside that list */
    list_member: z.string().min(1).optional(),
    /** scalar field holding the referenced node */
    ref_field: z.string().min(1).optional(),
    /** referenced node type — `type` or `pack:type` */
    type: z.string().min(1).optional(),
    values: z.array(z.string().min(1)).min(1).optional(),
    keys: z.array(z.string().min(1)).min(1).optional(),
    pattern: z.string().min(1).optional(),
    capture_groups: z.number().int().min(0).optional(),
    /** delimiter splitting a compound reference (`machine/app`) */
    delimiter: z.string().min(1).optional(),
    /** convert a reference before lookup */
    convert: z.enum(["kebab"]).optional(),
    when: ValidationWhenSpec.optional(),
    severity: z.enum(["error", "warning", "info"]).optional(),
    /** finding kind; absent = `<pack>_<type>` */
    kind: z.string().min(1).optional(),
    message: z.string().min(1),
    /** edge_member only: message when the machine part names no node */
    machine_message: z.string().min(1).optional(),
    /** edge_member only: message when the part after the delimiter names no list member */
    app_message: z.string().min(1).optional(),
    /** edge_member only: warn when a matching entry has no delimiter part */
    required_message: z.string().min(1).optional(),
    required_severity: z.enum(["error", "warning", "info"]).optional(),
  })
  .strict();
export type ValidationRuleSpec = z.infer<typeof ValidationRuleSpec>;

/**
 * TE-0662 / TE-0661: the pack-declared item layout — where a type's
 * fields show on the item page and how they look. Level 1 only: pack
 * data, no pack HTML, no pack JS. `header` entries draw as chips beside
 * the title, `strip` entries as one band under it, and each `sections`
 * entry folds like the kernel's own Notes/Thoughts sections.
 */
export const LAYOUT_WIDGETS = [
  "chip",
  "date",
  "range",
  "text",
  "markdown",
  "link",
  "tags",
  "check",
  "ref",
] as const;
export type LayoutWidget = (typeof LAYOUT_WIDGETS)[number];

/** the tone names a layout entry may map a value to */
export const LAYOUT_TONES = ["danger", "warning", "success", "accent", "muted"] as const;
export type LayoutTone = (typeof LAYOUT_TONES)[number];

/** the date-position keys a date or range entry's `tone` may declare */
export const LAYOUT_DATE_KEYS = ["overdue", "today", "soon", "future"] as const;

/**
 * TE-0665 / TE-0661: the kernel blocks a layout may place — the fixed
 * parts of the item page. `layout.blocks` orders the blocks drawn above
 * the sections, `layout.sections` may name the section blocks directly,
 * and a `{block}` entry places one anywhere a layout entry is allowed.
 */
export const LAYOUT_BLOCKS = [
  "review",
  "dispatch_badge",
  "claim",
  "deps",
  "body",
  "notes",
  "thoughts",
  "history",
  "dependencies",
  "lessons",
] as const;
export type LayoutBlock = (typeof LAYOUT_BLOCKS)[number];

/** the kernel blocks `layout.sections` may name as a bare section id */
export const LAYOUT_SECTION_BLOCKS = [
  "notes",
  "thoughts",
  "history",
  "dependencies",
  "lessons",
] as const;
export type LayoutSectionBlock = (typeof LAYOUT_SECTION_BLOCKS)[number];

/** the body block's task-text tabs */
export const LAYOUT_TABS = ["simple", "technical", "walkthrough", "evidence"] as const;
export type LayoutTab = (typeof LAYOUT_TABS)[number];

/** the section ids the kernel's own item page already owns — a pack
 *  layout section may never take one */
export const LAYOUT_KERNEL_SECTIONS = [
  "notes",
  "thoughts",
  "history",
  "dependencies",
  "lessons",
  "details",
] as const;

/**
 * One placed field or kernel block: a bare field name (the widget is
 * inferred from the field kind) or an object. `field` names one pack
 * field; `fields` names the two date fields a `range` widget reads;
 * `block` names one kernel block — one of the three, never two. `widget`
 * picks the renderer; absent, the kind's canonical widget applies.
 * `relative` renders a date as a distance from today (date fields only).
 * `tone` maps a value — an enum/boolean value, or a date position
 * (overdue/today/soon/future) — to a theme tone.
 */
const LayoutEntrySpec = z.union([
  z.string().min(1),
  z
    .object({
      field: z.string().min(1).optional(),
      fields: z.array(z.string().min(1)).min(2).max(2).optional(),
      block: z.string().min(1).optional(),
      widget: z.enum(LAYOUT_WIDGETS).optional(),
      label: LocalizedText.optional(),
      icon: z.string().min(1).optional(),
      hide_empty: z.boolean().optional(),
      span: z.number().int().min(1).max(3).optional(),
      relative: z.boolean().optional(),
      tone: z.record(z.string().min(1), z.enum(LAYOUT_TONES)).optional(),
    })
    .strict()
    .refine((e) => [e.field, e.fields, e.block].filter((v) => v !== undefined).length === 1, {
      message: "a layout entry names field, fields or block — one, never two, never none",
    }),
]);
export type LayoutEntrySpec = z.infer<typeof LayoutEntrySpec>;

/**
 * A foldable pack section on the item page. `show_when.status` limits
 * the section to items sitting on one of the type's declared statuses;
 * `hide_empty` drops it when every entry inside has no value.
 */
const LayoutSectionSpec = z
  .object({
    id: z.string().min(1),
    label: LocalizedText.optional(),
    hint: LocalizedText.optional(),
    open: z.boolean().optional(),
    columns: z.number().int().min(1).max(3).optional(),
    show_when: z
      .object({ status: z.array(z.string().min(1)).min(1) })
      .strict()
      .optional(),
    hide_empty: z.boolean().optional(),
    fields: z.array(LayoutEntrySpec).min(1),
  })
  .strict();
export type LayoutSectionSpec = z.infer<typeof LayoutSectionSpec>;

const LayoutSpec = z
  .object({
    header: z.array(LayoutEntrySpec).optional(),
    strip: z.array(LayoutEntrySpec).optional(),
    /** TE-0665: the kernel blocks drawn above the sections, in order */
    blocks: z.array(z.string().min(1)).optional(),
    /** body block options — `tabs` limits the task-text tabs (at least one) */
    body: z
      .object({
        tabs: z.array(z.string().min(1)).optional(),
      })
      .strict()
      .optional(),
    /** deps block options — `gate: false` hides the unblocks_on choice */
    deps: z
      .object({
        gate: z.boolean().optional(),
      })
      .strict()
      .optional(),
    /** the blocks simple mode folds behind agent detail — [] hides the fold */
    agent_fold: z.array(z.string().min(1)).optional(),
    /** pack sections and kernel section blocks, in page order */
    sections: z.array(z.union([z.string().min(1), LayoutSectionSpec])).optional(),
  })
  .strict();
export type LayoutSpec = z.infer<typeof LayoutSpec>;

/**
 * TE-0665: the item-page layout a type gets when its pack declares none —
 * the page as it stood before pack layouts: the dispatch badge in the
 * header, review/deps/body/claim above the sections, every body tab, the
 * deps gate on, the kernel sections and the agent-detail fold. A declared
 * layout takes each key's default only where it leaves that key out, and
 * never on top of a block the layout places explicitly.
 */
export const DEFAULT_ITEM_LAYOUT = {
  header: [{ block: "dispatch_badge" }],
  blocks: ["review", "deps", "body", "claim"],
  body: { tabs: ["simple", "technical", "walkthrough", "evidence"] },
  deps: { gate: true },
  sections: ["dependencies", "notes", "thoughts", "history"],
  agent_fold: ["deps", "body", "thoughts", "history"],
};

/**
 * TE-0847: the document-section headings one profile rule set names.
 * `required` headings must carry content; `optional` headings may appear
 * but are never findings when absent or blank. Rules report only — they
 * never rewrite the document.
 */
const ProfileSectionSpec = z
  .object({
    required: z.array(z.string().min(1)).min(1).optional(),
    optional: z.array(z.string().min(1)).min(1).optional(),
  })
  .strict();
export type ProfileSectionSpec = z.infer<typeof ProfileSectionSpec>;

/**
 * TE-0847: common headings apply to every selected profile; `profiles`
 * keys name declared `profiles:` ids and add that profile's headings.
 * Several selected profiles union their rules; a shared required heading
 * is still one check.
 */
const ProfileSectionsSpec = z
  .object({
    common: ProfileSectionSpec.optional(),
    profiles: z.record(z.string().min(1), ProfileSectionSpec).optional(),
  })
  .strict();
export type ProfileSectionsSpec = z.infer<typeof ProfileSectionsSpec>;

const TypeSpec = z.object({
  id: z.string().min(1),
  /** TE-0537 / SV1: the type's class — entity, container, work or record.
   *  Absent derives from the type's flags at pack load (container →
   *  container, claimable → work, reusable → entity, source → record,
   *  anything else → entity), so pre-class packs load unchanged. */
  class: z.enum(TYPE_CLASSES).optional(),
  /** an actor may take it — claim leads to in_progress */
  claimable: z.boolean().optional(),
  /** TE-0669: `superglobal` nodes are shared machine facts — no claims, no
   *  lifecycle, no workspace collections. Absent means `project`. */
  scope: z.enum(["superglobal", "project"]).optional(),
  /** a captured document — never claimed, derives done from its referrers */
  source: z.boolean().optional(),
  /** a roll-up parent — its state and progress derive from the parts under it */
  container: z.boolean().optional(),
  /** TE-0656 / D-0044: the derived display status — kernel condition
   *  names (empty/open/moving/finished) mapped to the state names this
   *  pack shows. The kernel picks the algorithm from the type's `source`
   *  or `container` flag and stores nothing; surfaces read the derived
   *  `derived_status` on item and view rows. A source type declares
   *  empty/open/finished; a container all four. */
  derived_status: z
    .record(z.enum(DERIVED_STATUS_CONDITIONS), z.string().min(1))
    .optional(),
  /** a problem item — the found_here roll-up counts it (a domain naming it counts too) */
  problem: z.boolean().optional(),
  /** a shared resource node (TE-0273 / B6) — never claimed itself; a live
   *  claim naming it through an allocating relation consumes capacity on it */
  reusable: z.boolean().optional(),
  /** TE-0299: the lifecycle the type may hold — the stored statuses it may
   *  sit at, declared with `initial`, the status a new node lands on. A
   *  type without them holds the pack's full lifecycle and starts at the
   *  status field's default. */
  statuses: z.array(z.string().min(1)).min(1).optional(),
  initial: z.string().min(1).optional(),
  /** TE-0308 / K2: the pack `fields:` names a node of the type may hold.
   *  A type with no list keeps all pack fields (the one-global-map
   *  behaviour). A stored field outside the set is a te validate
   *  finding — a report, never a refusal or a rewrite. */
  fields: z.array(z.string().min(1)).min(1).optional(),
  /** the `fields` entries a node of the type must carry — validatePack
   *  refuses a required name outside the declared set, and a required
   *  list with no field set at all */
  required: z.array(z.string().min(1)).min(1).optional(),
  /** TE-0847: the pack field that stores the node's selected profile ids
   *  — an array of strings naming entries of the pack's `profiles:` list.
   *  Absent means the type has no profile rules. */
  profile_field: z.string().min(1).optional(),
  /** TE-0847: the document-section rules the selected profiles union —
   *  `common` headings for every selection, `profiles` keyed by declared
   *  profile id. Requires `profile_field`. */
  profile_sections: ProfileSectionsSpec.optional(),
  /** TE-0658: the pack fields a human may set on an existing node — the
   *  fields route and the Fields panel read this list. validatePack
   *  refuses a name that is no declared field the type admits, and the
   *  kernel-owned names (id, lifecycle, claim/review bookkeeping). */
  editable: z.array(z.string().min(1)).min(1).optional(),
  /** TE-0662 / TE-0661: where the type's fields show on the item page —
   *  header chips, a strip under the title and named foldable sections,
   *  each entry carrying a widget and optional tone rules. validatePack
   *  refuses a field outside the type's set, a widget that does not fit
   *  the field kind, a tone key the field cannot produce, a field placed
   *  twice, a duplicate or kernel-owned section id and a show_when
   *  status the type does not declare. */
  layout: LayoutSpec.optional(),
  /** TE-0327 / K-b: the stored fields whose values identify the node — a
   *  `resolve` relation looks a stored string up against them (`id`,
   *  `repo`, `aliases` for an App: the node's id, its repo name and every
   *  alias are names it answers to). Names pack fields; when the type
   *  declares a field set, inside it. */
  keys: z.array(z.string().min(1)).min(1).optional(),
  /** TE-0325 / K-e: the glob, relative to the task folder, whose files the
   *  index loads as nodes of this type — frontmatter for the fields, the
   *  body for the text (`apps/*.app.md` → one app node per file). The glob
   *  supplies the node's `type` and, when the frontmatter omits it, its
   *  `id` (the file's basename minus the glob's file suffix). TE-0474:
   *  `document` selects the file's document form. */
  files: z.string().min(1).optional(),
  /** TE-0474 / K9-1: how the `files` documents parse — markdown frontmatter
   *  by default, or one YAML mapping for the whole file */
  document: DocumentSpec.optional(),
  /** TE-0474 / K9-1: entries of a workspace.yaml mapping become nodes of
   *  this type. Mutually exclusive with `files`. */
  workspace_collection: WorkspaceCollectionSpec.optional(),
  /** TE-0474 / K9-1: pack-driven semantic checks over nodes of this type */
  validate: z.array(ValidationRuleSpec).min(1).optional(),
  /** TE-0422: the extra `## ` sections a node document of this type
   *  carries — propose/import render each as a `## <name>` heading, filled
   *  from the draft's `sections` map. A type with no list keeps the
   *  kernel's own section set. A name a kernel section or a record
   *  stream's section already owns is refused by validatePack. */
  sections: z.array(z.string().min(1)).min(1).optional(),
  /** TE-0460: the type spawns a fresh item when a date-driven flag arms —
   *  `on` names the flag, `template` the node field holding the item
   *  template object, `memory` the date field the daemon writes the Clock
   *  time into as the exactly-once witness. Nothing here names a pack's
   *  own words — the kernel reads the three field/flag names off the
   *  declaration. */
  spawns: z
    .object({
      on: z.string().min(1),
      template: z.string().min(1),
      memory: z.string().min(1),
    })
    .strict()
    .optional(),
  /** TE-0648 / D-0042: the type repeats — a node that lands on a terminal
   *  status while its `field` field carries a cadence (`1d`, `2w`, `1m`,
   *  `1y`) spawns one fresh node of the same type: the item's pack fields
   *  copy verbatim, the dates `move` lists shift forward by the cadence
   *  and `memory` names the date field the daemon stamps as the
   *  exactly-once witness. Nothing here names a pack's own words — the
   *  kernel reads the field names off the declaration. */
  repeats: z
    .object({
      field: z.string().min(1),
      move: z.array(z.string().min(1)).min(1),
      memory: z.string().min(1),
    })
    .strict()
    .optional(),
  /** TE-0390 / K6: UI display data — the kind bucket surfaces render the type as */
  display: TypeDisplaySpec.optional(),
  /** TE-0817: per-status display overrides for this type's own nodes — a
   *  type may relabel a shared status (label, colour token, icon) without
   *  touching the pack-wide status entry. Keys name declared statuses the
   *  type may hold; surfaces merge the override over the status display. */
  status_display: z.record(z.string().min(1), StatusDisplaySpec).optional(),
  /** TE-0817: the type's terminal status is a standing state — in use or
   *  out of use — not completed work. Lifecycle sweeps never auto-archive
   *  it and finished-work rollups (digest, counts, done-brief size) skip
   *  its nodes. */
  standing: z.boolean().optional(),
  note: z.string().optional(),
});

/**
 * TE-0398 / G1: the derived flags a date drives — `flags` maps each flag
 * name to a signed offset from the stored date (a negative offset arms
 * the flag before the date: `due_soon: -7d`; `0d` fires at the date:
 * `overdue: 0d`). `recur` is the optional recurrence period — once the
 * date has passed, the effective date moves forward by it until the
 * next occurrence is ahead, and the flags re-arm. On an
 * `array items: object` field `member` names the object member holding
 * each entry's date (a milestone list's `due`); it is required there
 * and refused on a plain `date` field. The flags derive from the Clock
 * at read time — nothing is stored; a flag name is a legal `when`
 * condition (it reads the node field and the Clock — Markov).
 */
const DateFlagOffset = z
  .string()
  .regex(/^[-+]?\d+(?:\.\d+)?(ms|s|m|h|d)$/, "bad offset (expected e.g. -7d, 0d, +12h)");

/**
 * TE-0457: a flag value is either the plain signed offset (exactly the
 * TE-0398 form) or an object carrying the offset plus the attention mark.
 * The attention mark only surfaces the armed flag in the human inbox; it
 * changes no lifecycle state.
 */
const DateFlagSpec = z.union([
  DateFlagOffset,
  z
    .object({
      offset: DateFlagOffset,
      attention: z.literal(true),
    })
    .strict(),
]);

const DateDrivesSpec = z
  .object({
    /** the object member holding each entry's date — array-of-object fields only */
    member: z.string().min(1).optional(),
    /** flag name → signed offset from the date (negative = before), or an object form with attention */
    flags: z.record(DateFlagSpec).refine((f) => Object.keys(f).length >= 1, {
      message: "drives.flags needs at least one flag",
    }),
    /** the period the next date moves forward by after the date passes —
     *  either a fixed duration, or `{field}` naming a node field whose
     *  string value is the duration (the cadence then lives on the node,
     *  TE-0460) */
    recur: z
      .union([
        z
          .string()
          .regex(/^\d+(?:\.\d+)?(ms|s|m|h|d)$/, "bad duration (expected e.g. 24h, 30m, 7d)"),
        z.object({ field: z.string().min(1) }).strict(),
      ])
      .optional(),
  })
  .strict();
export type DateDrivesSpec = z.infer<typeof DateDrivesSpec>;

const FieldSpec = z.object({
  kind: z.enum(["string", "int", "number", "boolean", "enum", "array", "object", "ref", "date"]),
  optional: z.boolean().optional(),
  /** the UI text a form or detail surface prints for this field (default: the field name) */
  label: LocalizedText.optional(),
  values: z.array(z.string()).optional(),
  /** enum whose members are the pack's own types or statuses */
  values_ref: z.enum(["types", "statuses"]).optional(),
  items: z.enum(["string", "ref", "object"]).optional(),
  min: z.number().optional(),
  max: z.number().optional(),
  default: z.unknown().optional(),
  /** machine-local field (SC-13) — declaration only; the store does not
   *  split field storage yet (local field storage lands with the
   *  observed-state work) */
  local: z.boolean().optional(),
  /** TE-0414: the value names a workspace repo — a K-c context render
   *  appends the machine-local checkout dir it resolves to (`path=<dir>`);
   *  a name the workspace's repo dirs do not know renders the name alone */
  repo_dir: z.boolean().optional(),
  /** TE-0398 / G1: the flags this date drives — `date` fields, or an
   *  `array items: object` field whose members carry a `member` date */
  drives: DateDrivesSpec.optional(),
  /** TE-0849: the field's string values are references to authoritative
   *  design files (schema.sql, openapi.yaml) — locators, never uploads.
   *  `root` is the default root a bare path resolves against (`workspace`
   *  = the task-folder root, `repo` = the checkout the `repo_field` names,
   *  default `repo`); absent, every value must qualify its root as
   *  `<path>@<root>` where root is `workspace`, `repo` or a repo name.
   *  String fields and string lists only — validatePack refuses the rest. */
  file_ref: z
    .object({
      root: z.enum(["workspace", "repo"]).optional(),
      repo_field: z.string().min(1).optional(),
    })
    .strict()
    .optional(),
  note: z.string().optional(),
});

/**
 * A bounded sighting series (TE-0399 / G3, SC-17): `keep` bounds by
 * count — the N latest sightings, the current one included; `keep_for`
 * bounds by window — the sightings inside the duration, measured back
 * from the latest sighting's time. One bound, never both; a bound of
 * fewer than two sightings means latest-only, which is what an absent
 * `history` already says.
 */
const HistorySpec = z
  .object({
    /** keep the last N sightings, latest included — at least two */
    keep: z.number().int().min(2).optional(),
    /** keep the sightings inside this window back from the latest sighting */
    keep_for: z
      .string()
      .regex(/^\d+(?:\.\d+)?(ms|s|m|h|d)$/, "bad duration (expected e.g. 24h, 30m, 7d)")
      .optional(),
  })
  .strict()
  .refine((h) => (h.keep !== undefined) !== (h.keep_for !== undefined), {
    message: "history declares keep or keep_for — one bound, never both, never neither",
  });
export type HistorySpec = z.infer<typeof HistorySpec>;

/**
 * A declared observed value (TE-0311 / K3, SE-0073): something the daemon
 * saw at a time — a check result, a heartbeat. `max_age` is how long the
 * observation stays fresh (a parseDuration string); `local` marks it
 * machine-local under SC-13 — stored under ~/.teamengage, never the plans
 * repo. Freshness (fresh|stale|unknown) derives from the Clock at read
 * time — the pack declares the rule, never a freshness value.
 */
const ObservedSpec = z
  .object({
    /** a parseDuration string — the same shape workspace durations carry */
    max_age: z
      .string()
      .regex(/^\d+(?:\.\d+)?(ms|s|m|h|d)$/, "bad duration (expected e.g. 24h, 30m, 7d)")
      .optional(),
    /** TE-0477 / K9-4: read the max age from this node's duration field —
     *  the field names a parseDuration string at read time (`max_age_field:
     *  probe_every`), so the cadence is per node rather than pack-wide */
    max_age_field: z.string().min(1).optional(),
    /** machine-local observation (SC-13); refused on a KERNEL_SYNCED_RECORDS id */
    local: z.boolean().optional(),
    /** TE-0399 / G3: keep a bounded series of sightings (SC-17); absent
     *  stores the latest value only, as before */
    history: HistorySpec.optional(),
    note: z.string().optional(),
  })
  .strict()
  .refine((o) => (o.max_age !== undefined) !== (o.max_age_field !== undefined), {
    message: "observed declares max_age or max_age_field — one max-age source, never both, never neither",
  });
export type ObservedSpec = z.infer<typeof ObservedSpec>;

/**
 * An instance field (TE-0292 / C5): typed data on the edge itself — the
 * FieldSpec kinds plus `pin`. `pin: <field>` copies the named field off
 * the target node at edge write time and never rewrites it — a fixed
 * version on the edge. An instance field without `pin` is written by the
 * actor with the edge.
 */
const InstanceFieldSpec = FieldSpec.extend({
  /** the pack field copied off the target node at edge write time */
  pin: z.string().min(1).optional(),
  /** TE-0326 / K-a: the field's value is observed state on the edge —
   *  `{value, observed_at, source}` in the observed store beside the
   *  edge, never on the node file (SC-16); freshness derives off the
   *  Clock against `max_age` (SC-15), `local` keeps it machine-side
   *  (SC-13). Never combined with `pin` — a pinned value is fixed at
   *  edge write, an observed one is rewritten by sightings. */
  observed: ObservedSpec.optional(),
});

/**
 * A ref-count bound (TE-0296 / C9): `min` required, `max` allowed edges —
 * ints only; validatePack refuses a min over the max.
 */
const CardinalityBound = z.object({
  min: z.number().int().min(0).optional(),
  max: z.number().int().positive().optional(),
});

/**
 * Key-resolved refs (TE-0327 / K-b): the field stores plain strings —
 * existing data like Touches prefixes or `targets.app` — and the index
 * resolves each against the target type's declared `keys` at index time.
 * The stored string never changes. `resolve: keys` resolves the stored
 * string as-is; the object form tunes it: `member` picks the string out
 * of an object-list entry (the `to` member when absent — the same member
 * an edge object's ref lives in), `extract.before` keeps the part before
 * the first delimiter (`'droneengage_mavlink: src/**'` resolves on
 * `droneengage_mavlink`; a value without the delimiter yields no
 * candidate). No match or several matches is a `te validate` finding —
 * never a silent pick.
 */
const ResolveSpec = z.union([
  z.literal("keys"),
  z
    .object({
      /** the object member holding the string — `to` when absent */
      member: z.string().min(1).optional(),
      /** transform the candidate before lookup */
      extract: z
        .object({
          /** keep the part before this delimiter's first occurrence */
          before: z.string().min(1),
        })
        .strict()
        .optional(),
    })
    .strict(),
]);

/**
 * The surfaces a relation's context projection may print on (TE-0328 /
 * K-c) — kernel vocabulary, like gates and conditions. `brief` prints the
 * lines in the item's brief; `claim` prints them in the claim reply.
 */
export const CONTEXT_SURFACES = ["brief", "claim"] as const;
export type ContextSurface = (typeof CONTEXT_SURFACES)[number];

/**
 * A relation's context projection (TE-0328 / K-c): `show` names what one
 * printed line per linked node carries, `on` the surfaces the lines print
 * on. A `show` entry resolves in this order — a relation id (the target's
 * incoming edges on it, rendered with their instance fields), an instance
 * field of the relation (the edge's own value, or the observation +
 * freshness when `observed`), an `observed:` name (the target's
 * observation + freshness), then a pack field (the target node's stored
 * value).
 */
const RelationContextSpec = z.object({
  show: z.array(z.string().min(1)).min(1),
  on: z.array(z.enum(CONTEXT_SURFACES)).min(1),
});

/**
 * The back-reference facet a relation declares (TE-0560 / OR1): `id` names
 * the reverse group views and queries address as `~<id>` / `#~<id>`;
 * `label` is the display name item surfaces group the links under. A bare
 * string is the short form for `{id}`.
 */
const RelationReverseSpec = z.preprocess(
  (v) => (typeof v === "string" ? { id: v } : v),
  z
    .object({
      id: z.string().min(1),
      label: z.string().min(1).optional(),
    })
    .strict(),
);

/**
 * A declared relation (TE-0271 / B4, SE-0073 Relation primitive): `field`
 * names the ItemMeta field storing the ref (scalar or list). The kernel
 * picks relations by these properties — never by id. A child edge rolls
 * up and pauses; a blocking edge gates readiness; an `effect: none` edge
 * is a reference that may feed one derived facet (`derives`).
 */
const RelationSpec = z.object({
  id: z.string().min(1),
  /** the ItemMeta field carrying the ref(s) — scalar or list */
  field: z.string().min(1),
  /** the ref must name a node of these types — a `pack:type` entry
   *  resolves against another pack loaded in the same workspace's
   *  registry (TE-0298 / C11); a bare type resolves in the pack's own
   *  type list */
  to: z.array(z.string().min(1)).optional(),
  /** the reverse facet the index derives on each target node — item API,
   *  brief, query fields and `~<id>`/`#~<id>` view columns read it */
  reverse: RelationReverseSpec.optional(),
  child: z.enum(CHILD_KINDS).optional(),
  /** a cycle on this edge is refused at write time and reported at read */
  acyclic: z.boolean().optional(),
  /** the field's list order is relation data (TE-0293 / C6): the kernel
   *  preserves it verbatim — never sorts, never dedupes — and metaRefs
   *  returns refs in stored order. The walk direction is the consumer's
   *  (forward = execution order, reverse = rollback). List fields only —
   *  validatePack refuses it on a scalar ref. */
  ordered: z.boolean().optional(),
  /** derived state climbs this edge */
  rolls_up: z.boolean().optional(),
  /** a held node pauses everything under it on this edge */
  pauses: z.boolean().optional(),
  /** the edge gates readiness until the target satisfies */
  blocks: z
    .object({
      /** statuses that release the edge's dependents */
      satisfied_by: z.array(z.string().min(1)).min(1),
      /** or early — while the target sits on `phase`, when its `field`
       *  names `value`; the workspace's review_unblocks is the default */
      early: z
        .object({
          phase: z.string().min(1),
          field: z.string().min(1),
          value: z.string().min(1),
        })
        .optional(),
    })
    .optional(),
  /** reference only — no ordering, no gate */
  effect: z.literal("none").optional(),
  /** the derived facet this edge feeds — an IndexedItem field */
  derives: z.enum(DERIVED_FACETS).optional(),
  /** an allocating edge (TE-0273 / B6): a live claim on a node naming the
   *  target through this relation consumes capacity on it. `capacity`
   *  names the target node's field holding the max concurrent allocations
   *  — config data on the node; a node without it admits one (exclusive). */
  allocates: z.object({ capacity: z.string().min(1) }).optional(),
  /** typed data on the edge (TE-0292 / C5): the field stores edge objects
   *  `{to: <ref>, …}` instead of bare refs — `to` is the fixed ref key */
  instance_fields: z.record(InstanceFieldSpec).optional(),
  /** the edge binds the source to a fixed version of the target (TE-0292 /
   *  C5) — needs exactly one `pin` instance field, captured at edge write */
  instance_of: z.boolean().optional(),
  /** the match discriminator (TE-0294 / C7): several relations may share
   *  one object-list field — each key names an instance field whose value
   *  an edge object must equal to belong to this relation. The unfiltered
   *  metaRefs(field) still returns every object's ref; the relation-scoped
   *  read returns only the matching ones. Object lists only — validatePack
   *  refuses match on a field that is not `array items: object` and on an
   *  instance field the relation does not declare. */
  match: z.record(z.unknown()).optional(),
  /** the actor gate on edge writes (TE-0297 / C10): a field write that
   *  adds a ref through the relation must pass `write`; a write that
   *  drops one must pass `remove` (default: the write gate). Gates come
   *  from the same GATES vocabulary transitions use and evaluate against
   *  the same actor context — `holder*` gates read the node's claim.
   *  Kernel-driven edge removal — a lease release on a terminal status,
   *  a claim end freeing an allocation — needs no actor. */
  access: z
    .object({
      write: z.enum(GATES),
      remove: z.enum(GATES).optional(),
    })
    .optional(),
  /** a stored, state-bound, expiring hold on the target (TE-0295 / C8):
   *  the lease is its own file-per-key record at `paths` — `{target}`
   *  expands to the ref id — carrying {target, holder, machine, session,
   *  ts, unsynced?}; the storage contract owns the record layout, the
   *  pack only declares the lease. Live while the record exists, the
   *  holder node sits on a `held_by` status and `expires` has not passed;
   *  the holder leaving held_by releases it, `expires` frees a stale one.
   *  `exclusive` refuses a second lease on a live target. Unlike
   *  `allocates` — a derived claim-slot count that stores no record — a
   *  lease is a stored record bound to the source node's own status. */
  lease: z
    .object({
      /** one live lease per target — a second write is refused */
      exclusive: z.boolean().optional(),
      /** the holder (source) statuses that keep the lease */
      held_by: z.array(z.string().min(1)).min(1),
      /** optional expiry: the holder's field names a TTL — record ts + it ends the lease */
      expires: z.object({ field: z.string().min(1) }).optional(),
      /** record field carrying the holder id — default `holder` */
      holder_field: z.string().min(1).optional(),
      /** the lease record's path template — {target} expands to the ref id, {holder} to the holder id */
      paths: z.string().min(1),
    })
    .optional(),
  /** source-end bound on the ref count the field carries (TE-0296 / C9):
   *  `max` is a write-time refusal — a write past it is refused; `min` is
   *  enforced from the phase entry to ready on — a draft may still carry
   *  an empty required field — and on every field write after */
  cardinality: CardinalityBound.optional(),
  /** target-end bound on the edges landing on one node (TE-0296 / C9):
   *  `to_cardinality.max` bounds how many nodes may hold an edge to one
   *  target at once — checked at write time on the writer; `max: 1` is
   *  static exclusivity, distinct from `lease.exclusive` (live leases)
   *  and `allocates` (claim slots). A violation arriving through sync is
   *  a plan-graph validation finding, never a silent rewrite */
  to_cardinality: CardinalityBound.optional(),
  /** TE-0327 / K-b: the field stores plain strings — the index resolves
   *  each against the `to` types' declared `keys`. See ResolveSpec. */
  resolve: ResolveSpec.optional(),
  /** TE-0328 / K-c: the context projection — brief/claim print one line
   *  per linked node carrying the `show` entries. See RelationContextSpec. */
  context: RelationContextSpec.optional(),
  /** TE-0396 / K-f: the edge projects the named pack fields of the source
   *  node onto every node in scope — a node is in scope when a `resolve`
   *  relation of its own pack resolves one of its stored strings to the
   *  edge's target AND the string's path part (the remainder after
   *  `extract.before`'s delimiter) overlaps the edge's `paths` instance
   *  field — absent `paths` scopes the whole target, and a stored string
   *  with no path part scopes it too. The source projects only while it
   *  sits on the `ready` phase of its pack. Every name must be a
   *  declared pack field. */
  inherits: z.array(z.string().min(1)).min(1).optional(),
  /** TE-0396 / K-f: an edge through this relation exempts its holder —
   *  and every node under it on child edges — from the named `inherits`
   *  relation's projection: `<id>` names a relation in this pack,
   *  `pack:<id>` one in another. The edge's ref names the projecting
   *  source node; the stored edge object keeps the reason a consumer
   *  shows next to "waived". */
  exempts: z.string().min(1).optional(),
  /** TE-0539 / SV3: inherited edge values down a tree — `<id>` names a
   *  relation of this pack (`pack:<id>` one in another) whose field walks
   *  the tree child→parent. A node with no own refs on this relation's
   *  field takes the inherited set: every ancestor the relation's `to`
   *  admits, plus the nearest ancestor's stored refs. The index stores
   *  the effective refs with their origin — own, or inherited from the
   *  ancestor id that supplied the value. */
  inherits_down: z.string().min(1).optional(),
  /** TE-0397 / K-f: the kernel writes this relation's edge objects at the
   *  phase entry — a claim landing the node on the `at` phase emits its
   *  write_claim effect, and that entry writes one edge object per node
   *  the `from_inherits` relation's projection puts in scope (`<id>`
   *  names a relation in this pack, `pack:<id>` one in another). The
   *  edge set is derived, never hand-written: a re-claim rewrites the
   *  whole list, each `pin` instance field copying its named pack field
   *  off the target at write — a later edit on the target shows as a
   *  changed pin. A transition that only revisits the phase (a
   *  send-back, an answer) keeps the pin — the version in force at
   *  claim is what a review checks. */
  writes: z
    .object({
      /** the phase the claim entry writes on — a declared phase id */
      at: z.string().min(1),
      /** the `inherits` relation whose in-scope sources the edges name */
      from_inherits: z.string().min(1),
    })
    .optional(),
  /** TE-0538 / SV2: the tree-shape rule — per source type, the target
   *  types an edge through this relation may name (the `to` vocabulary:
   *  a bare type of this pack or `pack:type`). A write that adds a ref
   *  for a listed source type is refused when the target's type is not
   *  admitted, with the allowed types named in the refusal; `te validate`
   *  reports a stored break as a finding. A source type the map does not
   *  name keeps the relation's `to` rule. */
  shape: z.record(z.string().min(1), z.array(z.string().min(1)).min(1)).optional(),
  /** TE-0540 / SV4: weighted roll-up on a tree (child) relation —
   *  `weight` names the field carrying each child's contribution
   *  weight: the stored edge object's own value first, then the child
   *  node's field of that name, default 1. The index derives a
   *  container's progress as the weighted share of done leaves. */
  rollup: z.object({ weight: z.string().min(1) }).optional(),
});

/**
 * Where a record stream is stored (TE-0387 / K4): `section` names the
 * node body's `## <name>` section that holds the records; `file` names a
 * path template under the plans dir (`{id}`, `{node}`, `{domain}`,
 * `{machine}` expand per record) — or, for a `local` stream, under
 * `~/.teamengage`.
 */
export const RecordStorage = z.object({
  kind: z.enum(["section", "file"]),
  /** kind: section — the body heading that holds the records */
  section: z.string().min(1).optional(),
  /** kind: file — the path template the stream's records live at */
  path: z.string().min(1).optional(),
});
export type RecordStorage = z.infer<typeof RecordStorage>;

const RecordSpec = z.object({
  id: z.string().min(1),
  /** the record lives on the machine-local side of SC-07 — never synced.
   *  validatePack refuses it on a KERNEL_SYNCED_RECORDS id */
  local: z.boolean().optional(),
  /** the stream's storage — a body section or a file path (SC-21) */
  storage: RecordStorage.optional(),
  /** the stream's declared extras a record's `fields` map may carry */
  fields: z.array(z.string().min(1)).optional(),
  /** TE-0388 (K4): the stream takes `supersede` corrections — default true;
   *  a fact stream (an event, a check result, mail) marks false — its
   *  records are append-only, a wrong one is answered by a new record */
  correctable: z.boolean().optional(),
  note: z.string().optional(),
});
export type PackRecord = z.infer<typeof RecordSpec>;

/**
 * A glossary entry (TE-0367): one tool word the UI and `te` show, with
 * one plain STE sentence. Pack data — the daemon route, the glossary
 * page and `te glossary` read the block; no word list lives in code.
 * `see_also` names another entry of the same pack.
 */
const GlossaryEntry = z
  .object({
    word: z.string().min(1),
    /** the one-sentence explanation */
    text: z.string().min(1),
    /** another glossary word this one points to */
    see_also: z.string().min(1).optional(),
  })
  .strict();
export type GlossaryEntry = z.infer<typeof GlossaryEntry>;

/**
 * TE-0394 / K6 (gap 2 in docs/KERNEL-SURFACES.md): presentation data the
 * pack owns for its UI surfaces. `action_groups` declares the action
 * bar's clusters in bar order — a transition's `ui.group` names one, and
 * validatePack refuses a hint that names no declared group.
 *
 * TE-0421: `actions` maps a transition action id to the display label the
 * agent surface prints for it. The wire action id stays the contract; a
 * pack without a label keeps the kernel verb.
 */
const PackUiSpec = z
  .object({
    action_groups: z.array(z.string().min(1)).min(1).optional(),
    actions: z.record(z.string().min(1)).optional(),
  })
  .strict();

/**
 * TE-0393 / K6 (gap 3 in docs/KERNEL-SURFACES.md): the importer's
 * vocabulary — pack data instead of code-held maps. `prefix_type` maps a
 * filename's CAPS prefix to a declared type id (`MEGAPLAN` → epic),
 * `status_word` maps a folder word to a declared status id
 * (`on_hold` → the pauses status). `default_type`/`default_status` name
 * the type and status a file lands on when no key matches.
 */
const ImportSpec = z
  .object({
    /** filename CAPS prefix → a declared type id */
    prefix_type: z.record(z.string().min(1)).optional(),
    /** folder word (lowercase) → a declared status id */
    status_word: z.record(z.string().min(1)).optional(),
    /** type id for a file whose prefix names none */
    default_type: z.string().optional(),
    /** status id for a path with no matching folder word */
    default_status: z.string().optional(),
  })
  .strict();


/**
 * A folder field (TE-0526): descriptive data only. `text` and `icon` are
 * strings, `tag` a string list, `color` a color string and `order` a number.
 * The kind stays a plain string here so validatePack can refuse a stateful
 * kind with a clear folder-set error instead of a bare enum parse error.
 */
const FolderFieldSpec = z
  .object({
    kind: z.string().min(1),
    /** the UI text a folder surface prints for this field */
    label: LocalizedText.optional(),
    note: z.string().optional(),
  })
  .strict();

/**
 * One pack-declared folder tree (TE-0526). `accepts` names the node types
 * the set files — bare type ids in this pack or `pack:type`; `show` names
 * the surfaces the tree appears on (`ui`, `docs`; empty means queries
 * only). Folders are organization only: no date, observed, relation or
 * required-for-state field may ride them.
 */
const FolderSetSpec = z
  .object({
    id: z.string().min(1),
    accepts: z.array(z.string().min(1)).min(1),
    fields: z.record(FolderFieldSpec).optional(),
    show: z.array(z.enum(["ui", "docs"])).optional(),
    note: z.string().optional(),
  })
  .strict();
export type FolderSetSpec = z.infer<typeof FolderSetSpec>;
export type FolderFieldSpec = z.infer<typeof FolderFieldSpec>;

/**
 * TE-0620 / PG3: the cell types a grid column may ask the screen kit for.
 * They are presentation vocabulary only — the kernel stores no screen
 * pixels and no pack names here.
 */
export const VIEW_CELL_TYPES = [
  "ref",
  "text",
  "chip",
  "state",
  "progress",
  "domains",
  "problems",
  "actions",
] as const;
export type ViewCellType = (typeof VIEW_CELL_TYPES)[number];

/** A view column: a bare field key (the old form, cell `text`), or the
 *  grid declaration a pack screen reads — key, cell type, width and the
 *  optional responsive limits. Width validation lives in validatePack so
 *  the refusal names the view id. */
const PackViewColumnSpec = z.union([
  z.string().min(1),
  z
    .object({
      key: z.string().min(1),
      cell: z.string().min(1),
      width: z.number().int(),
      max: z.number().int().positive().optional(),
      hide_below: z.number().int().positive().optional(),
    })
    .strict(),
]);
export type PackViewColumnSpec = z.infer<typeof PackViewColumnSpec>;

/**
 * TE-0542 / SV6: a named query shape a pack offers its readers — list,
 * tree, board or scorecard. The block carries the parameters a surface
 * needs and nothing about pixels: `types` scopes the nodes, `edge` names
 * the relation a tree walks, `root` picks the tree's root type or node,
 * `columns` the fields a row prints, `lanes` the board's lane fields or
 * relations, and `filter` the pack's default field filter. The agent and
 * API surfaces answer the same compact text/JSON.
 */
/** A gantt bar's date source — one date field, or an ordered list of
 *  date fields where the first value that is set wins. A name may be a
 *  declared `kind: date` pack field or a kernel date (`created`,
 *  `updated`). */
const GanttDateFields = z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]);

const PackViewSpec = z
  .object({
    id: z.string().min(1),
    kind: z.enum(["list", "tree", "board", "scorecard", "gantt"]),
    /** node types the view reads — bare ids of this pack or `pack:type` */
    types: z.array(z.string().min(1)).min(1).optional(),
    /** the relation the view walks — bare id of this pack or `pack:id`;
     *  on a gantt the bars nest under their parent */
    edge: z.string().min(1).optional(),
    /** tree root — a declared type selector or a node id */
    root: z.string().min(1).optional(),
    /** fields a row or scorecard prints, in order */
    columns: z.array(PackViewColumnSpec).min(1).optional(),
    /** optional row grouping field — the screen prints one header per value */
    group_by: z.string().min(1).optional(),
    /** gantt only: the bar's start date field(s) — first set value wins */
    start: GanttDateFields.optional(),
    /** gantt only: the bar's end date field(s) — first set value wins;
     *  an end with no start renders as a milestone point */
    end: GanttDateFields.optional(),
    /** gantt only: an array-of-object field whose entries draw milestone
     *  diamonds — each entry's date comes from the field's `drives.member` */
    milestones: z.string().min(1).optional(),
    /** gantt only: a relation id whose edges become finish-to-start
     *  links — bare id of this pack or `pack:id` */
    deps: z.string().min(1).optional(),
    /** gantt only: which side gates scheduling — `end` lands a
     *  candidate with no resolved end in unscheduled even when start or
     *  milestone dates exist (TE-0642); absent, any date schedules */
    requires: z.enum(["start", "end"]).optional(),
    /** extra row data the view builder adds — today only `found_here` */
    extras: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]).optional(),
    /** extra rows outside the tree — today only `problems` */
    loose: z.string().min(1).optional(),
    /** board lanes — field names or relation ids */
    lanes: z.array(z.string().min(1)).min(1).optional(),
    /** default field filter — request `filter` entries merge over it */
    filter: z.record(z.unknown()).optional(),
    /** TE-0817: the screen lists finished rows by default — for views
     *  whose finished state is a standing the human watches (a done skill
     *  is in use, not history) */
    show_finished: z.boolean().optional(),
    /** a JS module inside the pack folder the web renders for this view
     *  instead of the generic screen (TE-0578 / PS4) — e.g. screens/plans.js */
    screen: z.string().min(1).optional(),
    /** the screen-kit major the module needs — pack load refuses a
     *  mismatch with the web kit's KIT_VERSION major */
    kit: z.number().int().positive().optional(),
    note: z.string().optional(),
  })
  .strict();
export type PackViewSpec = z.infer<typeof PackViewSpec>;

/**
 * TE-0846/TE-0847: one optional design profile a pack declares. The id is
 * the value a document's profile field stores; `note` is pack data for
 * surfaces. Section rules live on the type's `profile_sections`, keyed by
 * these ids — profiles stay a vocabulary, not a second type list.
 */
const ProfileSpec = z
  .object({
    id: z.string().min(1),
    note: z.string().optional(),
  })
  .strict();
export type ProfileSpec = z.infer<typeof ProfileSpec>;

/**
 * TE-0851: one artifact viewer a pack declares — how an attached file may
 * be presented. `kind` is the integration level: `native` is the board's
 * own preview, `interactive` is the board's sandboxed runnable HTML view
 * (TE-0876), `external` names an outside program (`tool`) and `mcp` an
 * MCP integration (`server`, optional `tool`). `extensions` scopes the
 * declaration to file extensions (no dot, case-insensitive — validatePack
 * normalizes); `types` scopes it to the node types whose artifacts it
 * covers. Neither means every format/type. A declaration never launches
 * or uploads anything — it is selection data only.
 */
const ViewerSpec = z
  .object({
    id: z.string().min(1),
    kind: z.enum(["native", "interactive", "external", "mcp"]),
    extensions: z.array(z.string().min(1)).min(1).optional(),
    types: z.array(z.string().min(1)).min(1).optional(),
    tool: z.string().min(1).optional(),
    server: z.string().min(1).optional(),
    note: z.string().optional(),
  })
  .strict();
export type ViewerSpec = z.infer<typeof ViewerSpec>;

export const PackSpec = z.object({
  name: z.string().min(1),
  version: z.string().min(1),
  /** pack-owned presentation metadata — the title surfaces print for the pack itself */
  meta: z
    .object({
      title: LocalizedText,
      /** TE-0625: the product-variant brand line under the logo — per
       *  instance, resolved by the daemon from the served workspaces' packs */
      tagline: LocalizedText.optional(),
    })
    .strict()
    .optional(),
  phases: z.array(z.string().min(1)).min(1),
  statuses: z.array(StatusSpec).min(1),
  /** whose move it is — derived from the status (turnOf) */
  turn: z.object({
    human: z.array(StatusName),
    agent: z.array(StatusName),
  }),
  actors: z.array(z.enum(ACTOR_KINDS)).min(1),
  /** the capability names an actor may carry — a session role and an
   *  Actor's capabilities list validate against it (TE-0385 / K4) */
  capabilities: z.array(z.string().min(1)).optional(),
  types: z.array(TypeSpec).min(1),
  /** TE-0846/TE-0847: the optional design profiles documents may select —
   *  ids a type's `profile_field` stores and `profile_sections` keys name */
  profiles: z.array(ProfileSpec).min(1).optional(),
  /** TE-0851: the artifact viewers the pack offers — ids an artifact
   *  link's `viewers` metadata may prefer; resolution and fallback are
   *  pack data (native → interactive → external → mcp → file), never a launch */
  viewers: z.array(ViewerSpec).min(1).optional(),
  /** the declared relations between nodes (SE-0073 Relation primitive) */
  relations: z.array(RelationSpec).optional(),
  /** `when` names the pack owns (TE-0309 / K2) — field-only rules on the
   *  node's own stored fields; a name the kernel implements in code
   *  (CONDITIONS) is refused */
  conditions: z.record(FieldConditionSpec).optional(),
  transitions: z.array(TransitionSpec).min(1),
  /** the pack's own field declarations — the kernel's core set merges
   *  under them in validatePack (TE-0646 / F1); a pack may leave this
   *  empty and still load with every core field */
  fields: z.record(FieldSpec).default({}),
  /**
   * Pack-owned node fields (TE-0419): extra frontmatter fields the pack
   * declares — they flow to ItemMeta beside the kernel `fields:` entries
   * with no kernel edit. A name a `fields:` entry already owns is a
   * kernel collision validatePack refuses; after that check the two maps
   * merge, so every field-name lookup (type field sets, relations,
   * conditions, context show, drives) treats them alike.
   */
  node_fields: z.record(FieldSpec).optional(),
  /** unknown frontmatter keys are preserved — never rejected, never lost */
  fields_passthrough: z.boolean().optional(),
  records: z.array(RecordSpec).optional(),
  /** folder trees the pack declares (TE-0526) — organization only, never behavior */
  folder_sets: z.array(FolderSetSpec).optional(),
  /** named query shapes the pack offers its readers (TE-0542 / SV6) */
  views: z.array(PackViewSpec).optional(),
  /** observed values the pack declares, with their max_age (TE-0311 / K3) */
  observed: z.record(ObservedSpec).optional(),
  /** the tool words the UI shows, each explained in one sentence (TE-0367) */
  glossary: z.array(GlossaryEntry).optional(),
  /** TE-0394 / K6: UI presentation data — the action bar's group order */
  ui: PackUiSpec.optional(),
  /** TE-0393 / K6: the importer's filename-prefix/folder-word maps */
  import: ImportSpec.optional(),
  /**
   * TE-0628: the human next-pick's ordered rank rules. Absent means the
   * kernel default order (overdue, due_today, waiting_on_me_oldest,
   * parked_started, age); each entry names one NOW_RULES member.
   */
  now: z.array(z.enum(NOW_RULES)).min(1).optional(),
  /**
   * TE-0699: the reply queue's ordered rank rules. Absent means the
   * kernel default order (reply_overdue, reply_due_today, person_weight,
   * blocks_my_item, wait_age); each entry names one REPLY_RULES member.
   */
  reply: z.array(z.enum(REPLY_RULES)).min(1).optional(),
});
export type PackSpec = z.infer<typeof PackSpec>;
export type FieldSpec = PackSpec["fields"][string];
export type PackTransition = PackSpec["transitions"][number];
export type PackFrom = PackTransition["from"];
export type PackRelation = NonNullable<PackSpec["relations"]>[number];
export type PackViewer = NonNullable<PackSpec["viewers"]>[number];
export type PackTransitionUi = NonNullable<PackTransition["ui"]>;

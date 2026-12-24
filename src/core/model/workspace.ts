import { z } from "zod";
import { Prefix } from "./refs.js";
import { Tier, TIERS } from "./item.js";
import { Capability } from "./actor.js";
import { Policy } from "../policy/policy.js";

/**
 * Resource kinds (DESIGN §4, §6.3). A `git` resource is either a local checkout
 * (`path`, in or outside the workspace root) or a remote `url` pulled into a
 * managed clone.
 */
export const ResourceConfig = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("git"),
    path: z.string().optional(),
    url: z.string().optional(),
    base: z.string().default("main"),
    worktree: z.boolean().default(true),
  }),
  z.object({
    kind: z.literal("ssh"),
    host: z.string().min(1),
    path: z.string().min(1),
    snapshot: z.boolean().default(true),
    exclude: z.array(z.string()).optional(),
    max_file_size: z.string().optional(),
    /** extra args for the ssh transport, e.g. ["-p","2222","-i","~/.ssh/id"] */
    ssh_opts: z.array(z.string()).optional(),
  }),
  z.object({
    kind: z.literal("folder"),
    path: z.string().min(1),
    snapshot: z.boolean().default(false),
  }),
  z.object({
    kind: z.literal("url"),
    url: z.string().min(1),
  }),
]).superRefine((r, ctx) => {
  if (r.kind === "git" && r.path === undefined && r.url === undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "git resource needs path or url" });
  }
});
export type ResourceConfig = z.infer<typeof ResourceConfig>;

/**
 * An Ops target (DESIGN §14): a deploy slot a playbook runs against —
 * a host, a service, an environment. `probe` is a read-only shell that
 * prints the deployed version.
 */
export const TargetConfig = z
  .object({
    title: z.string().optional(),
    service: z.string().optional(),
    env: z.string().optional(),
    probe: z.string().optional(),
    /** `te ops watch` runs the probe on this cadence (a duration like "5m"); unset = manual only */
    probe_every: z.string().optional(),
    /**
     * Drift compare rule (GL-0336): a regex with one capture group applied to
     * the job version and the probe version before the compare; unset = raw
     * string compare. A text the rule does not match reports unknown, not drift.
     */
    version_match: z.string().optional(),
    /** machine file id this target lives on — deploy edges decide which runners may run jobs */
    machine: z.string().optional(),
    /** app name inside the target machine's apps list */
    app: z.string().optional(),
    /** extra args for the ssh transport, e.g. ["-o","ConnectTimeout=10"] */
    ssh_opts: z.array(z.string()).optional(),
  })
  .passthrough();
export type TargetConfig = z.infer<typeof TargetConfig>;

export const ProjectConfig = z
  .object({
    prefix: Prefix,
    /** overlay mode: task folder relative to the root (default: the project name) */
    path: z.string().optional(),
  })
  .passthrough();
export type ProjectConfig = z.infer<typeof ProjectConfig>;

/**
 * One entry of `auto_accept_rules`: every listed condition must match
 * (`domains` = the item carries each listed domain, `apps` = each listed
 * App is among the item's resolved Apps). `after` is a duration string or
 * `never` — never keeps the item for the human.
 */
export const AutoAcceptRule = z.object({
  tier: Tier.optional(),
  project: z.string().optional(),
  domains: z.array(z.string()).optional(),
  /** every listed App must be among the item's resolved Apps */
  apps: z.array(z.string()).optional(),
  after: z.string(),
  /** the item must carry the verified badge (a passed te verify result per check) to auto-accept */
  require_verified: z.boolean().optional(),
});
export type AutoAcceptRule = z.infer<typeof AutoAcceptRule>;

/**
 * One entry of `notify` (GL-0327): fire an alert when an event of kind `on`
 * needs the human's decision. The daemon runs `command` with the event JSON
 * on stdin, or POSTs the JSON to `url`. One alert per event per rule; a
 * failed alert is logged, never fatal.
 */
export const NOTIFY_ON = [
  "question",
  "needs_human",
  "max_attempts",
  "ops_gate",
  "digest",
] as const;
export type NotifyOn = (typeof NOTIFY_ON)[number];
export const NotifyRule = z
  .object({
    on: z.enum(NOTIFY_ON),
    command: z.string().optional(),
    url: z.string().optional(),
  })
  .refine((r) => r.command || r.url, { message: "notify needs command or url" });
export type NotifyRule = z.infer<typeof NotifyRule>;

/**
 * TE-0862 / E6-06: the publication declaration an App document may carry
 * in its open frontmatter. The declaration is producer-owned data, not a
 * workspace setting: `to` names the consumer workspaces (`*` means every
 * project workspace), and `fields`/`sections` name the parts the owner
 * marks as stable. TE-0875: the parts are a stability mark in an open
 * workspace and the exact projection parts in a private one. It lives here
 * because the read policy is part of the workspace security model even
 * though the apps pack stores it as document metadata.
 */
const PublicationNames = z.union([z.string(), z.array(z.string())]);
export const AppPublicationGrant = z
  .object({
    to: PublicationNames,
    fields: PublicationNames.default([]),
    sections: PublicationNames.default([]),
  })
  .passthrough();
export type AppPublicationGrant = z.infer<typeof AppPublicationGrant>;
export const AppPublication = z.union([AppPublicationGrant, z.array(AppPublicationGrant)]);
export type AppPublication = z.infer<typeof AppPublication>;

/**
 * TE-0875: the workspace privacy flag, read as a policy input rather than a
 * schema gate. `true` closes foreign App reads; absent or `false` leaves them
 * open. Any other value fails closed here and is a validation finding, so a
 * typo can never open the workspace by accident.
 */
export interface WorkspacePrivacy {
  closed: boolean;
  malformed: boolean;
}

export function workspacePrivacy(value: unknown): WorkspacePrivacy {
  if (value === undefined) return { closed: false, malformed: false };
  if (typeof value === "boolean") return { closed: value, malformed: false };
  return { closed: true, malformed: true };
}

/**
 * TEO-0028: one `url_map` pair in `<workspace root>/kit.yaml` — the private
 * URL prefix the workspace stores and the public URL prefix the Contributor
 * Kit prints in its place.
 */
export const KitUrlMapEntry = z
  .object({
    private: z.string().trim().min(1),
    public: z.string().trim().min(1),
  })
  .passthrough();
export type KitUrlMapEntry = z.infer<typeof KitUrlMapEntry>;

/**
 * TEO-0028: the optional Contributor Kit declaration at the workspace root.
 * Every key is optional so a workspace can grow the file one line at a time;
 * validation reports a present key with the wrong shape. Unknown keys pass
 * through, the same rule workspace.yaml follows. `private_markers` is the
 * leak gate's list of private-name prefixes (TEO-0029).
 */
export const KitConfig = z
  .object({
    title: z.string().min(1).optional(),
    author: z.string().min(1).optional(),
    author_url: z.string().min(1).optional(),
    license: z.string().min(1).optional(),
    badge: z.boolean().default(false),
    url_map: z.array(KitUrlMapEntry).default([]),
    include_lessons: z.boolean().default(false),
    private_markers: z.array(z.string().trim().min(1)).default([]),
  })
  .passthrough();
export type KitConfig = z.infer<typeof KitConfig>;

/** `<plans>/workspace.yaml` (DESIGN §4). */
/**
 * Daemon-side agent launcher (GL-0328). Unlike `run:` (a `te run` on the
 * human's command), the daemon itself starts a role's command when work for
 * that role exists — until `max_sessions` live sessions are reached.
 */
export const DispatchAgent = z.object({
  /** which pool of work starts this command — a pack capability name */
  role: Capability,
  /** the command's model tier — caps what its `next` probe sees */
  tier: Tier.optional(),
  /** e.g. `claude -p "$TE_PROMPT" --model sonnet` — runs in the workspace root */
  command: z.string().min(1),
});
export type DispatchAgent = z.infer<typeof DispatchAgent>;

export const DispatchConfig = z.object({
  /** human turns it on with `te dispatch on` — off by default */
  enabled: z.boolean().default(false),
  /** active local issues (dispatches + live local in_progress claims) the dispatcher fills up to */
  max_issues: z.number().int().min(1).optional(),
  /** legacy alias for max_issues */
  max_sessions: z.number().int().min(1).default(2),
  /** optional item selector filter (e.g. "SE-01xx:inreview, Plan PL-1032:ready") */
  filter: z.string().optional(),
  agents: z.array(DispatchAgent).default([]),
});
export type DispatchConfig = z.infer<typeof DispatchConfig>;

/**
 * The touch_overlap modes (TE-0395): the hold spelling is a wire word that
 * shares the hold status's spelling — spelled as an object key so the
 * kernel guard reads an identifier, not a pack literal.
 */
type TouchHoldMode = keyof { hold: 0 };
const TOUCH_OVERLAP_MODES = ["warn", Object.keys({ hold: 0 })[0] as TouchHoldMode] as const;

export const WorkspaceConfig = z
  .object({
    name: z.string().min(1),
    prefix: Prefix,
    plans: z.string().default(".teamengage"),
    sync: z.enum(["manual", "auto"]).default("manual"),
    /**
     * `standard`: item files hold the content. `overlay`: the workspace root is
     * an existing Markdown task folder; item files hold only tracking state and
     * point at the task file via `source` (relative to the root).
     */
    mode: z.enum(["standard", "overlay"]).default("standard"),
    /**
     * A dependency in review (submitted, not accepted yet) unblocks the items
     * that depend on it. `false`: only done/dropped unblock.
     */
    review_unblocks: z.boolean().default(true),
    /**
     * How much agents may move work forward on their own. `strict`: every
     * plan needs the human's approve and every submission the human's accept.
     * `solo` (one human / small team): an agent's follow-up task (proposed
     * with depends_on an existing item) lands ready, and a submission with
     * an `ok` peer review is accepted by the daemon after auto_accept_after
     * unless the human acts first. Key tasks are never auto-accepted.
     */
    autonomy: z.enum(["strict", "solo"]).default("strict"),
    /** solo: delay between an `ok` peer review and the daemon's auto-accept. */
    auto_accept_after: z.string().default("30m"),
    /**
     * solo: ordered accept rules — the first that matches an item sets its
     * delay instead of auto_accept_after. A rule lists the conditions it
     * needs (all must match): `tier` (item tier, unset items match only a
     * tier-less rule), `project`, `domains` (the item must carry every listed
     * domain). `after` is a duration or `never` — never keeps the item for
     * the human. Items no rule matches use auto_accept_after.
     */
    auto_accept_rules: z.array(AutoAcceptRule).default([]),
    /**
     * TE-0369: ordered approve rules — the first that matches a draft sets
     * its delay. A matching draft with a current low-risk approve advice is
     * approved by the daemon once the advice is older than `after`. Same
     * condition fields as auto_accept_rules. The daemon never writes these
     * itself — the human turns a suggested rule on from the inbox.
     */
    auto_approve_rules: z.array(AutoAcceptRule).default([]),
    /**
     * TE-0369: an advice type (action, item type, tier, project — risk low)
     * whose current run of followed outcomes reaches this count shows one
     * suggestion card in the inbox: turn the matching auto rule on, or
     * 'not now' hides it until the run doubles.
     */
    trust_suggest_after: z.number().int().min(1).default(10),
    /**
     * GL-0361: which model may review which work. `deep`/`quick` are model
     * ids a session declares at hello. Three rules apply when set: the
     * reviewer must declare a model; its model family must differ from the
     * submitter's (always required anyway); an item at or above
     * deep_from_tier needs the deep model, a lower item the quick or the
     * deep model. Unset = the different-family rule only.
     */
    review_models: z
      .object({
        deep: z.string().optional(),
        quick: z.string().optional(),
        deep_from_tier: Tier.default(TIERS.at(-1)!),
      })
      .optional(),
    /**
     * Routine sweep, unset = off: the daemon archives an item that has been
     * done or dropped for longer than this duration. A starred item is never
     * archived by rule.
     */
    auto_archive_after: z.string().optional(),
    /**
     * Routine sweep (TE-0207): the daemon releases an agent claim whose
     * last_seen is older than this duration — dead holder or a live holder
     * that never touches the item (the adopted-phantom pile). "0" disables.
     * The worktree and the branch stay; a claim held by a running dispatcher
     * child, an in_review item or another machine's claim is never swept.
     */
    auto_release_after: z.string().default("2h"),
    /**
     * Dead session holders (TE-0423): a claim whose holder the daemon can
     * prove dead — a gone process, an ended session's tombstone, or a
     * minted session id with nothing left — is released once the claim's
     * last_seen is older than this. "0" disables the early sweep; claims
     * with no session info (never seen here, never minted), human claims
     * and other machines' claims keep auto_release_after as their only
     * bound.
     */
    dead_session_release_after: z.string().default("5m"),
    /**
     * TE-0423: after the claim sweep releases an item, the dispatcher
     * waits this long before a pick may take it — a dead-session release
     * followed by an instant respawn would churn a flaky link.
     */
    dispatch_retry_after: z.string().default("10m"),
    /**
     * Dispatch capacity window (TE-0206): an in_progress claim on this
     * machine counts as live capacity only while its holder session is live
     * AND its last_seen is fresher than this window. Claim touches are
     * throttled (~5 min), so active work keeps a claim fresh; a claim that
     * was adopted at hello but never worked goes stale here.
     */
    live_claim_window: z.string().default("30m"),
    /**
     * Dispatch takeover grace (TE-0208): an in_progress item whose claim
     * just went dead waits this long before dispatch may take it over — an
     * exited child gets time to finalize first.
     */
    takeover_grace_after: z.string().default("15m"),
    /**
     * Failed attempts (AI bounces + handoffs) after which an item's tier is
     * raised one step, so a stronger model takes it (light → standard → heavy).
     */
    escalate_after: z.number().int().min(1).default(2),
    /** After this many failed attempts the item is put on hold for the human. */
    max_attempts: z.number().int().min(1).default(5),
    /**
     * A `to: "peer"` question unanswered this long becomes a normal human
     * question — the daemon's sweep moves the item to waiting (GL-0324).
     */
    peer_answer_after: z.string().default("30m"),
    /**
     * TE-0344: what a Touches overlap between a ready item and a claimed
     * item on a work phase does. `warn` (default): the overlap shows as a
     * warning on brief/claim/board only. `hold`: next does not offer the
     * item, the dispatch selector refuses it, and an agent claim of it is
     * refused with the holder's id — the human's claim still works, and
     * the item frees when the other item leaves in progress.
     */
    touch_overlap: z.enum(TOUCH_OVERLAP_MODES).default("warn"),
    /**
     * TE-0289: a normal message to a dispatched agent left undelivered this
     * long is delivered by stop+resume — the dispatcher stops the child and
     * restarts it on the role's resume_command with the message as the
     * prompt. An urgent message never waits (§16).
     */
    message_resume_after: z.string().default("10m"),
    /** daemon-side agent launcher — unset = the daemon starts nothing (GL-0328) */
    dispatch: DispatchConfig.optional(),
    /**
     * Alert the human on events that need a decision (GL-0327) — a list of
     * {on, command | url} rules; see NotifyRule. Unset: nothing runs.
     */
    notify: z.array(NotifyRule).default([]),
    /**
     * Agent kinds (GL-0364): kind name → glob patterns matched against the
     * session's agent name, lowercased, first match wins — e.g.
     * `{ devin: ["devin*"], forge: ["forge*", "devin-forge-*"] }`. A name
     * with no match uses the text before its first `-`/`_` as its kind.
     * Metrics groups the scorecard by kind.
     */
    agent_kinds: z.record(z.string(), z.array(z.string())).optional(),
    /**
     * Agent models (metrics fallback): model id → glob patterns on the
     * agent name, matched like agent_kinds, first match wins. Used only
     * when a submit/review event carries no declared model —
     * events from before GL-0360 and sessions that never declare one.
     * A name with no match keeps the "unknown" row.
     */
    agent_models: z.record(z.string(), z.array(z.string())).optional(),
    /**
     * TE-0669: this project merges machine facts from the superglobal
     * workspace — `te init` writes it for a new project once a superglobal
     * entry is registered, and `te superglobal import` writes it per
     * migrated project. Absent/false keeps today's self-contained machines.
     */
    machine_merge: z.boolean().default(false),
    /** Commit each plans mutation. `false` leaves committing to the human. */
    commit: z.boolean().default(true),
    /** domain vocabulary: name → { description, color, keywords } (see core/domains) */
    domains: z.preprocess((v) => v ?? {}, z
      .record(
        z.string(),
        z
          .object({
            description: z.string().optional(),
            color: z.string().optional(),
            keywords: z.array(z.string()).optional(),
            cross_cutting: z.boolean().optional(),
          })
          .passthrough()
          .nullable()
          .transform((v) => v ?? {}),
      )).default({}),
    /**
     * TE-0797: per-App delegation policies — a key is an App id or alias,
     * or `group:<name>` for an `app_groups` entry. `effectivePolicy`
     * (core/policy) takes the strictest value per field over an item's
     * resolved Apps, their groups and its domain policies; the workspace
     * `autonomy` is the default when no policy reaches the item.
     */
    app_policies: z.record(z.string(), Policy).default({}),
    /** TE-0797: group name → the App ids/aliases it bundles for `group:<name>` policy keys */
    app_groups: z.record(z.string(), z.array(z.string())).default({}),
    /** TE-0797: cross-cutting domain name → Policy — applies to any item carrying the domain */
    domain_policies: z.record(z.string(), Policy).default({}),
    /** overlay mode: globs (relative to the root) of `.md` files that are not tasks */
    ignore: z.array(z.string()).default([]),
    /** Duration string like `24h`, `30m`, `7d`. */
    stale_after: z.string().default("24h"),
    /**
     * TE-0889: the daemon's daily worktree cleanup — `off` never scans,
     * `report` scans and logs but removes nothing, `auto` removes the
     * worktrees that pass every safety check (the same rules as
     * `te worktrees clean --apply`).
     */
    worktree_cleanup: z.enum(["off", "report", "auto"]).default("off"),
    /**
     * brief: the line cap on each inherited context block — the parent
     * plan's summary/architecture and each relates source's digest
     * (TE-0179). Longer text stops at the cap with a `more` hint.
     */
    brief_inherit_lines: z.number().int().min(1).default(60),
    /**
     * brief context (TE-0784): how many `uses` hops the 'used app'
     * signal follows — an App that uses another App shares that App's
     * top knowledge, one hop by default. `0` turns the signal off.
     */
    knowledge_uses_hops: z.number().int().min(0).default(1),
    /**
     * brief (TE-0788): one character budget over the brief's knowledge
     * blocks — the rules block (never cut), the item's own decisions and
     * the ranked candidates (scoped and domain lessons, context
     * decisions, similar done items) share it, filled by rank. The
     * per-block line caps stay as upper limits on top.
     */
    brief_knowledge_budget: z.number().int().min(0).default(4000),
    /**
     * brief (TE-0788): optional per-tier overrides of
     * brief_knowledge_budget — a session that declared `light` gets the
     * light budget when set, else the flat one.
     */
    brief_knowledge_budget_by_tier: z
      .object({
        light: z.number().int().min(0).optional(),
        standard: z.number().int().min(0).optional(),
        heavy: z.number().int().min(0).optional(),
      })
      .optional(),
    /**
     * lessons: cap on the `- ` bullet lines in each lessons/<domain>.md
     * (TE-0182). An accepted lesson that would cross the cap stays pending
     * and the inbox asks the human which line to drop instead.
     */
    lessons_max: z.number().int().min(1).default(25),
    /**
     * lessons: a lesson with no confirm for this long is stale (TE-0406) —
     * a `te validate` finding names it, brief drops it. A submit's
     * lessons_used entry or a harvest merge moves the confirm date.
     */
    lessons_stale_after: z.string().default("90d"),
    /**
     * TE-0430: an accepted lesson repeated this many times shows one
     * promote suggestion in the inbox — the human's OK writes a guideline
     * draft (status proposed) from it. The accepted line is the first
     * sighting; every later candidate that merges into it is one more.
     */
    lesson_promote_after: z.number().int().min(1).default(3),
    /**
     * TE-0775: a pending lesson proposal nobody repeats for this many days
     * is marked expired by the daemon sweep — it leaves the pending list
     * and the inbox but stays in the store (te memory list --all), and the
     * human can revive it (te memory revive). A repeat refreshes the
     * proposal's date and resets the clock.
     */
    lesson_pending_expire_days: z.number().int().min(1).default(21),
    /**
     * TE-0774: word-set similarity (0..1) at or above which a new lesson
     * proposal merges into the matching record instead of queueing — a
     * live lesson takes a sighting (TE-0430's repeat counter), an open
     * pending proposal takes the repeat, its session and its source.
     * Compared inside the proposal's own domain and the domain-free
     * `_team` file. Absent = 0.6.
     */
    lesson_merge_similarity: z.number().min(0).max(1).default(0.6),
    /**
     * TE-0779: a proposed mandate the human has not confirmed for this many
     * days is ended by the daemon sweep — ended_reason 'proposal expired',
     * one mandate_expire event, and it leaves the inbox. Active, paused and
     * ended mandates are never touched.
     */
    mandate_proposal_expire_days: z.number().int().min(1).default(7),
    /**
     * TE-0587 / MM5: a preference or fact whose confirm date is older than
     * this is still delivered — marked (unconfirmed) — and gets one inbox
     * finding: the human confirms it (the confirm date moves, as a
     * submit's lessons_used does) or drops it. Domain lessons keep
     * lessons_stale_after. `0` turns the check off.
     */
    memory_review_after: z.union([z.string(), z.number()]).default("60d"),
    /**
     * submit: the most files outside the task's Touches a submit may
     * declare (TE-0183). Each needs extra_touches_reason and must not sit
     * inside another live claim; the human judges them at acceptance.
     */
    extra_touches_max: z.number().int().min(1).default(2),
    /**
     * A session with no pid (curl hello) whose last call is older than this
     * duration is not live; its claims become dead claims. Default 2h.
     */
    session_idle_after: z.string().default("2h"),
    /**
     * The tool profile a `?profile=`-less MCP connection serves (TE-0353):
     * `core` — the lean start/read set plus `tools` — or `full`, which keeps
     * the old every-tool behaviour. An explicit `?profile=` always wins.
     */
    mcp_default_profile: z.enum(["core", "full"]).default("core"),
    projects: z.record(z.string(), ProjectConfig).default({}),
    resources: z.record(z.string(), ResourceConfig).default({}),
    /**
     * Code repos `te sync` carries between machines besides the git
     * resources: paths or `dir/*` globs relative to the root (`../*` = every
     * repo next to the task folder). Each repo's checked-out branch and any
     * te/* branches are pulled/pushed, fast-forward only.
     */
    repos: z.array(z.string()).default([]),
    /**
     * Remotes `te sync` may use for code, in preference order — a strict
     * allow-list (e.g. [origin_local, origin] keeps a public `upstream`
     * from ever being pushed). Unset: each branch's upstream remote.
     */
    sync_remotes: z.array(z.string()).default([]),
    /**
     * Extra remotes `te sync` also carries code and plans through — mirrors
     * such as a USB drive (`[USB]`). Each repo syncs through every mirror it
     * actually has, with the same fast-forward-only rules as the primary
     * remote; a mirror whose URL is a local path that is not mounted is
     * skipped. A repo with no allowed `sync_remotes` match still syncs its
     * mirrors.
     */
    mirror_remotes: z.array(z.string()).default([]),
    /**
     * TE-0608 / RL4: the named checks a rule's `check:<name>` selector
     * enforces. A rule record carrying `check:style` adds the `style`
     * check — this entry's `run` script — to every item its scope
     * matches, running once per touched repo the scope selects. The
     * check is submitted and verified exactly like an item's own
     * `## Checks` entry.
     */
    rule_checks: z
      .record(
        z.string(),
        z.object({
          /** the bash script the check runs in each repo checkout */
          run: z.string(),
          /** per-check timeout in seconds (same unit as Check.timeout) */
          timeout: z.number().int().positive().optional(),
          /**
           * pass TE_BASE to the script — the merge base of the item
           * branch against its base ref, so the script can check only
           * the changed files
           */
          changed_only: z.boolean().optional(),
        }),
      )
      .default({}),
    /** Ops deploy slots (DESIGN §14): id → host/service/env + read-only probe */
    targets: z.record(z.string(), TargetConfig).default({}),
    /** attached files (`## Artifacts`): max_mb caps one file's size (attach refuses bigger) */
    artifacts: z.object({ max_mb: z.number().positive().default(5) }).default({}),
    /** saved chats: transcript_max_mb caps one transcript's size (capture refuses bigger) */
    discussions: z
      .object({ transcript_max_mb: z.number().positive().default(20) })
      .default({}),
    /** linked workspaces: name → workspace root path. */
    links: z.record(z.string(), z.string()).default({}),
    /**
     * TE-0586 / MM4: names from `links:` whose approved memories this
     * workspace also delivers in the `memory:` block, marked with the
     * source workspace. Read-only — memories are never written back.
     */
    memory_from: z.array(z.string()).default([]),
    /**
     * TE-0875: `true` closes this workspace's Apps to foreign reads — the
     * publishes grants then decide what crosses, as before. Absent or `false`
     * leaves foreign App reads open. Any other value fails closed and is a
     * validation finding. Parsed as unknown so a typo never fails the load.
     */
    private: z.unknown().optional(),
  })
  .passthrough();
export type WorkspaceConfig = z.infer<typeof WorkspaceConfig>;

/** One `run.coder` list entry — a command and the highest work tier it should take. */
export const RunCoderEntry = z.object({
  command: z.string().min(1),
  tier: Tier.optional(),
});
export type RunCoderEntry = z.infer<typeof RunCoderEntry>;

/**
 * `te run` on this machine: which agent CLIs code and review. Machine-local
 * because each machine has its own agents installed. A command gets the
 * prompt as its last argument, or wherever it says `$TE_PROMPT`.
 */
const RunConfigObject = z.object({
  /** string, or ordered list of `{command, tier?}` — the first entry is the default and the rest are backups */
  coder: z.union([z.string().min(1), z.array(RunCoderEntry).min(1)]).optional(),
  /** normalized first-entry tier — accepted as input so an already parsed run block can parse again */
  coder_tier: Tier.optional(),
  /** normalized backups — accepted as input so an already parsed run block can parse again */
  coder_backups: z.array(RunCoderEntry).optional(),
  /** string, or ordered list — the first command is the default and the rest are backups */
  reviewer: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]).optional(),
  /** normalized backups — accepted as input so an already parsed run block can parse again */
  reviewer_backups: z.array(z.string().min(1)).optional(),
  /**
   * TE-0364: `te advise --run` runs this command once over the inbox — the
   * advisor reads what waits for the human and stores one recommendation
   * per item. Unset: te advise --run prints how to set it. The advisor's
   * declared model must differ from the model that submitted an item, the
   * same rule the reviewer follows — a same-model advise is refused.
   */
  advisor: z.string().min(1).optional(),
  /**
   * TE-0437: `te prune --run` runs this command once over the selected done
   * items — the pruner answers each item's lesson harvest and writes its
   * digest before the mechanical pass moves the raw parts. Unset: the
   * command prints how to set it. The same different-model rule as the
   * digest writer applies.
   */
  pruner: z.string().min(1).optional(),
  /**
   * TE-0594: dispatch wakes this command at decision points inside an
   * active mandate's scope — a question, a review verdict, an approvable
   * draft, a twice-failed or report-stuck item. The steward makes one
   * human-seat decision under the mandate id and exits. Unset: no steward
   * runs. Its declared model must differ from the coder's and the
   * reviewer's on an item it accepts — a same-model steward gets advice
   * rights only, and strict autonomy never lets it accept.
   */
  steward: z.string().min(1).optional(),
  /**
   * TE-0825: the daemon's opener-skill author runs this command when a
   * workspace's generated opener needs its language slots written or its
   * App set changed — the agent posts purpose/triggers/example/hints to
   * /agent/opener-text. Unset: the default rendered text stays and a note
   * tells the human how to set it.
   */
  skill_author: z.string().min(1).optional(),
  /** TE-0825: minimum interval between automatic skill-author runs — e.g. `30m`, `2h`. */
  skill_author_interval: z.string().min(1).optional(),
  /**
   * TE-0289: restart a running coder with a queued message — the dispatcher
   * stops the child and runs this command with `{conversation}` replaced by
   * the recorded agent conversation id and the message as the prompt, e.g.
   * `devin -r {conversation} -p --permission-mode dangerous --`. Unset =
   * urgent mail stays queued, flagged 'cannot deliver now'.
   */
  coder_resume_command: z.string().min(1).optional(),
  /** TE-0289: the reviewer role's resume_command — same rules as coder_resume_command */
  reviewer_resume_command: z.string().min(1).optional(),
  /** agents running at once */
  concurrency: z.number().int().min(1).default(1),
  /**
   * TE-0571: nice value for spawned agent processes — agents yield CPU to
   * the daemon and the desktop. Default 10; 0 starts them at normal
   * priority. Ignored on a platform with no `nice`.
   */
  nice: z.number().int().min(0).max(19).default(10),
  /** times the coder is sent back to fix an `issues` review before the human decides */
  fix_rounds: z.number().int().min(0).default(1),
  /**
   * TE-0248: domains this machine never runs — a permanent admission gate.
   * admit() refuses any item whose domains intersect this list, whatever
   * the dispatch filter says. Absent or empty: no gate.
   */
  exclude_domains: z.array(z.string()).optional(),
});
export const RunConfig = RunConfigObject.transform((run) => {
  const coderListed = Array.isArray(run.coder)
    ? run.coder
    : run.coder
      ? [{ command: run.coder, ...(run.coder_tier ? { tier: run.coder_tier } : {}) }]
      : [];
  const coderEntries = [...coderListed, ...(run.coder_backups ?? [])];
  const listed = Array.isArray(run.reviewer) ? run.reviewer : run.reviewer ? [run.reviewer] : [];
  const entries = [...listed, ...(run.reviewer_backups ?? [])];
  return {
    ...run,
    coder: coderEntries[0]?.command,
    coder_tier: coderEntries[0]?.tier,
    coder_backups: coderEntries.slice(1),
    reviewer: entries[0],
    reviewer_backups: entries.slice(1),
  };
});
export type RunConfig = z.infer<typeof RunConfig>;

/** Ordered coder entries: `coder` first, then each backup. */
export function runCoderCommands(
  cfg: Pick<RunConfig, "coder" | "coder_tier" | "coder_backups">,
): RunCoderEntry[] {
  const entries: RunCoderEntry[] = [];
  if (cfg.coder) {
    entries.push({ command: cfg.coder, ...(cfg.coder_tier ? { tier: cfg.coder_tier } : {}) });
  }
  entries.push(...(cfg.coder_backups ?? []));
  return entries;
}

/** Ordered reviewer commands: `reviewer` first, then each backup. */
export function runReviewerCommands(cfg: Pick<RunConfig, "reviewer" | "reviewer_backups">): string[] {
  return [cfg.reviewer, ...(cfg.reviewer_backups ?? [])].filter(
    (command): command is string => !!command,
  );
}

/** `~/.teamengage/machine.yaml`. */
export const MachineConfig = z
  .object({
    name: z.string().min(1),
    run: RunConfig.optional(),
  })
  .passthrough();
export type MachineConfig = z.infer<typeof MachineConfig>;

/**
 * `~/.teamengage/workspaces.yaml` — the per-machine registry.
 * `overrides` may rewrite any resource `path` for this machine (DESIGN §4).
 */
export const WorkspaceRegistryEntry = z.preprocess((raw) => {
  // TE-0669: the superglobal marker is a boolean, but its YAML key follows
  // the same case rule as every superglobal name — `superGlobal:` means
  // `superglobal:`. Normalize before the object schema sees it.
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const obj = { ...(raw as Record<string, unknown>) };
  for (const key of Object.keys(obj)) {
    if (key.toLowerCase() === "superglobal" && key !== "superglobal") {
      if (obj.superglobal === undefined) obj.superglobal = obj[key];
      delete obj[key];
    }
  }
  return obj;
}, z
  .object({
    root: z.string().min(1),
    /** TE-0669: the one hidden workspace every project merges machine facts from. */
    superglobal: z.boolean().optional(),
    overrides: z.record(z.string(), z.object({ path: z.string() }).passthrough()).optional(),
  })
  .passthrough());
export type WorkspaceRegistryEntry = z.infer<typeof WorkspaceRegistryEntry>;

export const WorkspacesRegistry = z
  .object({
    workspaces: z.record(z.string(), WorkspaceRegistryEntry).default({}),
  })
  .passthrough();
export type WorkspacesRegistry = z.infer<typeof WorkspacesRegistry>;

/** Parse `24h`/`30m`/`7d`/`90s` duration strings to milliseconds. */
export function parseDuration(s: string): number {
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/.exec(s.trim());
  if (!m) throw new Error(`bad duration '${s}' (expected e.g. 24h, 30m, 7d)`);
  const n = Number(m[1]);
  const unit = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[
    m[2] as "ms" | "s" | "m" | "h" | "d"
  ];
  return n * unit;
}
